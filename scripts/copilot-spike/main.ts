import { app, BrowserWindow, ipcMain, powerSaveBlocker } from 'electron'
import { spawn, ChildProcess } from 'child_process'
import { join } from 'path'
import { mkdirSync, openSync, writeSync, closeSync, writeFileSync, appendFileSync, readFileSync } from 'fs'
import { parse } from 'dotenv'
import { performance } from 'perf_hooks'
import { AudioClock, AudioFrames } from '../../src/main/copilot/audio-clock'
import { openLiveDeepgram, LiveSession, LiveEvent } from '../../src/main/copilot/live-deepgram'

let window: BrowserWindow
let child: ChildProcess | undefined
let active = false
let stopping: Promise<unknown> | null = null
let folder = ''
let blocker: number | undefined
const sessions: Partial<Record<'Me' | 'Them', LiveSession>> = {}
const tracks: Partial<Record<'Me' | 'Them', { fd: number; bytes: number; clock: AudioClock; first: boolean }>> = {}
let metrics: Array<{ source: string; type: string; speechFinal: boolean; lagMs: number }> = []
const emit = (event: unknown): void => {
 if(folder)appendFileSync(join(folder,'diagnostics.jsonl'),JSON.stringify({at:Date.now(),event})+'\n',{mode:0o600})
 if (!window.isDestroyed()) window.webContents.send('spike:event', event)
}
function header(bytes: number): Buffer {
 const b=Buffer.alloc(44); b.write('RIFF'); b.writeUInt32LE(bytes+36,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);return b
}
const unixOffset = Date.now() - performance.now()
function audio(source: 'Me' | 'Them', buffer: Buffer, capturedEndUnixMs: number): void {
 if(!active || !buffer.length)return
 const track=tracks[source];if(!track)return
 const capturedEndMs=capturedEndUnixMs-unixOffset
 const arrivalMs=performance.now()
 if(!Number.isFinite(capturedEndMs)||capturedEndMs>arrivalMs+1000){emit({type:'error',message:'Invalid capture timestamp'});void stop();return}
 writeSync(track.fd,buffer);track.bytes+=buffer.length
 let energy=0;for(let i=0;i+1<buffer.length;i+=2)energy+=(buffer.readInt16LE(i)/32768)**2
 appendFileSync(join(folder,'audio-levels.jsonl'),JSON.stringify({source,sampleStart:track.clock.samples,sampleEnd:track.clock.samples+buffer.length/2,capturedEndMs,arrivalMs,rms:Math.sqrt(energy/(buffer.length/2)),transportMs:arrivalMs-capturedEndMs})+'\n',{mode:0o600})
 if(!track.first&&energy>0.00001){track.first=true;emit({type:'audio-detected',source})}
 try{sessions[source]?.pushAudio(buffer);track.clock.append(buffer.length/2,capturedEndMs)}catch(e){emit({type:'error',message:String(e)});void stop()}
}
function event(source: 'Me' | 'Them', value: LiveEvent): void {
 const last=value.words.at(-1)
 const track=tracks[source]
 const timing=last&&track ? track.clock.lag(last.end,performance.now()) : {lagMs:null,invalidReason:'no-word-timing'}
 const {lagMs}=timing
 emit({source,...value,...timing,receivedMonoMs:performance.now(),sentAudioSeconds:track ? track.clock.samples/16000 : 0})
 appendFileSync(join(folder,'events.jsonl'),JSON.stringify({source,...value,...timing,sentAudioSeconds:track ? track.clock.samples/16000 : 0})+'\n',{mode:0o600})
 if(lagMs!==null&&value.text)metrics.push({source,type:value.type,speechFinal:value.speechFinal,lagMs})
}
async function stop(): Promise<unknown> {
 if(stopping)return stopping
 stopping=(async()=>{
 active=false
 child?.stdin?.end()
 if(child){const c=child;await new Promise<void>(resolve=>{const timer=setTimeout(()=>{c.kill('SIGKILL');resolve()},2000);c.once('close',()=>{clearTimeout(timer);resolve()})});child=undefined}
 await Promise.all(Object.values(sessions).map(s=>s.close()))
 for(const source of ['Me','Them'] as const){delete sessions[source];const track=tracks[source];if(track){writeSync(track.fd,header(track.bytes),0,44,0);closeSync(track.fd);delete tracks[source]}}
 if(blocker!==undefined){powerSaveBlocker.stop(blocker);blocker=undefined}
 if(folder)writeFileSync(join(folder,'metrics.json'),JSON.stringify({note:'v2: monotonic arrival minus per-chunk capture-mapped word end. Invalid/future word times excluded, not clamped. Interims provisional. Not coach latency.',metrics},null,2),{mode:0o600})
 emit({type:'stopped',folder})
 return {folder,events:metrics.length}
 })().finally(()=>{stopping=null})
 return stopping
}
app.setName('ANNA Copilot Spike')
app.whenReady().then(()=>{
 window=new BrowserWindow({width:960,height:780,webPreferences:{preload:join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}})
 window.loadFile(join(__dirname,'index.html'))
 window.on('close',e=>{if(active){e.preventDefault();void stop().then(()=>window.close())}})
 ipcMain.on('spike:pcm',(e,bytes:ArrayBuffer,capturedEndUnixMs:number)=>{if(e.sender===window.webContents&&bytes instanceof ArrayBuffer&&bytes.byteLength<=32000)audio('Me',Buffer.from(bytes),capturedEndUnixMs)})
 ipcMain.handle('spike:stop',()=>stop())
 ipcMain.handle('spike:start',async(e,scope:string)=>{
  if(e.sender!==window.webContents||active||stopping)throw Error('Capture unavailable')
  if(scope!=='chrome'&&scope!=='system')throw Error('Invalid capture scope')
  // Spike only: load local developer credential at runtime, never copied into bundle/renderer.
  const key=parse(readFileSync('/Users/brycechoquer/ANNA/.env')).DEEPGRAM_API_KEY
  if(!key)throw Error('Local Deepgram development key missing')
  folder=join(app.getPath('userData'),'captures',new Date().toISOString().replace(/[:.]/g,'-'));mkdirSync(folder,{recursive:true,mode:0o700});metrics=[]
  active=true;blocker=powerSaveBlocker.start('prevent-app-suspension')
  try{
   // Sequential opens ensure partial startup failures cannot orphan a late connection.
   for(const source of ['Me','Them'] as const){
    const fd=openSync(join(folder,source.toLowerCase()+'.wav'),'w',0o600);writeSync(fd,header(0));tracks[source]={fd,bytes:0,clock:new AudioClock(),first:false}
    sessions[source]=await openLiveDeepgram({authorization:async()=>`Token ${key}`,diarize:source==='Them',sampleRate:16000,onEvent:v=>event(source,v),onError:error=>{emit({type:'error',message:error.message});void stop()}})
   }
   const helper=app.isPackaged?join(process.resourcesPath,'anna-audio-tap'):join(__dirname,'../../resources/anna-audio-tap')
   child=spawn(helper,scope==='chrome'?['--chrome']:[],{stdio:['pipe','pipe','pipe']})
   const frames=new AudioFrames()
   child.stdout!.on('data',data=>{try{for(const frame of frames.push(data))audio('Them',frame.pcm,frame.capturedEndUnixMs)}catch(error){emit({type:'error',message:String(error)});void stop()}})
   let helperDetails = ''
   child.stderr!.on('data',data=>{
    helperDetails=(helperDetails+data.toString()).slice(-4000)
    emit({type:'helper',message:data.toString()})
   })
   child.on('error',error=>{emit({type:'error',message:error.message});void stop()})
   child.on('close',code=>{if(active){emit({type:'error',message:`System capture exited (${code}). ${helperDetails.trim() || "No native error received."} Capture stopped; this is not necessarily a permission denial.`});void stop()}})
   setTimeout(()=>{if(active)for(const source of ['Me','Them'] as const)if(!tracks[source]?.first)emit({type:'warning',message:`${source}: no audible samples yet. Test with known speech; silence alone does not prove denied permission.`})},8000).unref()
   emit({type:'started',scope,folder,clockVersion:2,stt:{endpointing:300,utterance_end_ms:1000,smart_format:true,no_delay:true,vad_events:true},microphone:{echoCancellation:false,noiseSuppression:false}})
  }catch(error){await stop();throw error}
 })
})
app.on('window-all-closed',()=>app.quit())
let quitting=false
app.on('before-quit',e=>{if((active||stopping)&&!quitting){e.preventDefault();quitting=true;void stop().then(()=>app.quit())}})
