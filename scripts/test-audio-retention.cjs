const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { runInNewContext } = require('node:vm')
const { buildSync, transformSync } = require('esbuild')
function load(file) {
  const module = { exports: {} }
  const code = buildSync({ entryPoints: [file], bundle: true, write: false, platform: 'node', format: 'cjs' }).outputFiles[0].text
  runInNewContext(code, { module, exports: module.exports, require, console })
  return module.exports
}
const policy = load('src/shared/audio-retention.ts')
const { pruneDictationAudio } = load('src/main/audio-retention.ts')
const now = Date.parse('2026-12-11T16:00:00Z')
test('audio expires at exactly 72 hours; SQLite UTC and ISO offsets agree', () => {
  for (const timestamp of ['2026-12-08 16:00:00', '2026-12-08T16:00:00Z', '2026-12-08T08:00:00-08:00']) {
    assert.equal(policy.isAudioExpired(timestamp, now), true)
    assert.equal(policy.isAudioExpired(timestamp, now - 1), false)
  }
  assert.equal(policy.isAudioExpired('invalid', now), false)
  assert.equal(policy.canUseSessionAudio({ created_at: '2026-12-10 16:00:00', audio_path: null }, now), false)
  assert.equal(policy.canUseSessionAudio({ created_at: '2026-12-08 16:00:00', audio_path: '/old.wav' }, now), false)
})
test('cleanup deletes expired finished audio, including flagged audio, without touching text, active sessions, recent audio, or meetings', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anna-audio-retention-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const audio = path.join(dir, 'audio'); fs.mkdirSync(audio)
  const meeting = path.join(dir, 'meeting.wav'); fs.writeFileSync(meeting, 'meeting')
  const records = ['completed', 'failed', 'recording', 'transcribing', 'processing', 'retrying'].map((status, i) => {
    const audio_path = path.join(audio, i + '.wav'); fs.writeFileSync(audio_path, 'audio')
    return { id: String(i), status, flagged: true, audio_path, created_at: '2026-12-08 15:59:59', raw_transcript: 'Original text', processed_transcript: 'Saved text' }
  })
  records.push({ ...records[0], id: 'recent', audio_path: path.join(audio, 'recent.wav'), created_at: '2026-12-10 16:00:00' })
  fs.writeFileSync(records.at(-1).audio_path, 'recent')
  records.push({ ...records[0], id: 'outside', audio_path: meeting })
  records.push({ ...records[0], id: 'missing', audio_path: path.join(audio, 'missing.wav') })
  const result = pruneDictationAudio({ directory: audio, sessions: records, now, clearAudioPath: id => { records.find(s => s.id === id).audio_path = null } })
  assert.equal(result.removed, 3); assert.equal(result.errors, 0)
  assert.equal(records[0].audio_path, null); assert.equal(records[1].audio_path, null)
  for (const record of records) {
    assert.equal(record.raw_transcript, 'Original text'); assert.equal(record.processed_transcript, 'Saved text')
    if (record.audio_path) assert.equal(fs.existsSync(record.audio_path), true)
  }
  assert.equal(pruneDictationAudio({ directory: audio, sessions: records, now, clearAudioPath: () => assert.fail('already cleaned') }).removed, 0)
})
test('failed file deletion retains the path for retry and never deletes transcript text', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anna-audio-retention-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const audio_path = path.join(dir, 'not-a-file'); fs.mkdirSync(audio_path)
  const result = pruneDictationAudio({ directory: dir, sessions: [{ id: 'x', status: 'completed', created_at: '2026-12-01 00:00:00', audio_path }], now, clearAudioPath: () => assert.fail('must retain path') })
  assert.equal(result.errors, 1)
})
test('cloud cleanup only removes expired audio and schedules the next bounded page', async () => {
  const module = { exports: {} }
  const code = transformSync(fs.readFileSync('convex/sessions.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code
  runInNewContext(code, { module, exports: module.exports, require: name => ({
    './_generated/server': { mutation: x => x, query: x => x, internalMutation: x => x },
    './_generated/api': { internal: { sessions: { pruneExpiredAudio: 'next-page' } } },
    'convex/values': { v: new Proxy({}, { get: () => () => ({}) }) },
    '@convex-dev/auth/server': { getAuthUserId: async () => 'user' },
    '../src/shared/audio-retention': policy,
  }[name] || require(name)) })
  const records = [{ _id: 'expired', createdAt: '2000-01-01 00:00:00', audioStorageId: 'audio', rawTranscript: 'Keep this text' }, { _id: 'recent', createdAt: new Date().toISOString(), audioStorageId: 'recent-audio' }]
  const deleted = [], patches = [], scheduled = []
  await module.exports.pruneExpiredAudio.handler({
    db: { query: () => ({ paginate: async opts => { assert.equal(opts.numItems, 100); return { page: records, isDone: false, continueCursor: 'cursor2' } } }), patch: async (id, fields) => patches.push({ id, fields }) },
    storage: { delete: async id => deleted.push(id) },
    scheduler: { runAfter: async (...args) => scheduled.push(args) },
  }, {})
  assert.deepEqual(deleted, ['audio']); assert.equal(patches.length, 1)
  assert.equal(patches[0].id, 'expired'); assert.deepEqual(Object.keys(patches[0].fields), ['audioStorageId'])
  assert.equal(records[0].rawTranscript, 'Keep this text'); assert.equal(scheduled[0][2].cursor, 'cursor2')
})
