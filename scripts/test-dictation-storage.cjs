const { test } = require('node:test')
const assert = require('node:assert/strict')
const { transformSync } = require('esbuild')
const { readFileSync } = require('node:fs')
const { runInNewContext } = require('node:vm')
function setup(transcript) {
  const calls=[]; const module={exports:{}}
  runInNewContext(transformSync(readFileSync('src/main/dictation-storage.ts','utf8'),{loader:'ts',format:'cjs'}).code,{
    module,exports:module.exports,require:name=>name==='fs'?{
      mkdirSync:()=>{},writeFileSync:()=>{calls.push('audio');throw Object.assign(new Error('disk full'),{code:'ENOSPC'})},renameSync:()=>{throw Error('must not rename failed write')}
    }:require(name)
  })
  return {calls,run:()=>module.exports.saveDictationAudio({directory:'/test',id:'session',wav:Buffer.alloc(44),streamedTranscript:transcript,update:fields=>calls.push(JSON.parse(JSON.stringify(fields)))})}
}
test('disk-full audio write preserves streaming text first and returns recoverable warning',()=>{
 const state=setup('Fifteen minutes of important notes.')
 assert.equal(state.run().audioSaved,false)
 assert.deepEqual(state.calls,[{raw_transcript:'Fifteen minutes of important notes.'},'audio'])
})
test('disk-full without streaming text produces explicit failure, never a fake completed result',()=>{
 const state=setup(null)
 assert.throws(state.run,/Disk is full.*No streaming transcript/)
})
