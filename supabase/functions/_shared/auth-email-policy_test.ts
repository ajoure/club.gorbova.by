import { assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { authEmailResponse, normalizeAuthEmail, reserveAuthEmail } from './auth-email-policy.ts'

const secret = 'local-fixture-key'
function counter() {
  let now = 0
  const rows = new Map<string, { started: number; count: number }>()
  const calls: any[] = []
  return {
    calls, rows, advance: (seconds: number) => { now += seconds },
    rpc: async (_name: string, args: any) => {
      calls.push(args)
      const old = rows.get(args._key)
      const row = !old || old.started < now - args._window_seconds ? { started: now, count: 0 } : old
      row.count++
      rows.set(args._key, row)
      return { data: row.count <= args._max, error: null }
    },
  }
}
Deno.test('normalizes valid emails and rejects invalid input', () => {
  assertEquals(normalizeAuthEmail('  Client@Example.test  '), 'client@example.test')
  for (const input of [null, {}, 3, '', 'bad', 'x@y', 'x'.repeat(321) + '@e.test']) assertEquals(normalizeAuthEmail(input), null)
})
Deno.test('shared account limit precedes lookup, normalizes keys and recovers after five minutes despite refusals', async () => {
  const db = counter()
  assertEquals(await reserveAuthEmail(db, 'Client@Example.test', null, secret), true)
  assertEquals(await reserveAuthEmail(db, ' client@example.test ', null, secret), true)
  for (let n = 0; n < 20; n++) {
    db.advance(14)
    assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), false)
  }
  db.advance(21)
  assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), true)
  assertEquals(db.calls.every(c => !c._key.includes('client@example.test')), true)
})
Deno.test('hourly and burst account thresholds; another client remains eligible', async () => {
  const db = counter()
  for (let window = 0; window < 12; window++) {
    assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), true)
    assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), true)
    assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), false)
    db.advance(301)
  }
  assertEquals(await reserveAuthEmail(db, 'client@example.test', null, secret), true)
  assertEquals(await reserveAuthEmail(db, 'other@example.test', null, secret), true)
})
Deno.test('IP burst rejects before consuming another account and recovers without sliding', async () => {
  const db = counter()
  for (let n = 0; n < 10; n++) assertEquals(await reserveAuthEmail(db, `c${n}@example.test`, '192.0.2.1', secret), true)
  const before = db.rows.size
  assertEquals(await reserveAuthEmail(db, 'new@example.test', '192.0.2.1', secret), false)
  assertEquals(db.rows.size, before)
  db.advance(301)
  assertEquals(await reserveAuthEmail(db, 'new@example.test', '192.0.2.1', secret), true)
})
Deno.test('backend errors fail closed and all valid public outcomes use one response', async () => {
  await assertRejects(() => reserveAuthEmail({ rpc: async () => ({ error: {} }) }, 'c@example.test', null, secret))
  const response = authEmailResponse({ 'Access-Control-Allow-Origin': '*' })
  assertEquals(response.status, 200)
  assertEquals(await response.text(), '{"success":true}')
})
