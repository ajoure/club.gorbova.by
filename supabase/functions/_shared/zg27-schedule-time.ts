/** Compare schedule anchors within the same UTC second; never a sliding tolerance. */
export function sameZg27UtcSecond(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Date.parse(actual), b = Date.parse(expected);
  return Number.isFinite(a) && Number.isFinite(b) && Math.floor(a / 1000) === Math.floor(b / 1000);
}
