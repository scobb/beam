import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { csvCell } from '../src/lib/csv'
import { createSqliteD1 } from './helpers/sqliteD1'

test('csvCell neutralises text a spreadsheet would run as a formula', () => {
  const cases: Array<[string | number | null | undefined, string]> = [
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-1', "'-1"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['  =1+1', "'  =1+1"],
    ['\t=1+1', "'\t=1+1"],
    ['\r=1+1', `"'\r=1+1"`],
    ['=HYPERLINK("https://evil.example","x")', `"'=HYPERLINK(""https://evil.example"",""x"")"`],
  ]
  for (const [input, expected] of cases) assert.equal(csvCell(input), expected, JSON.stringify(input))
})

test('csvCell leaves ordinary values as they were', () => {
  const cases: Array<[string | number | null | undefined, string]> = [
    ['/pricing?a=b', '/pricing?a=b'],
    ['https://example.com/a-b+c', 'https://example.com/a-b+c'],
    ['2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z'],
    ['a,b', '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ['two\nlines', '"two\nlines"'],
    [1920, '1920'],
    [-1, '-1'],
    ['', ''],
    [null, ''],
    [undefined, ''],
  ]
  for (const [input, expected] of cases) assert.equal(csvCell(input), expected, JSON.stringify(input))
})

test('the pageview export neutralises formulas in every visitor-supplied column', async () => {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('u1', 'owner@gmail.com', 'x', 'pro', ?, ?)").run(now, now)
  db.prepare("INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'a.example', 'A', ?)").run(now)
  db.prepare(`INSERT INTO pageviews (site_id, timestamp, path, referrer, country, device_type, browser, screen_width, language, utm_source, utm_medium, utm_campaign)
              VALUES ('s1', ?, '=p', '=r', '=c', '=d', '=b', 1920, '=l', '=us', '=um', '=uc')`).run(now)
  const token = await createJWT({ sub: 'u1', email: 'owner@gmail.com', plan: 'pro' }, 'jwt_test')
  const res = await app.request('https://beam-privacy.com/dashboard/sites/s1/export', {
    method: 'POST',
    headers: { cookie: `beam_session=${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: '',
  }, { DB: d1, BEAM_JWT_SECRET: 'jwt_test' })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/csv/)
  const [header, row] = (await res.text()).split('\n')
  assert.equal(header, 'timestamp,path,referrer,country,device_type,browser,screen_width,language,utm_source,utm_medium,utm_campaign')
  assert.equal(row, `${now},'=p,'=r,'=c,'=d,'=b,1920,'=l,'=us,'=um,'=uc`)
})
