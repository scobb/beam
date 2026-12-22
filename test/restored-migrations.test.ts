import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createSqliteD1 } from './helpers/sqliteD1'

test('the two migrations production recorded in April 2026 keep their exact names and add their columns', () => {
  // Wrangler tracks migrations by filename: renaming either would run it again
  // in production, where the column exists, and fail.
  for (const name of ['0017_add_activation_email_sent_at', '0018_add_hide_beam_badge']) assert.ok(existsSync(`migrations/${name}.sql`), name)
  const { db } = createSqliteD1()
  const columns = (table: string) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(r => (r as { name: string }).name)
  assert.ok(columns('users').includes('activation_email_sent_at'))
  assert.ok(columns('sites').includes('hide_beam_badge'))
})
