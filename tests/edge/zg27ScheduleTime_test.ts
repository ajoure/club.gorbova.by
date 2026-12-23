import { sameZg27UtcSecond } from '../../supabase/functions/_shared/zg27-schedule-time.ts';
function check(a: unknown, b: unknown, expected: boolean) {
  if (sameZg27UtcSecond(a,b) !== expected) throw Error(`unexpected comparison: ${a}, ${b}`);
}
Deno.test('observed truncation deltas and exact second pass', () => {
  const anchor = '2026-12-22T18:00:56.000Z';
  for (const ms of [0,118,136,250,937,999]) {
    const actual = new Date(Date.parse(anchor)+ms).toISOString();
    check(actual,anchor,true); check(anchor,actual,true);
  }
});
Deno.test('1000 and 2000 milliseconds never pass', () => {
  check('2026-12-22T18:00:57Z','2026-12-22T18:00:56Z',false);
  check('2026-12-22T18:00:58Z','2026-12-22T18:00:56Z',false);
});
Deno.test('one millisecond crossing second or day fails', () => {
  check('2026-12-22T18:00:56.999Z','2026-12-22T18:00:57.000Z',false);
  check('2026-12-22T23:59:59.999Z','2026-12-23T00:00:00.000Z',false);
});
Deno.test('invalid or absent inputs fail closed', () => {
  for (const a of [null,undefined,'bad','',NaN]) check(a,'2026-12-22T18:00:56Z',false);
  check('bad','bad',false);
});
Deno.test('timezone offsets denote the same UTC second', () => {
  check('2026-12-22T21:00:56.937+03:00','2026-12-22T18:00:56Z',true);
});
