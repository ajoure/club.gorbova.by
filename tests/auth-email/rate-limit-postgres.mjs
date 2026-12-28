import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

// A fresh local socket-only PostgreSQL cluster; never uses a project database.
const bin = process.env.PG_TEST_BIN || '/opt/homebrew/opt/postgresql@17/bin';
const root = mkdtempSync(join(tmpdir(), 'auth-email-pg-'));
const data = join(root, 'data'), socket = join(root, 'socket');
mkdirSync(socket);
const run = (name, args) => {
  const result = spawnSync(join(bin, name), args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const args = ['-h', socket, '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const sql = query => run('psql', [...args, '-c', query]);
const asyncSql = query => new Promise((ok, fail) => {
  const child = spawn(join(bin, 'psql'), [...args, '-c', query]);
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('exit', code => code === 0 ? ok(out.trim()) : fail(Error(err)));
});
run('initdb', ['-D', data, '-A', 'trust', '--no-locale']);
run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h '' -k '${socket}'`, '-w', 'start']);
try {
  sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  const migration = readFileSync(resolve('supabase/migrations/20260710081749_3283ba13-18d1-40a4-9ae2-d1154cd39d6d.sql'), 'utf8');
  sql(migration.slice(0, migration.indexOf('CREATE OR REPLACE FUNCTION public.rr_get_or_create_pending_order')));
  const hit = (key = 'fixture-account', seconds = 300, max = 2) => `SET ROLE service_role; SELECT public.rr_public_rate_limit_hit('${key}', ${seconds}, ${max});`;
  const replies = await Promise.all(Array.from({ length: 16 }, () => asyncSql(hit())));
  assert.equal(replies.filter(value => value === 't').length, 2, 'atomic quota across concurrent sessions');
  assert.equal(sql("SELECT count FROM public.rr_public_rate_limits WHERE bucket_key='fixture-account'"), '16');
  const began = sql("SELECT window_started_at FROM public.rr_public_rate_limits WHERE bucket_key='fixture-account'");
  for (let n = 0; n < 3; n++) assert.equal(sql(hit()), 'f');
  assert.equal(sql("SELECT window_started_at FROM public.rr_public_rate_limits WHERE bucket_key='fixture-account'"), began, 'denial cannot slide the deadline');
  sql("UPDATE public.rr_public_rate_limits SET window_started_at=clock_timestamp()-interval '301 seconds' WHERE bucket_key='fixture-account'");
  assert.equal(sql(hit()), 't', 'fresh short window restores issuance');
  assert.equal(sql(hit('fixture-other')), 't', 'other account is independent');
  for (let n = 0; n < 26; n++) assert.equal(sql(hit('fixture-hour', 3600, 26)), 't');
  assert.equal(sql(hit('fixture-hour', 3600, 26)), 'f', 'hourly cap enforced');
  for (const role of ['anon', 'authenticated']) {
    const result = spawnSync(join(bin, 'psql'), [...args, '-c', `SET ROLE ${role}; SELECT public.rr_public_rate_limit_hit('x',300,2);`], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${role} must not reserve arbitrary buckets`);
    assert.match(result.stderr, /permission denied/);
    assert.equal(sql(`SELECT has_table_privilege('${role}','public.rr_public_rate_limits','SELECT')`), 'f');
  }
  console.log('PASS: real PostgreSQL concurrency, recovery, isolation, hourly cap and service-only ACL');
} finally {
  run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
}
