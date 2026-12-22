import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createSqliteD1 } from './helpers/sqliteD1'

/** One database binding serves every request to an instance, so it must be wrapped for Sentry at most once. */
test('repeated requests leave the database binding as it was after the first', async () => {
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: createSqliteD1().d1, KV: kv, BEAM_JWT_SECRET: 'jwt_test', PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const request = () => app.request('https://beam-privacy.com/no-such-page', {}, env)
  assert.equal((await request()).status, 404)
  const { prepare } = env.DB
  for (let i = 0; i < 5; i++) await request()
  assert.equal(env.DB.prepare, prepare)
  assert.deepEqual(await env.DB.prepare('SELECT 1 AS one').first(), { one: 1 })
})
