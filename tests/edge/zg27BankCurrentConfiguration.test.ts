import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('ZG27 bank current production configuration', () => {
  it('updates current slugs without changing eight existing payment offers or unsafe partial states', () => {
    const output = execFileSync(process.execPath, ['tests/sql/zg27-bank-current-configuration.mjs'], {
      encoding: 'utf8', env: process.env, timeout: 45_000,
    });
    expect(output).toContain('ZG27 current bank SQL 21 PASS');
  }, 50_000);
});
