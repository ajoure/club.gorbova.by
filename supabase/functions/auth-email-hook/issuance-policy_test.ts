import 'npm:@react-email/render@0.0.17'
import { assertEquals, assertRejects } from 'jsr:@std/assert@1'
import * as React from 'npm:react@18.3.1'
import { createAuthEmailHandler, EmailAPIError, type AuthEmailDefinitions } from 'npm:@lovable.dev/email-js@0.1.0'
import { guardAuthEmailDefinitions } from './issuance-policy.ts'

const actions = ['signup', 'invite', 'magiclink', 'recovery', 'email_change', 'reauthentication'] as const
const fixtureKey = 'local-fixture-key'
const templates = Object.fromEntries(actions.map(type => [type, { subject: 'Fixture', render: () => React.createElement('p', null, 'Fixture') }])) as unknown as AuthEmailDefinitions
function db(privileged = false, limited = false) {
  const calls: string[] = []
  return { calls,
    rpc: async (name: string) => { calls.push(name); return { data: name === 'has_role_v2' ? privileged : !limited } },
    auth: { admin: { listUsers: async () => ({ data: { users: [{ id: 'fixture-user', email: 'client@example.test' }] } }) } },
  }
}
const data = (action_type: typeof actions[number]) => ({ action_type, email: 'client@example.test', old_email: null, new_email: null, site_url: null, token: null, new_token: null, url: 'https://example.test/verify' })
Deno.test('all privileged email access types refuse before rendering, including recovery', async () => {
  for (const action of actions) {
    const guarded = guardAuthEmailDefinitions(templates, db(true), fixtureKey)
    const definition = guarded[action]
    if (typeof definition !== 'function') throw new Error('Expected wrapped definition')
    const error = await assertRejects(() => Promise.resolve(definition(data(action))), EmailAPIError)
    assertEquals((error as EmailAPIError).retryable, false)
  }
})
Deno.test('ordinary accounts may render; changing a privileged existing mailbox also refuses', async () => {
  const guarded = guardAuthEmailDefinitions(templates, db(), fixtureKey)
  for (const action of actions) {
    const definition = guarded[action]
    if (typeof definition !== 'function') throw new Error('Expected wrapped definition')
    const result = await definition(data(action))
    assertEquals(result.subject, 'Fixture')
  }
  const mock = db(true)
  const definition = guardAuthEmailDefinitions(templates, mock, fixtureKey).email_change
  if (typeof definition !== 'function') throw new Error('Expected wrapped definition')
  await assertRejects(() => Promise.resolve(definition({ ...data('email_change'), email: 'new@example.test', old_email: 'client@example.test' })), EmailAPIError)
})
Deno.test('limited accounts refuse and unavailable role lookup fails closed', async () => {
  const limited = guardAuthEmailDefinitions(templates, db(false, true), fixtureKey).magiclink
  if (typeof limited !== 'function') throw new Error('Expected wrapped definition')
  await assertRejects(() => Promise.resolve(limited(data('magiclink'))), EmailAPIError)
  const mock = db()
  mock.rpc = async name => name === 'has_role_v2' ? { data: undefined, error: {} } as any : { data: true }
  const broken = guardAuthEmailDefinitions(templates, mock, fixtureKey).recovery
  if (typeof broken !== 'function') throw new Error('Expected wrapped definition')
  await assertRejects(() => Promise.resolve(broken(data('recovery'))))
})

async function signedRequest(action: typeof actions[number], valid = true) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const body = JSON.stringify({ type: 'auth', version: '1', run_id: 'local-fixture-run', data: data(action) })
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(fixtureKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const digest = await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`))
  const signature = 'sha256=' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  return new Request('https://local.example.test', { method: 'POST', headers: { 'x-lovable-timestamp': timestamp, 'x-lovable-signature': valid ? signature : 'invalid' }, body })
}
Deno.test('pinned real SDK verifies signature before quota/role access and returns permanent refusal without sending', async () => {
  const mock = db(true)
  const handler = createAuthEmailHandler({ apiKey: fixtureKey, from: 'sender@example.test', emails: guardAuthEmailDefinitions(templates, mock, fixtureKey) })
  const fetchOriginal = globalThis.fetch
  let sends = 0
  globalThis.fetch = () => { sends++; throw new Error('Network forbidden in this test') }
  try {
    assertEquals((await handler(await signedRequest('magiclink', false))).status, 401)
    assertEquals(mock.calls.length, 0)
    for (const action of ['magiclink', 'recovery'] as const) {
      const response = await handler(await signedRequest(action))
      assertEquals(response.status, 400)
      assertEquals(await response.json(), { error: 'Email send rejected' })
    }
    assertEquals(sends, 0)
  } finally { globalThis.fetch = fetchOriginal }
})

Deno.test('ordinary signed delivery preserves the SDK run idempotency key', async () => {
  const handler = createAuthEmailHandler({ apiKey: fixtureKey, from: 'sender@example.test', emails: guardAuthEmailDefinitions(templates, db(), fixtureKey) })
  const original = globalThis.fetch
  let sends = 0
  globalThis.fetch = async (_url, init) => {
    sends++
    assertEquals(new Headers(init?.headers).get('Idempotency-Key'), 'local-fixture-run')
    return Response.json({ success: true })
  }
  try {
    const response = await handler(await signedRequest('magiclink'))
    assertEquals(response.status, 200)
    assertEquals(await response.json(), { success: true, sent: true })
    assertEquals(sends, 1)
  } finally { globalThis.fetch = original }
})
