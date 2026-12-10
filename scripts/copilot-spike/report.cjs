const fs=require('node:fs')
const path=require('node:path')
const folder=process.argv[2]
if(!folder)throw Error('Usage: node scripts/copilot-spike/report.cjs <capture-folder>')
const data=JSON.parse(fs.readFileSync(path.join(folder,'metrics.json'),'utf8'))
for(const source of ['Me','Them']){
 const file=fs.readFileSync(path.join(folder,source.toLowerCase()+'.wav'))
 let energy=0,peak=0
 for(let i=44;i+1<file.length;i+=2){const v=file.readInt16LE(i)/32768;energy+=v*v;peak=Math.max(peak,Math.abs(v))}
 console.log(source,{seconds:(file.length-44)/32000,rms:Math.sqrt(energy/Math.max(1,(file.length-44)/2)),peak})
 for(const type of ['interim','final']){
 const values=data.metrics.filter(m=>m.source===source&&m.type===type).map(m=>m.lagMs).sort((a,b)=>a-b)
 console.log(type,{count:values.length,p50Ms:values[Math.floor((values.length-1)*.5)]??null,p95Ms:values[Math.floor((values.length-1)*.95)]??null})
 }
}
console.log(data.note)
