import { assertEquals } from 'jsr:@std/assert@1'
import { useClient } from './fixtures/client.ts'
import { resetSmtp, sent } from './fixtures/smtp.ts'

let handler: (req: Request) => Promise<Response>
const serve = Deno.serve
Deno.serve = ((fn: typeof handler) => { handler = fn }) as typeof Deno.serve
Deno.env.set('SUPABASE_URL', 'https://project.example.test')
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'local-fixture-key')
Deno.env.set('YANDEX_SMTP_PASSWORD', 'local-fixture-password')
await import('../../supabase/functions/auth-actions/index.ts')
Deno.serve = serve

function db(options: { exists?: boolean; confirmed?: boolean; privileged?: boolean; limited?: boolean; limiterError?: boolean; roleError?: boolean; linkError?: boolean } = {}) {
  let lookups = 0, links = 0, creates = 0
  const calls: string[] = []
  const client = {
    rpc: (name: string) => {
      calls.push(name)
      if (name === 'rr_public_rate_limit_hit') return { data: !options.limited, error: options.limiterError ? {} : null }
      return { data: Boolean(options.privileged), error: options.roleError ? {} : null }
    },
    auth: { admin: {
      listUsers: () => { lookups++; return { data: { users: options.exists ? [{ id: 'fixture-user', email: 'client@example.test', email_confirmed_at: options.confirmed ? '2026-01-01' : null }] : [] } } },
      generateLink: () => { links++; return { data: options.linkError ? null : { properties: { action_link: 'https://project.example.test/auth/v1/verify?token=fixture' } } } },
      createUser: () => { creates++; throw new Error('unexpected provisioning') },
    } },
    from: () => {
      const chain: any = { then: (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve), maybeSingle: async () => ({ data: null }), insert: async () => ({ error: null }) }
      for (const method of ['select', 'eq', 'ilike', 'is', 'in', 'order', 'limit']) chain[method] = () => chain
      return chain
    },
  }
  return { client, calls, state: () => ({ lookups, links, creates }) }
}
const request = (action: string, email = ' Client@Example.test ') => new Request('https://local.example.test', { method: 'POST', body: JSON.stringify({ action, email }) })
Deno.test('actual actions handler returns the identical status/body for all valid outcomes', async () => {
  for (const action of ['reset_password', 'confirm_signup']) {
    for (const options of [{}, { exists: true }, { exists: true, confirmed: true }, { exists: true, privileged: true }, { limited: true }, { limiterError: true }, { exists: true, roleError: true }, { exists: true, linkError: true }]) {
      const mock = db(options); useClient(mock.client); resetSmtp()
      const response = await handler(request(action))
      assertEquals(response.status, 200)
      assertEquals(await response.text(), '{"success":true}')
      assertEquals(mock.calls[0], 'rr_public_rate_limit_hit')
      if (options.limited || options.limiterError) assertEquals(mock.state(), { lookups: 0, links: 0, creates: 0 })
      if (options.privileged || options.roleError) { assertEquals(mock.state().links, 0); assertEquals(sent, 0) }
      if (options.exists && !options.privileged && !options.roleError && !options.linkError && !(action === 'confirm_signup' && options.confirmed)) assertEquals(sent, 1)
    }
    const mock = db({ exists: true }); useClient(mock.client); resetSmtp(true)
    const response = await handler(request(action))
    assertEquals(response.status, 200)
    assertEquals(await response.text(), '{"success":true}')
  }
})
Deno.test('invalid inputs consume no quota and password grant is not part of this handler', async () => {
  const mock = db(); useClient(mock.client)
  assertEquals((await handler(request('password'))).status, 400)
  assertEquals((await handler(request('reset_password', 'bad'))).status, 400)
  assertEquals(mock.calls.length, 0)
})
