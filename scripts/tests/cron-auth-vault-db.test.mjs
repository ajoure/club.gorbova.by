// Native PostgreSQL, private Unix socket, synthetic credentials only. Vault and
// pg_cron API fixtures exercise SQL/rollback semantics, not Vault encryption.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const detected = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
const homebrew = '/opt/homebrew/opt/postgresql@17/bin';
const bin = process.env.CRON_AUTH_PG_BIN || (existsSync(join(homebrew, 'initdb')) ? homebrew : detected.stdout?.trim());
assert.ok(bin && existsSync(join(bin, 'initdb')), 'isolated PostgreSQL tools required');
const temp = mkdtempSync(join(tmpdir(), 'cron-auth-vault-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
const args = ['-h', socket, '-p', '55447', '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const run = (name, argv, input) => spawnSync(join(bin, name), argv, { encoding: 'utf8', input });
const command = (name, argv, input) => { const r = run(name, argv, input); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const sql = text => command('psql', args, text);
const migration = readFileSync(resolve(import.meta.dirname, '../../supabase/migrations/20261213104052_cron_auth_vault.sql'), 'utf8');
const preflight = readFileSync(resolve(import.meta.dirname, '../cron-auth/preflight.sql'), 'utf8');
const readback = readFileSync(resolve(import.meta.dirname, '../cron-auth/readback.sql'), 'utf8');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const endpoint = name => 'https://hdjgkjceownmmnrqqtuz.supabase.co/functions/v1/' + name;
const legacy = (fn, body, secret = 'synthetic-only-cron-credential') => `
  SELECT net.http_post(
    url := '${endpoint(fn)}',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '${secret}'),
    body := jsonb_build_object(${body})
  );
`;
const fixture = () => sql(`DROP SCHEMA IF EXISTS cron CASCADE; DROP SCHEMA IF EXISTS vault CASCADE; DROP SCHEMA IF EXISTS net CASCADE;
  CREATE SCHEMA cron; CREATE SCHEMA vault; CREATE SCHEMA net;
  CREATE TABLE cron.job(jobid bigint PRIMARY KEY,jobname text UNIQUE,schedule text,command text,active boolean DEFAULT true);
  CREATE TABLE cron.alter_calls(jobid bigint);
  CREATE FUNCTION cron.alter_job(job_id bigint,schedule text DEFAULT NULL,command text DEFAULT NULL,
    database text DEFAULT NULL,username text DEFAULT NULL,active boolean DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
    UPDATE cron.job SET command=coalesce($3,cron.job.command) WHERE jobid=$1;
    INSERT INTO cron.alter_calls VALUES($1);
  END $$;
  CREATE TABLE vault.secrets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text,description text,decrypted_secret text);
  CREATE VIEW vault.decrypted_secrets AS SELECT * FROM vault.secrets;
  CREATE FUNCTION vault.create_secret(new_secret text,new_name text DEFAULT NULL,new_description text DEFAULT '',new_key_id uuid DEFAULT NULL)
    RETURNS uuid LANGUAGE plpgsql AS $$ DECLARE result uuid; BEGIN
      INSERT INTO vault.secrets(name,description,decrypted_secret)VALUES($2,$3,$1)RETURNING id INTO result; RETURN result;
    END $$;
  CREATE TABLE net.requests(url text,headers jsonb,body jsonb);
  CREATE FUNCTION net.http_post(url text,headers jsonb,body jsonb)RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN
    INSERT INTO net.requests VALUES($1,$2,$3); RETURN 1;
  END $$;
  INSERT INTO cron.job VALUES(20,'telegram-media-worker-cron','* * * * *',${quote(legacy('telegram-media-worker-cron', "'limit', 10"))},true),
    (29,'system-health-full-check-daily','* * * * *',${quote(legacy('system-health-full-check', "'source', 'cron'"))},true),
    (44,'unrelated-job','*/5 * * * *','opaque-unrelated-command',false);`);
const state = () => sql(`SELECT jsonb_build_object('jobs',(SELECT jsonb_agg(to_jsonb(j)ORDER BY jobid)FROM cron.job j),
  'vault',(SELECT coalesce(jsonb_agg(to_jsonb(v)ORDER BY name),'[]')FROM vault.secrets v),'calls',(SELECT count(*)FROM cron.alter_calls),'http',(SELECT count(*)FROM net.requests));`);
const denied = () => {
  const r = run('psql', args, migration); assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cron_auth_vault_(?:migration_rejected|job_baseline_changed|duplicate_secret_name|replay_secret_missing|command_baseline_changed|existing_secret_mismatch|readback_failed)/);
  assert.doesNotMatch(r.stderr, /synthetic-only-cron-credential/);
};

test('native migration: exact conversion, replay, drift, rollback and runtime missing-secret safety', () => {
  command('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  command('pg_ctl', ['-D', data, '-l', join(temp, 'server.log'), '-o', `-h '' -k '${socket}' -p 55447`, '-w', 'start']);
  try {
    fixture();
    assert.match(sql(preflight), /legacy_exact/);
    const oldOther = sql('SELECT to_jsonb(j)FROM cron.job j WHERE jobid=44');
    sql(migration);
    const verification = sql(readback).split('\n').map(line => line.split('|'));
    assert.equal(verification.length, 2);
    assert.ok(verification.every(row => row.slice(2).every(value => value === 't')));
    assert.match(sql(preflight), /managed_candidate/);
    assert.equal(sql('SELECT count(*) FROM net.requests'), '0', 'apply must not enqueue requests');
    assert.equal(sql('SELECT count(*) FROM vault.secrets'), '2');
    assert.equal(sql('SELECT count(*) FROM cron.alter_calls'), '2');
    assert.equal(sql('SELECT to_jsonb(j)FROM cron.job j WHERE jobid=44'), oldOther);
    assert.equal(sql("SELECT bool_and(schedule='* * * * *' AND active AND position('synthetic-only-cron-credential' IN command)=0)FROM cron.job WHERE jobid IN(20,29)"), 't');
    const once = state(); sql(migration); assert.equal(state(), once, 'exact replay has no writes');
    // Execute the new cron commands in the isolated fixture, not production.
    for (const id of [20,29]) sql(sql('SELECT command FROM cron.job WHERE jobid=' + id));
    const sent = JSON.parse(sql('SELECT jsonb_agg(to_jsonb(r)ORDER BY url)FROM net.requests r'));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map(r => [r.url,r.body]), [[endpoint('system-health-full-check'),{source:'cron'}],[endpoint('telegram-media-worker-cron'),{limit:10}]]);
    assert.ok(sent.every(r => r.headers['x-cron-secret'] === 'synthetic-only-cron-credential' && r.headers['Content-Type'] === 'application/json'));
    for (const mutation of ["DELETE FROM vault.secrets WHERE name='telegram_media_worker_cron_secret'",
      "UPDATE vault.secrets SET decrypted_secret='' WHERE name='telegram_media_worker_cron_secret'"]) {
      fixture(); sql(migration); const cmd=sql('SELECT command FROM cron.job WHERE jobid=20'); sql(mutation);
      assert.notEqual(run('psql',args,cmd).status,0); assert.equal(sql('SELECT count(*)FROM net.requests'),'0');
      const before=state(); denied(); assert.equal(state(),before);
    }
    for (const mutation of [
      "DELETE FROM cron.job WHERE jobid=29", "UPDATE cron.job SET active=false WHERE jobid=29",
      "UPDATE cron.job SET jobname='wrong' WHERE jobid=29", "UPDATE cron.job SET schedule='0 5 * * *' WHERE jobid=29",
      "UPDATE cron.job SET command=replace(command,'system-health-full-check','different-handler')WHERE jobid=29",
      "UPDATE cron.job SET command=replace(command,'''cron''','''not-cron''')WHERE jobid=29",
      "UPDATE cron.job SET command=replace(command,'''cron''','''CRON''')WHERE jobid=29",
      "UPDATE cron.job SET command=replace(command,'synthetic-only-cron-credential','')WHERE jobid=29",
      "UPDATE cron.job SET command=command||' SELECT 1;' WHERE jobid=29",
      "UPDATE cron.job SET command=replace(command,'jsonb_build_object(''limit'', 10)','jsonb_build_object(''limit'', 50)')WHERE jobid=20",
      "INSERT INTO vault.secrets(name,decrypted_secret)VALUES('system_health_full_check_cron_secret','conflicting-synthetic-value')",
      "INSERT INTO vault.secrets(name,decrypted_secret)VALUES('system_health_full_check_cron_secret','x'),('system_health_full_check_cron_secret','x')"
    ]) {
      fixture();sql(mutation);const before=state();denied();assert.equal(state(),before,'entire operation must roll back, including job20');
    }
    // A provider error containing arguments must not expose them in the error.
    fixture(); sql(`CREATE OR REPLACE FUNCTION vault.create_secret(new_secret text,new_name text DEFAULT NULL,new_description text DEFAULT '',new_key_id uuid DEFAULT NULL)
      RETURNS uuid LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'provider_error %',$1;END$$;`);
    const beforeFailure=state();denied();assert.equal(state(),beforeFailure);
    // Readback mismatch must roll back both the vault insert and first change.
    fixture(); sql(`CREATE OR REPLACE FUNCTION cron.alter_job(job_id bigint,schedule text DEFAULT NULL,command text DEFAULT NULL,database text DEFAULT NULL,username text DEFAULT NULL,active boolean DEFAULT NULL)
      RETURNS void LANGUAGE sql AS $$UPDATE cron.job SET command='unexpected' WHERE jobid=$1$$;`);
    const beforeReadback=state();denied();assert.equal(state(),beforeReadback);
    // Each legacy job keeps its own credential; no shared-secret assumption.
    fixture();sql("UPDATE cron.job SET command=replace(command,'synthetic-only-cron-credential','second-synthetic-credential')WHERE jobid=29");sql(migration);
    assert.equal(sql('SELECT count(DISTINCT decrypted_secret)FROM vault.secrets'),'2');
    // Reuse a matching Vault value without rotation or a second Vault row.
    fixture();sql("INSERT INTO vault.secrets(name,decrypted_secret)VALUES('telegram_media_worker_cron_secret','synthetic-only-cron-credential')");
    const initialId=sql("SELECT id FROM vault.secrets WHERE name='telegram_media_worker_cron_secret'");sql(migration);
    assert.equal(sql("SELECT id FROM vault.secrets WHERE name='telegram_media_worker_cron_secret'"),initialId);
    assert.equal(sql('SELECT count(*)FROM vault.secrets'),'2');
    // Managed postgres has SELECT but no table/column UPDATE on cron.job.
    // pg_cron's C API authorizes the owning job role internally. This isolated
    // PL/pgSQL fixture uses SECURITY DEFINER only to model that API boundary;
    // production's function definition/ACL is neither replaced nor widened.
    fixture();
    sql(`CREATE ROLE cron_migrator NOLOGIN NOSUPERUSER;
      GRANT USAGE ON SCHEMA cron,vault,net TO cron_migrator;
      GRANT SELECT ON cron.job,vault.secrets,vault.decrypted_secrets TO cron_migrator;
      GRANT INSERT ON vault.secrets TO cron_migrator;
      ALTER FUNCTION cron.alter_job(bigint,text,text,text,text,boolean) SECURITY DEFINER;`);
    assert.equal(sql("SELECT has_table_privilege('cron_migrator','cron.job','UPDATE') OR has_any_column_privilege('cron_migrator','cron.job','UPDATE')"),'f');
    const forbiddenLock = migration.replace('FROM cron.job WHERE jobid=target.job_id;',
      'FROM cron.job WHERE jobid=target.job_id FOR UPDATE;');
    assert.notEqual(forbiddenLock,migration);
    const beforeAcl = state();
    const rejected = run('psql',args,'SET ROLE cron_migrator;\n'+forbiddenLock);
    assert.notEqual(rejected.status,0,'old row lock must fail under managed ACL');
    assert.match(rejected.stderr,/cron_auth_vault_migration_rejected/);
    assert.equal(state(),beforeAcl,'permission failure rolls back without mutations');
    sql('SET ROLE cron_migrator;\n'+migration);
    assert.ok(sql(readback).split('\n').every(line=>line.split('|').slice(2).every(value=>value==='t')));
    assert.equal(sql('SELECT to_jsonb(j)FROM cron.job j WHERE jobid=44'),oldOther);
    assert.equal(sql('SELECT count(*)FROM net.requests'),'0');
    const afterAcl = state();sql('SET ROLE cron_migrator;\n'+migration);
    assert.equal(state(),afterAcl,'restricted-role replay has no writes');
  } finally { command('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']); }
});
