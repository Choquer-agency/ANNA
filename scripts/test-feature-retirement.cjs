// Use Electron's Node runtime so better-sqlite3 uses the same ABI as the app.
if (!process.versions.electron) {
  const result = require('node:child_process').spawnSync(require('electron'), ['--test', __filename], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { runInNewContext } = require('node:vm')
const { buildSync } = require('esbuild')
const Database = require('better-sqlite3')
function load(entry, directory) {
  const module = { exports: {} }
  const code = buildSync({ entryPoints: [entry], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['electron', 'better-sqlite3'] }).outputFiles[0].text
  runInNewContext(code, { module, exports: module.exports, require: name => name === 'electron' ? { app: { getPath: () => directory } } : require(name) })
  return module.exports
}
function directory(t) { const dir = fs.mkdtempSync(join(tmpdir(), 'anna-retirement-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }
test('fresh installations create no retired tables and retain current schema', t => {
  const dir = directory(t), app = load('src/main/db.ts', dir)
  app.initDB(); app.closeDB()
  const db = new Database(join(dir, 'anna.db')); t.after(() => db.close())
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '10')
  for (const table of ['notes', 'snippets', 'snippets_v2', 'style_profiles']) assert.equal(db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(table), undefined)
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='sessions'").get())
})
test('upgrade archives removed feature content before dropping tables, preserving other data and supporting repeat startup', t => {
  const dir = directory(t), file = join(dir, 'anna.db')
  const seed = new Database(file)
  seed.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT); INSERT INTO settings VALUES('schema_version','9');
    CREATE TABLE sessions(id TEXT PRIMARY KEY,raw_transcript TEXT); INSERT INTO sessions VALUES('kept','Dictation history');
    CREATE TABLE dictionary(id TEXT PRIMARY KEY,phrase TEXT,replacement TEXT,created_at TEXT); INSERT INTO dictionary VALUES('d','Anna','ANNA','today');
    CREATE TABLE notes(id TEXT,title TEXT,content TEXT); INSERT INTO notes VALUES('n','My note','Keep my words');
    CREATE TABLE snippets_v2(id TEXT,trigger_text TEXT,expansion TEXT); INSERT INTO snippets_v2 VALUES('s','hello','Hello there');
    CREATE TABLE style_profiles(id TEXT,prompt_addendum TEXT); INSERT INTO style_profiles VALUES('p','Use short sentences');`)
  seed.close()
  const app = load('src/main/db.ts', dir); app.initDB(); app.closeDB(); app.initDB(); app.closeDB()
  const backups = fs.readdirSync(join(dir, 'retired-feature-backups')); assert.equal(backups.length, 1)
  const backup = join(dir, 'retired-feature-backups', backups[0]), data = JSON.parse(fs.readFileSync(backup))
  assert.equal(data.tables.notes[0].content, 'Keep my words'); assert.equal(data.tables.snippets_v2[0].expansion, 'Hello there'); assert.equal(data.tables.style_profiles[0].prompt_addendum, 'Use short sentences')
  assert.equal(fs.statSync(backup).mode & 0o777, 0o600)
  const db = new Database(file); t.after(() => db.close())
  assert.equal(db.prepare('SELECT raw_transcript FROM sessions').get().raw_transcript, 'Dictation history')
  assert.equal(db.prepare('SELECT replacement FROM dictionary').get().replacement, 'ANNA')
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='notes'").get(), undefined)
})
test('archive failure leaves user data untouched', t => {
  const dir = directory(t), db = new Database(':memory:'); t.after(() => db.close())
  db.exec("CREATE TABLE notes(content TEXT); INSERT INTO notes VALUES('Do not lose this')")
  fs.writeFileSync(join(dir, 'retired-feature-backups'), 'blocking file')
  const { retireLegacyFeatures } = load('src/main/retire-legacy-features.ts', dir)
  assert.throws(() => retireLegacyFeatures(db, dir))
  assert.equal(db.prepare('SELECT content FROM notes').get().content, 'Do not lose this')
})
