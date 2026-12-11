import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type Database from 'better-sqlite3'

/** Archive user-created content before retiring the removed feature tables. */
export function retireLegacyFeatures(db: Database.Database, userData: string): void {
  const tables = ['snippets', 'snippets_v2', 'style_profiles', 'notes']
  const content: Record<string, unknown[]> = {}
  for (const table of tables) {
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
      const rows = db.prepare(`SELECT * FROM ${table}`).all()
      if (rows.length) content[table] = rows
    }
  }
  if (Object.keys(content).length) {
    const directory = join(userData, 'retired-feature-backups')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(join(directory, `${Date.now()}-${randomUUID()}.json`), JSON.stringify({ version: 1, archivedAt: new Date().toISOString(), tables: content }), { mode: 0o600, flag: 'wx' })
  }
  db.transaction(() => {
    for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`)
  })()
}
