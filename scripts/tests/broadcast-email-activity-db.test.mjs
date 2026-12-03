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
const nativeCI = process.env.BROADCAST_EMAIL_SEGMENT_NATIVE_TEST === '1';
if (nativeCI) { assert.ok(['127.0.0.1','localhost'].includes(process.env.PGHOST)); assert.equal(process.env.PGDATABASE,'sms_broadcast_native_test'); }
assert.ok(bin && existsSync(join(bin, nativeCI ? 'psql' : 'initdb')), 'Install PostgreSQL server tools or set BROADCAST_SEGMENTS_PG_BIN');
const temp = mkdtempSync(join(tmpdir(), 'email-act-pg-'));
const data = join(temp, 'data'), socket = join(temp, 'socket'); mkdirSync(socket);
function command(name, args, input) {
  const r = spawnSync(join(bin, name), args, { encoding: 'utf8', input });
  assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
}
const args = ['-h', nativeCI ? process.env.PGHOST : socket, '-p', nativeCI ? process.env.PGPORT : '55441', '-d', nativeCI ? 'broadcast_email_segment_native_test' : 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'];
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
const activityMigration = source('supabase/migrations/20261202193321_broadcast_email_activity_audience.sql');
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

test('email activity intersects canonical audiences and preserves identity, permissions and deduplication', async t => {
  if (nativeCI) command('psql',['-d','postgres','-X','-v','ON_ERROR_STOP=1'], 'CREATE DATABASE broadcast_email_segment_native_test;');
  else {
    command('initdb', ['-D', data, '-A', 'trust', '--no-locale', '--encoding=UTF8']);
    command('pg_ctl', ['-D', data, '-l', join(temp, 'server.log'), '-o', `-h '' -k '${socket}' -p 55441`, '-w', 'start']);
  }
  try {
    sql(`DO $$DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I',r); END IF; END LOOP; END$$; CREATE SCHEMA auth; CREATE SCHEMA private;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT coalesce(nullif(current_setting('request.jwt.claim.role',true),''),'service_role')$$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT null::uuid$$;
    CREATE FUNCTION public.has_permission(uuid,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;
    CREATE FUNCTION public.has_admin_section_access(uuid,text,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;
    CREATE FUNCTION public.has_role_v2(uuid,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT false$$;
    CREATE FUNCTION public.sms_normalize_phone(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$SELECT nullif($1,'')$$;
    CREATE TABLE profiles(id uuid PRIMARY KEY,user_id uuid,email text,phone text,full_name text,first_name text,last_name text,telegram_username text,telegram_user_id bigint,is_archived boolean DEFAULT false,status text DEFAULT 'active',merged_to_profile_id uuid,country text,city text,source text,marketing_consent boolean,was_club_member boolean);
    CREATE TABLE broadcast_campaigns(id uuid PRIMARY KEY,name text,channels text[],created_at timestamptz DEFAULT now());
    CREATE TABLE email_logs(id uuid PRIMARY KEY,profile_id uuid,user_id uuid,to_email text,direction text,status text,opened_at timestamptz,clicked_at timestamptz,meta jsonb DEFAULT '{}');
    CREATE TABLE broadcast_deliveries(id uuid PRIMARY KEY,campaign_id uuid,profile_id uuid,user_id uuid,channel text,recipient_key text,email_log_id uuid,status text,accepted_at timestamptz,delivered_at timestamptz,first_opened_at timestamptz,first_clicked_at timestamptz,click_count integer DEFAULT 0);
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
    sql(migration); sql(activityMigration); sql(activityMigration);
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

    // Synthetic delivery history. Deliberately conflicting identity/email, ghost contact,
    // failed/pending logs, automatic click counters and malformed campaign metadata.
    sql(`INSERT INTO profiles(id,email,phone,full_name) VALUES ('${id(7)}','ghost@example.test','+375000000007','ghost');
      INSERT INTO profiles(id,user_id,email,phone,full_name) VALUES ('${id(8)}','${id(18)}','queued-open@example.test','+375000000008','queued open'),('${id(9)}','${id(19)}','queued-click@example.test','+375000000009','queued click');
      INSERT INTO broadcast_campaigns(id,name,channels) VALUES ('${id(91)}','Newsletter A',ARRAY['email']),('${id(92)}','Newsletter B',ARRAY['email']),('${id(93)}','Telegram only',ARRAY['telegram']),('${id(94)}','Unsent draft',ARRAY['email']);
      INSERT INTO email_logs(id,profile_id,user_id,to_email,direction,status,opened_at,clicked_at,meta) VALUES
      ('${id(101)}','${id(2)}','${id(11)}','third@example.test','outgoing','sent',now(),now(),'${JSON.stringify({analytics_campaign_id:id(91)})}'),
      ('${id(102)}','${id(3)}','${id(13)}','third@example.test','outgoing','failed',now(),now(),'{}'),
      ('${id(103)}',NULL,'${id(13)}','buyer@example.test','outgoing','sent',now(),NULL,'{"analytics_campaign_id":"not-a-uuid"}'),
      ('${id(104)}',NULL,NULL,' GHOST@EXAMPLE.TEST ','outgoing','sent',now(),NULL,'{}'),
      ('${id(105)}','${id(4)}','${id(14)}','buyer@example.test','outgoing','sent',NULL,NULL,'{}'),
      ('${id(106)}','${id(5)}','${id(15)}','archived@example.test','outgoing','pending',now(),now(),'{}'),
      ('${id(107)}','${id(1)}','${id(11)}','shared@example.test','incoming','sent',now(),now(),'{}');
      INSERT INTO broadcast_deliveries(id,campaign_id,profile_id,user_id,channel,recipient_key,status,accepted_at,first_opened_at,first_clicked_at,click_count) VALUES
      ('${id(111)}','${id(92)}','${id(4)}','${id(14)}','email','buyer@example.test','accepted',now(),now(),NULL,3),
      ('${id(112)}','${id(92)}','${id(3)}','${id(13)}','email','third@example.test','accepted',now(),NULL,now(),1),
      ('${id(113)}','${id(93)}','${id(1)}','${id(11)}','telegram','101','accepted',now(),now(),now(),1),
      ('${id(114)}','${id(92)}','${id(1)}','${id(11)}','email','shared@example.test','failed',NULL,NULL,NULL,0),
      ('${id(116)}','${id(94)}','${id(8)}','${id(18)}','email','queued-open@example.test','queued',NULL,now(),NULL,0),
      ('${id(117)}','${id(94)}','${id(9)}','${id(19)}','email','queued-click@example.test','queued',NULL,NULL,now(),1);`);
    const matching = a => JSON.parse(sql(`SELECT coalesce(json_agg(p ORDER BY p),'[]') FROM private.broadcast_email_activity_matching_profiles(${q(a)}) p`));
    const activity = (event,campaign) => filters({email_activity:{event,...(campaign?{campaign_id:campaign}:{})}});
    await t.test('ANY sent includes successful logs, accepted deliveries and ghost contacts',()=>{
      assert.deepEqual(matching({event:'sent'}),[id(2),id(3),id(4),id(7)]);
      assert.deepEqual(contacts(activity('sent')),[id(2),id(3),id(4),id(7)]);
      assert.deepEqual(phones(activity('sent')),[id(2),id(3),id(4),id(7)]);
      assert.deepEqual(users(activity('sent')),[id(12),id(13),id(14),null]); // Existing resolver returns a NULL-user ghost row; Edge filters it.
    });
    await t.test('profile identity wins over conflicting user and recipient email',()=>{
      assert.deepEqual(matching({event:'clicked',campaign_id:id(91)}),[id(2)]);
      assert.deepEqual(contacts(activity('clicked',id(91))),[id(2)]);
    });
    await t.test('user identity fallback wins over conflicting email; legacy malformed campaign is safe',()=>{
      assert.deepEqual(matching({event:'opened'}),[id(2),id(3),id(4),id(5),id(7),id(8)]);
      assert.deepEqual(matching({event:'opened',campaign_id:id(91)}),[id(2)]);
    });
    await t.test('email fallback only without both known IDs and normalizes whitespace/case',()=>{
      assert.ok(matching({event:'sent'}).includes(id(7)));
      assert.equal(matching({event:'sent'}).includes(id(1)),false);
    });
    await t.test('confirmed click timestamp counts; machine-only click counter does not',()=>{
      assert.deepEqual(matching({event:'clicked'}),[id(2),id(3),id(5),id(9)]);
      assert.deepEqual(matching({event:'clicked',campaign_id:id(92)}),[id(3)]);
    });
    await t.test('chosen campaign isolates email sends, not Telegram events or other campaigns',()=>{
      assert.deepEqual(matching({event:'sent',campaign_id:id(91)}),[id(2)]);
      assert.deepEqual(matching({event:'sent',campaign_id:id(92)}),[id(3),id(4)]);
      assert.deepEqual(matching({event:'sent',campaign_id:id(94)}),[]);
      denied(`SELECT * FROM private.broadcast_email_activity_matching_profiles(${q({event:'sent',campaign_id:id(93)})})`,/email_activity_campaign_unavailable/);
    });
    await t.test('positive open/click evidence survives lagging queued status without implying sent',()=>{
      assert.deepEqual(matching({event:'sent',campaign_id:id(94)}),[]);
      assert.deepEqual(matching({event:'opened',campaign_id:id(94)}),[id(8)]);
      assert.deepEqual(matching({event:'clicked',campaign_id:id(94)}),[id(9)]);
    });
    await t.test('existing delivery link scopes logs whose metadata has no campaign',()=>{
      sql(`INSERT INTO broadcast_deliveries(id,campaign_id,channel,email_log_id,status) VALUES ('${id(115)}','${id(91)}','email','${id(104)}','accepted');`);
      assert.deepEqual(matching({event:'opened',campaign_id:id(91)}),[id(2),id(7)]);
    });
    await t.test('activity intersection occurs before shared email and phone dedup',()=>{
      assert.deepEqual(contacts(activity('clicked',id(91))),[id(2)]);
      assert.deepEqual(phones(activity('clicked',id(91))),[id(2)]);
    });
    await t.test('activity intersects funnel segment and legacy exclusion conditions',()=>{
      assert.deepEqual(contacts({...activity('sent'),funnel_segment:segment}),[id(2),id(3)]);
      assert.deepEqual(users({...activity('sent'),exclude:[id(12)]}),[id(13),id(14),null]);
    });
    await t.test('all malformed/null/unknown criteria reject in every resolver',()=>{
      for(const invalid of [null,{},[],{event:'unknown'},{event:'sent',campaign_id:null},{event:'sent',campaign_id:''},{event:'sent',campaign_id:'invalid'},{event:'sent',extra:true}])
        for(const fn of ['resolve_broadcast_audience_user_ids','resolve_broadcast_audience_contacts','resolve_sms_broadcast_contacts'])
          denied(`SELECT * FROM public.${fn}(${q(filters({email_activity:invalid}))})`,/email_activity_invalid/);
    });
    await t.test('options expose campaigns with positive email evidence only and enforce view/admin permissions',()=>{
      assert.deepEqual(JSON.parse(sql(`SELECT json_agg(id ORDER BY id) FROM broadcast_email_activity_campaign_options()`)),[id(91),id(92),id(94)]);
      denied(`SET request.jwt.claim.role='authenticated';SELECT * FROM broadcast_email_activity_campaign_options()`,/forbidden/);
      denied('SET ROLE anon;SELECT * FROM broadcast_email_activity_campaign_options()',/permission denied/);
      sql(`CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT '${id(11)}'::uuid$$; CREATE OR REPLACE FUNCTION public.has_admin_section_access(uuid,text,text) RETURNS boolean LANGUAGE sql STABLE AS $$SELECT $2='communication' AND $3='view'$$;`);
      assert.equal(sql(`SET request.jwt.claim.role='authenticated';SELECT count(*) FROM broadcast_email_activity_campaign_options()`),'3');
    });
    await t.test('options include a lagging delivery linked to a confirmed legacy email log',()=>{
      sql(`INSERT INTO broadcast_campaigns(id,name,channels) VALUES ('${id(95)}','Linked log without meta',ARRAY['email']); INSERT INTO broadcast_deliveries(id,campaign_id,channel,email_log_id,status) VALUES ('${id(118)}','${id(95)}','email','${id(104)}','queued');`);
      assert.deepEqual(matching({event:'sent',campaign_id:id(95)}),[id(7)]);
      assert.ok(JSON.parse(sql(`SELECT json_agg(id) FROM broadcast_email_activity_campaign_options()`)).includes(id(95)));
    });
    // Extend the same matcher in place; legacy and PR799 paths must remain identical.
    const segmentMigration = source('supabase/migrations/20261203080104_broadcast_email_segment_conditions.sql');
    const beforeExtension = [filters(),activity('sent'),activity('opened',id(91)),filters({funnel_segment:segment})].map(f => ({users:users(f),contacts:contacts(f),phones:phones(f)}));
    // The managed provider owns the outer transaction. A rollback must undo every DDL statement.
    sql('BEGIN;\n'+segmentMigration+'\nROLLBACK;');
    assert.equal(sql("SELECT to_regprocedure('private.broadcast_email_activity_negative_exclusions(jsonb)') IS NULL"),'t');
    sql('BEGIN;\n'+segmentMigration+'\nCOMMIT;'); sql('BEGIN;\n'+segmentMigration+'\nCOMMIT;');
    await t.test('canonical email migration is idempotent and preserves all previous audience paths',()=>{
      assert.deepEqual([filters(),activity('sent'),activity('opened',id(91)),filters({funnel_segment:segment})].map(f => ({users:users(f),contacts:contacts(f),phones:phones(f)})),beforeExtension);
    });
    const emailNode = (event,negate=false,campaign=id(92),key='email') => ({id:key,kind:'email_activity',event,negate,...(campaign?{campaign_id:campaign}:{})});
    const withNode = root => filters({funnel_segment:{version:1,root}});
    await t.test('canonical email leaf positive sets agree with existing identity matcher across all channels',()=>{
      for(const event of ['sent','opened','clicked']) for(const campaign of [undefined,id(91),id(92),id(94)]) {
        const node=emailNode(event,false,campaign || null);
        for(const resolve of [users,contacts,phones]) assert.deepEqual(resolve(withNode(node)),resolve({...activity(event,campaign),funnel_segment:{version:1,root:{id:'all',kind:'field',field:'status',operator:'is_set'}}}));
      }
    });
    await t.test('No open/click includes sent contacts without that event, excludes never sent/archive/merged',()=>{
      assert.deepEqual(contacts(withNode(emailNode('opened',true))),[id(3)]);
      assert.deepEqual(contacts(withNode(emailNode('clicked',true))),[id(4)]); // machine-only click counter is not a click
      assert.deepEqual(phones(withNode(emailNode('clicked',true))),[id(4)]);
      assert.deepEqual(users(withNode(emailNode('clicked',true))),[id(14)]);
      assert.deepEqual(contacts(withNode(emailNode('opened',true,id(94)))),[]); // queued evidence is not confirmed sending
      assert.deepEqual(contacts({...withNode(emailNode('sent',true)),include_archived:true}),[id(7),id(8),id(9)]);
    });
    await t.test('canonical AND/OR supports multiple emails plus groups and excludes buyers before dedup',()=>{
      const both={id:'both',op:'and',args:[segment.root,emailNode('sent',false,null),emailNode('opened',true,id(92),'not-open')]};
      assert.deepEqual(contacts(withNode(both)),[id(3)]);
      const either={id:'either',op:'or',args:[emailNode('clicked',false,id(91)),emailNode('clicked',true,id(92),'not-click')]};
      assert.deepEqual(contacts(withNode(either)),[id(2),id(4)]);
      assert.deepEqual(contacts(withNode({id:'without-buyers',op:'and',args:[either,segment.root.args[1]]})),[id(2)]);
    });
    await t.test('canonical email validation and missing evidence fail closed, compatibility helper agrees',()=>{
      const node=emailNode('clicked',true);
      assert.equal(sql(`SELECT telegram_funnel_segment_matches('${id(4)}',${q(node)})`),'t');
      assert.equal(sql(`SELECT telegram_funnel_segment_matches('${id(3)}',${q(node)})`),'f');
      denied(`SELECT telegram_funnel_segment_evaluate(${q(node)},'{}')`,/email_facts_required/);
      for(const invalid of [{...node,negate:null},{...node,event:'read'},{...node,campaign_id:''},{...node,campaign_id:null},{...node,unknown:true}])
        for(const fn of ['resolve_broadcast_audience_user_ids','resolve_broadcast_audience_contacts','resolve_sms_broadcast_contacts']) denied(`SELECT * FROM ${fn}(${q(withNode(invalid))})`,/funnel_segment_/);
      denied(`SELECT * FROM resolve_broadcast_audience_contacts(${q(withNode(emailNode('sent',false,id(93))))})`,/email_activity_campaign_unavailable/);
      denied(`SET request.jwt.claim.role='authenticated';SELECT * FROM resolve_broadcast_audience_contacts(${q(withNode(node))})`,/forbidden/);
    });
    await t.test('negative conditions exclude queued attempts, shared mailbox and merged identity chains',()=>{
      sql(`INSERT INTO profiles(id,email,phone,full_name) VALUES ('${id(10)}','shared@example.test','+375000000010','same mailbox');
        INSERT INTO broadcast_campaigns(id,name,channels) VALUES ('${id(96)}','Merged recipient',ARRAY['email']);
        INSERT INTO broadcast_deliveries(id,campaign_id,profile_id,channel,recipient_key,status,accepted_at,first_opened_at)
        VALUES ('${id(120)}','${id(96)}','${id(6)}','email','merged@example.test','accepted',now(),now());`);
      assert.deepEqual(contacts(withNode(emailNode('opened',false,id(96)))),[]); // positive identity unchanged
      const notSent=contacts(withNode(emailNode('sent',true,id(96))));
      assert.ok(!notSent.includes(id(2)) && !notSent.includes(id(10)) && !notSent.includes(id(6)));
      const notQueued=contacts(withNode(emailNode('sent',true,id(94))));
      assert.ok(!notQueued.includes(id(8)) && !notQueued.includes(id(9)));
      denied(`SET ROLE authenticated;SELECT * FROM private.broadcast_email_activity_negative_exclusions(${q({event:'sent'})})`,/permission denied/);
    });
    await t.test('limits email leaf scans without changing ordinary segment complexity',()=>{
      const root={id:'too-many',op:'and',args:Array.from({length:11},(_,n)=>emailNode('sent',false,id(92),'mail-'+n))};
      denied(`SELECT telegram_funnel_validate_segment(${q({version:1,root})})`,/email_limit/);
    });
    await t.test('ten email leaves share bounded evidence scans at 12000 profiles and 8000 deliveries',()=>{
      sql(`INSERT INTO profiles(id,email,phone,full_name) SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'scale-'||n||'@example.test','+375'||n,'scale fixture' FROM generate_series(1000,12999)n;
        INSERT INTO broadcast_campaigns(id,name,channels) VALUES ('${id(97)}','Scale fixture',ARRAY['email']);
        INSERT INTO broadcast_deliveries(id,campaign_id,profile_id,channel,recipient_key,status,accepted_at)
        SELECT ('00000000-0000-4000-8001-'||lpad(n::text,12,'0'))::uuid,'${id(97)}',('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'email','scale-'||n||'@example.test','accepted',now() FROM generate_series(1000,8999)n;`);
      sql('ANALYZE profiles; ANALYZE broadcast_deliveries; ANALYZE email_logs;');
      const s={version:1,root:{id:'scale',op:'and',args:Array.from({length:10},(_,i)=>emailNode('sent',true,id(97),'scale-'+i))}};
      assert.equal(sql(`SET statement_timeout='8s';SELECT count(*) FROM private.telegram_funnel_matching_profiles(${q(s)})`),'4008');
    });
    await t.test('service-only version marker cannot be invoked by authenticated or anon',()=>{
      assert.equal(sql('SELECT broadcast_email_activity_contract_version()'),'1');
      denied("SET request.jwt.claim.role='authenticated';SELECT broadcast_email_activity_contract_version()",/forbidden/);
      denied('SET ROLE authenticated;SELECT broadcast_email_activity_contract_version()',/permission denied/);
      denied('SET ROLE anon;SELECT broadcast_email_activity_contract_version()',/permission denied/);
      denied(`SET ROLE authenticated;SELECT * FROM private.broadcast_email_activity_matching_profiles(${q({event:'sent'})})`,/permission denied/);
    });
  } finally { if (nativeCI) command('psql',['-d','postgres','-X','-v','ON_ERROR_STOP=1'],'DROP DATABASE broadcast_email_segment_native_test;'); else command('pg_ctl',['-D',data,'-m','fast','-w','stop']); }
});
