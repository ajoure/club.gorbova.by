// Real isolated PostgreSQL 17; synthetic profiles only, private Unix socket, no TCP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const root = resolve(import.meta.dirname, '../..');
const homebrew = '/opt/homebrew/opt/postgresql@17/bin';
const detected = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
const bin = process.env.BROADCAST_SEGMENTS_PG_BIN || (existsSync(join(homebrew, 'initdb')) ? homebrew : detected.stdout?.trim());
assert.ok(bin && existsSync(join(bin, 'initdb')), 'Install PostgreSQL server tools or set BROADCAST_SEGMENTS_PG_BIN');
const temp = mkdtempSync(join(tmpdir(), 'broadcast-segments-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
function command(name, args, input) {
  const r = spawnSync(join(bin, name), args, { encoding: 'utf8', input });
  assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
}
const args = ['-h', socket, '-p', '55439', '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
const sql = text => command('psql', args, text);
const source = path => readFileSync(join(root, path), 'utf8');
function definition(text, name) {
  const start = text.search(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION ${name.replaceAll('.', '\\.')}\\(`));
  assert.notEqual(start, -1, name);
  const body = text.slice(start), tag = body.match(/AS (\$[a-zA-Z_]*\$)/)[1];
  const end = body.indexOf(tag, body.indexOf(tag) + tag.length);
  assert.notEqual(end, -1); return body.slice(0, end + tag.length + 1);
}
const original = source('supabase/migrations/20260701113140_8dec876d-beca-41a7-bc7c-59a10dc28519.sql');
const sms = source('supabase/migrations/20261123061601_sms_broadcast_channel_dispatch.sql');
const funnel = source('supabase/migrations/20261120100609_telegram_funnel_buttons.sql');
const bulk = source('supabase/migrations/20261120135114_telegram_funnel_bulk_audience.sql');
const migration = source('supabase/migrations/20261202122444_broadcast_funnel_segment_audience.sql');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const q = x => `'${JSON.stringify(x).replaceAll("'", "''")}'::jsonb`;
const tag = (value, n) => ({ id: `tag-${n}`, kind: 'tag', tag: value, negate: false });
const segment = { version: 1, root: { id: 'root', op: 'and', args: [
  { id: 'groups', op: 'or', args: [tag('group-a', 1), tag('group-b', 2)] },
  { id: 'not-buyer', kind: 'product', relation: 'purchased', product_id: id(90), negate: true },
] } };
const filters = extra => ({ include: [], exclude: [], club_ids: [], ...extra });
const users = f => JSON.parse(sql(`SELECT coalesce(json_agg(t.user_id ORDER BY t.user_id),'[]') FROM resolve_broadcast_audience_user_ids(${q(f)}) t;`));
const contacts = f => JSON.parse(sql(`SELECT coalesce(json_agg(t.profile_id ORDER BY t.profile_id),'[]') FROM resolve_broadcast_audience_contacts(${q(f)}) t;`));
const phones = f => JSON.parse(sql(`SELECT coalesce(json_agg(t.profile_id ORDER BY t.profile_id),'[]') FROM resolve_sms_broadcast_contacts(${q(f)}) t;`));
const denied = (text, pattern) => { const r = spawnSync(join(bin, 'psql'), args, { encoding: 'utf8', input: text }); assert.notEqual(r.status, 0); assert.match(r.stderr, pattern); };

test('canonical funnel AST intersects all broadcast channels without changing legacy audiences', async t => {
  command('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
  command('pg_ctl', ['-D', data, '-l', join(temp, 'server.log'), '-o', `-h '' -k '${socket}' -p 55439`, '-w', 'start']);
  try {
    sql(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth; CREATE SCHEMA private;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT coalesce(nullif(current_setting('request.jwt.claim.role',true),''),'service_role')$$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT null::uuid$$;
    CREATE FUNCTION public.has_permission(uuid,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;
    CREATE FUNCTION public.sms_normalize_phone(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$SELECT nullif($1,'')$$;
    CREATE TABLE profiles(id uuid PRIMARY KEY,user_id uuid,email text,phone text,full_name text,first_name text,last_name text,telegram_username text,telegram_user_id bigint,is_archived boolean DEFAULT false,status text DEFAULT 'active',merged_to_profile_id uuid,country text,city text,source text,marketing_consent boolean,was_club_member boolean);
    CREATE TABLE orders_v2(id uuid PRIMARY KEY,profile_id uuid,user_id uuid,product_id uuid,tariff_id uuid,flow_id uuid,customer_email text,status text,reconcile_source text,is_deleted boolean,is_trial boolean,meta jsonb DEFAULT '{}',purchase_snapshot jsonb DEFAULT '{}',currency text,final_price numeric,deal_date timestamptz);
    CREATE TABLE payments_v2(id uuid,order_id uuid,is_deleted boolean,status text,refunded_amount numeric,transaction_type text,currency text,amount numeric);
    CREATE TABLE subscriptions_v2(id uuid,user_id uuid,profile_id uuid,order_id uuid,product_id uuid,tariff_id uuid,flow_id uuid,status text,is_trial boolean,access_start_at timestamptz,access_end_at timestamptz,meta jsonb DEFAULT '{}');
    CREATE TABLE entitlements(id uuid,user_id uuid,profile_id uuid,order_id uuid,product_id uuid,status text,expires_at timestamptz,meta jsonb DEFAULT '{}');
    CREATE TABLE telegram_club_members(profile_id uuid,club_id uuid,in_chat boolean);
    CREATE TABLE flows(id uuid,start_date timestamptz);
    CREATE TABLE telegram_funnel_profile_tags(profile_id uuid,tag text);
    INSERT INTO profiles(id,user_id,email,phone,full_name,telegram_user_id) VALUES
      ('${id(1)}','${id(11)}','shared@example.test','+375000000001','not selected',101),
      ('${id(2)}','${id(12)}','shared@example.test','+375000000001','selected a',102),
      ('${id(3)}','${id(13)}','third@example.test','+375000000003','selected b',103),
      ('${id(4)}','${id(14)}','buyer@example.test','+375000000004','paid buyer',104),
      ('${id(5)}','${id(15)}','archived@example.test','+375000000005','archived',105),
      ('${id(6)}','${id(16)}','merged@example.test','+375000000006','merged',106);
    UPDATE profiles SET is_archived=true WHERE id='${id(5)}';UPDATE profiles SET merged_to_profile_id='${id(2)}' WHERE id='${id(6)}';
    INSERT INTO telegram_funnel_profile_tags VALUES ('${id(2)}','group-a'),('${id(3)}','group-b'),('${id(4)}','group-a'),('${id(5)}','group-a'),('${id(6)}','group-a');
    INSERT INTO orders_v2(id,profile_id,user_id,product_id,status,currency,final_price) VALUES ('${id(40)}','${id(4)}','${id(14)}','${id(90)}','paid','BYN',250);
    INSERT INTO payments_v2(id,order_id,status,currency,amount) VALUES ('${id(41)}','${id(40)}','succeeded','BYN',250);
    INSERT INTO telegram_club_members VALUES ('${id(2)}','${id(80)}',true);`);
    for (const name of ['telegram_funnel_segment_node_ids','telegram_funnel_validate_segment','telegram_funnel_segment_evaluate']) sql(definition(funnel, `public.${name}`));
    sql(definition(bulk, 'private.telegram_funnel_bulk_facts')); sql(definition(bulk, 'private.telegram_funnel_matching_profiles'));
    sql(definition(original, 'public.resolve_broadcast_audience_user_ids')); sql(definition(original, 'public.resolve_broadcast_audience_contacts')); sql(definition(sms, 'public.resolve_sms_broadcast_contacts'));
    // Existing UUID/user, product, club and channel restrictions are checked against
    // their complete pre-migration results, not recreated in a mock evaluator.
    const legacy = [filters(),filters({include:[id(12)]}),filters({exclude:[id(13)]}),filters({club_ids:[id(80)],club_membership:'current'}),filters({include:[{product_id:id(90),mode:'purchased',tariff_ids:[]}]}),filters({channels:['email'],include_archived:true})];
    const before = legacy.map(f=>({users:users(f),contacts:contacts(f),phones:phones(f)}));
    sql(migration); sql(migration);
    await t.test('legacy no-segment behavior and migration rerun are identical',()=>assert.deepEqual(legacy.map(f=>({users:users(f),contacts:contacts(f),phones:phones(f)})),before));
    await t.test('two groups OR plus not purchased uses canonical matcher and all channels',()=>{
      const canonical = JSON.parse(sql(`SELECT json_agg(profile_id ORDER BY profile_id) FROM private.telegram_funnel_matching_profiles(${q(segment)}) AS m(profile_id)`));
      assert.deepEqual(canonical,[id(2),id(3)]);
      assert.deepEqual(users(filters({funnel_segment:segment})),[id(12),id(13)]);
      assert.deepEqual(contacts(filters({funnel_segment:segment})),canonical);
      assert.deepEqual(phones(filters({funnel_segment:segment})),canonical);
    });
    await t.test('segment applies before shared-email/shared-phone dedup',()=>{
      assert.equal(before[0].contacts.includes(id(2)),false); assert.equal(before[0].phones.includes(id(2)),false);
      assert.equal(contacts(filters({funnel_segment:segment})).includes(id(2)),true);assert.equal(phones(filters({funnel_segment:segment})).includes(id(2)),true);
    });
    await t.test('legacy exclusions and clubs remain intersections, not unions',()=>{
      assert.deepEqual(users(filters({funnel_segment:segment,exclude:[id(12)]})),[id(13)]);
      assert.deepEqual(contacts(filters({funnel_segment:segment,club_ids:[id(80)],club_membership:'current'})),[id(2)]);
      assert.deepEqual(phones(filters({funnel_segment:segment,exclude:[id(12)]})),[id(3)]);
    });
    await t.test('empty matching segment remains empty for every channel',()=>{
      const empty={version:1,root:tag('no-such-group',9)};
      for(const resolve of [users,contacts,phones]) assert.deepEqual(resolve(filters({funnel_segment:empty})),[]);
    });
    await t.test('present null and malformed AST never degrade into full audience',()=>{
      for(const fn of ['resolve_broadcast_audience_user_ids','resolve_broadcast_audience_contacts','resolve_sms_broadcast_contacts'])
        for(const invalid of [null,{},[],{version:1,root:{id:'empty',op:'and',args:[]}}])
          denied(`SELECT * FROM public.${fn}(${q(filters({funnel_segment:invalid}))});`,/funnel_segment_/);
    });
    await t.test('segment does not bypass permission checks or expose private matcher',()=>{
      denied(`SET request.jwt.claim.role='authenticated';SELECT * FROM resolve_broadcast_audience_user_ids(${q(filters({funnel_segment:segment}))});`,/forbidden/);
      denied(`SET request.jwt.claim.role='authenticated';SELECT * FROM resolve_broadcast_audience_contacts(${q(filters({funnel_segment:segment}))});`,/forbidden/);
      sql('REVOKE ALL ON SCHEMA private FROM PUBLIC; REVOKE ALL ON FUNCTION private.telegram_funnel_matching_profiles(jsonb) FROM PUBLIC,anon,authenticated,service_role;');
      denied(`SET ROLE authenticated;SELECT * FROM private.telegram_funnel_matching_profiles(${q(segment)});`,/permission denied/);
    });
  } finally { command('pg_ctl',['-D',data,'-m','fast','-w','stop']); }
});
