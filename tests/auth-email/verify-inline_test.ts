import { assertEquals } from 'jsr:@std/assert@1'
import { useClient } from './fixtures/client.ts'
import { hmacOtp } from '../../supabase/functions/_shared/inline-otp-crypto.ts'
let handler: (req: Request) => Promise<Response>
const original = Deno.serve
Deno.serve = ((fn: typeof handler) => { handler = fn }) as typeof Deno.serve
Deno.env.set('INLINE_OTP_PEPPER', 'fixture-pepper')
Deno.env.set('SUPABASE_URL', 'https://project.example.test')
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'fixture-key')
await import('../../supabase/functions/verify-inline-otp/index.ts')
Deno.serve = original
Deno.test('server accepts six/eight full digits and rejects other input before spending attempts', async () => {
  for (const code of ['012345', '01234567', '01234', '0123456', '012345678', '012345xx']) {
    let attempts = 0, reads = 0
    const expected = await hmacOtp(code, 'fixture-salt', 'fixture-pepper')
    useClient({
      from: () => {
        reads++
        const chain: any = { maybeSingle: async () => ({ data: { id: 'fixture', salt: 'fixture-salt' } }) }
        for (const method of ['select','eq','is','order','limit']) chain[method] = () => chain
        return chain
      },
      rpc: (_name: string, args: any) => {
        attempts++
        assertEquals(args.p_code_hash, expected)
        return { data: [{ status: 'expired' }] }
      },
    })
    const response = await handler(new Request('https://local.example.test', { method: 'POST', body: JSON.stringify({ email: 'client@example.test', code }) }))
    const valid = code.length === 6 || code.length === 8 && /^\d+$/.test(code)
    assertEquals((await response.json()).error, valid ? 'expired' : 'invalid_code')
    assertEquals(attempts, valid ? 1 : 0)
    assertEquals(reads, valid ? 1 : 0)
  }
})
