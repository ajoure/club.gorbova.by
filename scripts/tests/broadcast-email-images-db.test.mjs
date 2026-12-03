// Real isolated PostgreSQL: synthetic identities, private Unix socket, no TCP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const homebrew = '/opt/homebrew/opt/postgresql@17/bin';
const detected = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
const bin = process.env.BROADCAST_IMAGES_PG_BIN || (existsSync(join(homebrew, 'initdb')) ? homebrew : detected.stdout?.trim());
assert.ok(bin && existsSync(join(bin, 'initdb')), 'PostgreSQL 17 tools required');
const temp = mkdtempSync(join(tmpdir(), 'broadcast-images-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
const args = ['-h', socket, '-p', '55443', '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const run = (name, argv, input) => spawnSync(join(bin, name), argv, { encoding: 'utf8', input });
const command = (name, argv, input) => { const r = run(name, argv, input); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const sql = text => command('psql', args, text);
const denied = text => { const r = run('psql', args, text); assert.notEqual(r.status, 0); assert.match(r.stderr, /row-level security|unexpected settings/); };
const migration = readFileSync(resolve(import.meta.dirname, '../../supabase/migrations/20261203080015_broadcast_email_images.sql'), 'utf8');
const object = '00000000-0000-4000-8000-000000000001.png';
const actor = role => `SET ROLE authenticated; SET request.test_role='${role}';`;
const insert = name => `INSERT INTO storage.objects VALUES ('broadcast-email-images','${name}');`;

test('email images migration fails closed and isolates admin uploads from existing buckets', () => {
  command('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  command('pg_ctl', ['-D', data, '-l', join(temp, 'server.log'), '-o', `-h '' -k '${socket}' -p 55443`, '-w', 'start']);
  try {
    sql(`CREATE ROLE authenticated; CREATE ROLE anon; CREATE SCHEMA storage; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT '00000000-0000-4000-8000-000000000099'::uuid$$;
      CREATE FUNCTION public.has_role_v2(uuid,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT coalesce(current_setting('request.test_role',true)=$2,false)$$;
      CREATE TABLE storage.buckets(id text PRIMARY KEY, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      CREATE TABLE storage.objects(bucket_id text, name text);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      GRANT USAGE ON SCHEMA storage,auth TO authenticated,anon;
      GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO authenticated,anon;
      CREATE POLICY old_bucket_policy ON storage.objects FOR ALL TO authenticated USING(bucket_id='old') WITH CHECK(bucket_id='old');`);
    denied(migration);
    assert.equal(sql("SELECT count(*) FROM pg_policies WHERE policyname LIKE 'broadcast_email_images_%'"), '0');
    sql("INSERT INTO storage.buckets VALUES ('broadcast-email-images',false,5242880,ARRAY['image/png','image/jpeg','image/gif','image/webp'])");
    denied(migration);
    sql("UPDATE storage.buckets SET public=true");
    const fingerprint = () => sql("SELECT md5(row_to_json(p)::text) FROM pg_policies p WHERE policyname='old_bucket_policy'");
    const before = fingerprint(); sql(migration); assert.equal(fingerprint(), before);
    for (const role of ['admin','super_admin']) sql(actor(role)+insert(object));
    for (const role of ['user','support','editor','menedzher','admin_gost','']) denied(actor(role)+insert(object));
    denied('SET ROLE anon;'+insert(object));
    for (const name of ['private-name.png','00000000-0000-4000-8000-000000000001.svg','folder/'+object,'00000000-0000-1000-8000-000000000001.png']) denied(actor('admin')+insert(name));
    assert.equal(sql(actor('admin')+'SELECT count(*) FROM storage.objects'), '0'); // no listing policy
    assert.equal(sql(actor('admin')+`WITH changed AS (UPDATE storage.objects SET name='replacement.png' RETURNING 1) SELECT count(*) FROM changed`), '0');
    assert.equal(sql(actor('admin')+'WITH changed AS (DELETE FROM storage.objects RETURNING 1) SELECT count(*) FROM changed'), '0');
    sql(actor('user')+"INSERT INTO storage.objects VALUES ('old','unchanged.txt')");
    assert.equal(sql(actor('user')+"SELECT count(*) FROM storage.objects WHERE bucket_id='old'"), '1');
    // Even an unrelated future broad permissive INSERT cannot grant non-admin writes here.
    sql('CREATE POLICY broad_authenticated_insert ON storage.objects FOR INSERT TO authenticated WITH CHECK(true)');
    denied(actor('support')+insert(object));
    assert.equal(sql("SELECT count(*) FROM storage.objects WHERE bucket_id='broadcast-email-images'"), '2');
    console.log('PASS missing/misconfigured bucket; admin2/nonadmin6/anon denial; path4 denial; no list/update/delete; old policy unchanged; broad-policy guard');
  } finally { command('pg_ctl', ['-D',data,'-m','fast','-w','stop']); }
});
