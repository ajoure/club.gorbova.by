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
const nativeCI = process.env.BROADCAST_IMAGES_NATIVE_TEST === '1';
assert.ok(bin && existsSync(join(bin, nativeCI ? 'psql' : 'initdb')), 'PostgreSQL tools required');
const temp = mkdtempSync(join(tmpdir(), 'broadcast-images-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
const args = nativeCI ? ['-d', process.env.PGDATABASE, '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'] : ['-h', socket, '-p', '55443', '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const run = (name, argv, input) => spawnSync(join(bin, name), argv, { encoding: 'utf8', input });
const command = (name, argv, input) => { const r = run(name, argv, input); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const sql = text => command('psql', args, text);
const denied = text => { const r = run('psql', args, text); assert.notEqual(r.status, 0); assert.match(r.stderr, /row-level security|unexpected settings/); };
const migration = readFileSync(resolve(import.meta.dirname, '../../supabase/migrations/20261203080015_broadcast_email_images.sql'), 'utf8');
const preflight = readFileSync(resolve(import.meta.dirname, '../broadcast-email-images-preflight.sql'), 'utf8');
const object = '00000000-0000-4000-8000-000000000001.png';
const actor = role => `SET ROLE authenticated; SET request.test_role='${role}';`;
const insert = name => `INSERT INTO storage.objects VALUES ('broadcast-email-images','${name}');`;
const anonOldRoundTrip = label => {
  assert.equal(sql(`SET ROLE anon;
    INSERT INTO storage.objects VALUES ('old','${label}');
    SELECT count(*) FROM storage.objects WHERE bucket_id='old' AND name='${label}';
    UPDATE storage.objects SET name='${label}-updated' WHERE bucket_id='old' AND name='${label}';
    DELETE FROM storage.objects WHERE bucket_id='old' AND name='${label}-updated';
    SELECT count(*) FROM storage.objects WHERE bucket_id='old' AND name IN ('${label}','${label}-updated');`), '1\n0');
};

test('email images migration fails closed and isolates admin uploads from existing buckets', () => {
  if (!nativeCI) {
    command('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
    command('pg_ctl', ['-D', data, '-l', join(temp, 'server.log'), '-o', `-h '' -k '${socket}' -p 55443`, '-w', 'start']);
  } else {
    // Explicit ephemeral CI service only; never point this fixture at production.
    assert.equal(process.env.PGHOST, '127.0.0.1');
    assert.equal(process.env.PGDATABASE, 'broadcast_images_native_test');
  }
  try {
    sql(`CREATE ROLE authenticated; CREATE ROLE anon; CREATE SCHEMA storage; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT '00000000-0000-4000-8000-000000000099'::uuid$$;
      CREATE FUNCTION public.has_role_v2(uuid,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT coalesce(current_setting('request.test_role',true)=$2,false)$$;
      -- Match production ACL: anon/PUBLIC cannot execute the role helper.
      REVOKE EXECUTE ON FUNCTION public.has_role_v2(uuid,text) FROM PUBLIC,anon;
      GRANT EXECUTE ON FUNCTION public.has_role_v2(uuid,text) TO authenticated;
      CREATE TABLE storage.buckets(id text PRIMARY KEY, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      CREATE TABLE storage.objects(bucket_id text, name text);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      GRANT USAGE ON SCHEMA storage,auth TO authenticated,anon;
      GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO authenticated,anon;
      CREATE POLICY old_bucket_policy ON storage.objects FOR ALL TO authenticated USING(bucket_id='old') WITH CHECK(bucket_id='old');
      CREATE POLICY old_bucket_anon_policy ON storage.objects FOR ALL TO anon USING(bucket_id='old') WITH CHECK(bucket_id='old');`);
    assert.equal(sql("SELECT has_function_privilege('anon','public.has_role_v2(uuid,text)','EXECUTE')"), 'f');
    assert.equal(sql("SELECT has_function_privilege('authenticated','public.has_role_v2(uuid,text)','EXECUTE')"), 't');
    const roleHelperAcl = () => sql("SELECT proacl::text FROM pg_proc WHERE oid='public.has_role_v2(uuid,text)'::regprocedure");
    const beforeAcl = roleHelperAcl();
    anonOldRoundTrip('anon-before');
    denied(migration);
    assert.equal(sql("SELECT count(*) FROM pg_policies WHERE policyname LIKE 'broadcast_email_images_%'"), '0');
    sql("INSERT INTO storage.buckets VALUES ('broadcast-email-images',true,5242880,ARRAY['image/png','image/jpeg','image/gif','image/webp'])");
    denied(migration);
    sql("UPDATE storage.buckets SET public=false");
    const fingerprint = () => sql("SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY policyname)::text) FROM pg_policies p WHERE schemaname='storage' AND tablename='objects' AND policyname IN ('old_bucket_policy','old_bucket_anon_policy')");
    const preflightHash = () => sql(preflight).split('\n').at(-1);
    const before = fingerprint(), beforePreflightHash = preflightHash();
    sql(migration); assert.equal(fingerprint(), before);
    assert.equal(preflightHash(), beforePreflightHash); // all six target policies excluded
    assert.equal(sql("SELECT count(*) FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname LIKE 'broadcast_email_images_%'"), '6');
    anonOldRoundTrip('anon-after');
    assert.equal(roleHelperAcl(), beforeAcl);
    assert.equal(sql("SELECT has_function_privilege('anon','public.has_role_v2(uuid,text)','EXECUTE')"), 'f');
    const deniedHelper = run('psql', args, "SET ROLE anon; SELECT public.has_role_v2(auth.uid(),'admin');");
    assert.notEqual(deniedHelper.status, 0); assert.match(deniedHelper.stderr, /permission denied for function has_role_v2/);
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
    sql('CREATE POLICY broad_authenticated_insert ON storage.objects FOR ALL TO authenticated USING(true) WITH CHECK(true)');
    sql('CREATE POLICY broad_anon_all ON storage.objects FOR ALL TO anon USING(true) WITH CHECK(true)');
    anonOldRoundTrip('anon-broad-all');
    denied(actor('support')+insert(object));
    denied('SET ROLE anon;'+insert(object));
    denied(actor('admin')+insert('private-name.png'));
    sql(actor('admin')+insert(object.replace('000000000001','000000000002')));
    assert.equal(sql(actor('admin')+'SELECT count(*) FROM storage.objects'), '1'); // old bucket only
    assert.equal(sql('SET ROLE anon;SELECT count(*) FROM storage.objects'), '1');
    assert.equal(sql(actor('admin')+`WITH changed AS (UPDATE storage.objects SET name='replacement.png' WHERE bucket_id='broadcast-email-images' RETURNING 1) SELECT count(*) FROM changed`), '0');
    assert.equal(sql(actor('admin')+"WITH changed AS (DELETE FROM storage.objects WHERE bucket_id='broadcast-email-images' RETURNING 1) SELECT count(*) FROM changed"), '0');
    assert.equal(sql("SELECT count(*) FROM storage.objects WHERE bucket_id='broadcast-email-images'"), '3');
    assert.equal(roleHelperAcl(), beforeAcl);
    console.log('PASS real restricted helper ACL unchanged; old-bucket anon CRUD before/after/broad ALL; admin2/nonadmin6/anon denial; path4 denial; no list/update/delete; old policies unchanged');
  } finally { if (!nativeCI) command('pg_ctl', ['-D',data,'-m','fast','-w','stop']); }
});
