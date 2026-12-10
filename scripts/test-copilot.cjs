const {test}=require('node:test')
const assert=require('node:assert/strict')
const {transformSync}=require('esbuild')
const {readFileSync}=require('node:fs')
const {runInNewContext}=require('node:vm')
const mod={exports:{}}
runInNewContext(transformSync(readFileSync('src/main/copilot/live-deepgram.ts','utf8'),{loader:'ts',format:'cjs'}).code,{module:mod,exports:mod.exports,require})
const {parseLiveMessage}=mod.exports
const plain=v=>JSON.parse(JSON.stringify(v))
test('live final preserves diarization, time, confidence and endpoint independently',()=>{
 const word={word:'Hello',start:1,end:1.5,speaker:2,confidence:0.9}
 const result=plain(parseLiveMessage({type:'Results',is_final:true,speech_final:false,channel:{alternatives:[{transcript:'Hello.',words:[word]}]}},123))
 assert.equal(result.type,'final');assert.equal(result.speechFinal,false);assert.equal(result.receivedAt,123);assert.deepEqual(result.words,[word])
})
test('interims are replaceable and empty speech-final is retained',()=>{
 assert.equal(parseLiveMessage({type:'Results',channel:{alternatives:[{transcript:'Hel'}]}}).type,'interim')
 assert.equal(parseLiveMessage({type:'Results',is_final:true,speech_final:true,channel:{alternatives:[{transcript:''}]}}).speechFinal,true)
})
test('utterance end is separate and metadata is ignored',()=>{
 assert.equal(parseLiveMessage({type:'UtteranceEnd'}).type,'utterance-end')
 assert.equal(parseLiveMessage({type:'Metadata'}),null)
})
test('invalid word timing cannot corrupt latency',()=>{
 const result=parseLiveMessage({type:'Results',channel:{alternatives:[{transcript:'test',words:[{word:'test',start:2,end:1},{word:'test',start:NaN,end:3}]}]}})
 assert.equal(result.words.length,0)
})
const clockModule={exports:{}}
runInNewContext(transformSync(readFileSync('src/main/copilot/audio-clock.ts','utf8'),{loader:'ts',format:'cjs'}).code,{module:clockModule,exports:clockModule.exports,require,Buffer})
const {AudioClock,AudioFrames}=clockModule.exports

test('capture mapping follows each chunk across a delayed delivery/gap',()=>{
 const clock=new AudioClock()
 clock.append(1600,1000);clock.append(1600,1300)
 assert.equal(clock.lag(.05,1400).lagMs,450)
 assert.equal(clock.lag(.15,1400).lagMs,150)
})
test('future provisional word timestamps are invalid, never negative latency or clamped zero',()=>{
 const clock=new AudioClock();clock.append(16000,1000)
 assert.equal(clock.lag(2.6,1100).invalidReason,'word-end-beyond-sent-audio')
 assert.equal(clock.lag(.9,800).invalidReason,'word-end-after-result-arrival')
 assert.equal(clock.lag(NaN,1100).lagMs,null)
})
test('framing survives arbitrary pipe boundaries and multiple packets',()=>{
 const bytes=Buffer.alloc(20);bytes.write('ANNA');bytes.writeUInt32LE(4,4);bytes.writeDoubleLE(1234,8);bytes.writeInt16LE(-200,16);bytes.writeInt16LE(200,18)
 const frames=new AudioFrames();assert.equal(frames.push(bytes.subarray(0,13)).length,0)
 const result=frames.push(Buffer.concat([bytes.subarray(13),bytes]))
 assert.equal(result.length,2);assert.equal(result[0].capturedEndUnixMs,1234);assert.equal(result[1].pcm.readInt16LE(0),-200)
 assert.throws(()=>new AudioFrames().push(Buffer.alloc(16)),/Invalid audio helper frame/)
})
test('UtteranceEnd is never misreported as Deepgram speech_final',()=>{
 assert.equal(parseLiveMessage({type:'UtteranceEnd'}).speechFinal,false)
 assert.equal(parseLiveMessage(null),null)
})
