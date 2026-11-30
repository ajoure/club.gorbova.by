import { PGlite } from 'npm:@electric-sql/pglite@0.5.8';
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { RULE_FAMILIES, FAMILY_TARGETS, CLUB_PRODUCT, IDEOLOGY_TARIFF, IDEOLOGY_PRODUCT } from './equivalent-club-rule.ts';
const migration = await Deno.readTextFile(new URL('../../migrations/20261130105559_equivalent_club_rule_source_window.sql', import.meta.url));
const user = '00000000-0000-4000-8000-000000000001';
const source = '00000000-0000-4000-8000-000000000002';
Deno.test('SQL runtime: exact Ideology source, caller, active configuration, expiry, bonus and independent source', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
      CREATE TABLE fixture_actor(role text); INSERT INTO fixture_actor VALUES('service_role');
      CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT role FROM fixture_actor$$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT NULL::uuid$$;
      CREATE FUNCTION has_role_v2(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
      CREATE FUNCTION has_permission(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
      CREATE FUNCTION has_admin_section_access(uuid,text,text) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
      CREATE TABLE products_v2(id uuid,code text);
      CREATE TABLE access_rules(id uuid,product_id uuid,tariff_id uuid,is_active boolean,grant_target_type text,duration_days integer,conditions jsonb);
      CREATE TABLE subscriptions_v2(id uuid,user_id uuid,product_id uuid,tariff_id uuid,status text,is_trial boolean,access_start_at timestamptz,access_end_at timestamptz);
      CREATE TABLE entitlement_sources(id uuid,user_id uuid,product_id uuid,tariff_id uuid,status text,source_type text,meta jsonb,starts_at timestamptz,expires_at timestamptz);
      CREATE TABLE entitlements(id uuid,user_id uuid,product_id uuid,status text,expires_at timestamptz,meta jsonb,order_id uuid);
      CREATE TABLE orders_v2(id uuid,user_id uuid,product_id uuid,status text,is_deleted boolean,final_price numeric,paid_amount numeric,meta jsonb);
      CREATE TABLE payments_v2(id uuid,order_id uuid,status text,amount numeric,refunded_amount numeric);
      CREATE TABLE order_group_items(id uuid,order_id uuid);
      CREATE TABLE payment_refund_requests(order_group_item_id uuid,state text,access_action text);
      CREATE TABLE composable_refund_intents(order_group_item_id uuid,status text,access_action text);`);
    await db.exec(migration);
    const targets = FAMILY_TARGETS[0]; const rule = RULE_FAMILIES[0][1];
    const conditions = { condition_type: 'prior_purchase', match_mode: 'per_product', rule_purpose: 'bonus',
      target_product_ids: targets, required_product_ids: [...targets].reverse() };
    await db.query('INSERT INTO access_rules VALUES($1,$2,$3,true,\'product_access\',NULL,$4)',[rule,CLUB_PRODUCT,IDEOLOGY_TARIFF,conditions]);
    await db.query(`INSERT INTO subscriptions_v2 VALUES($1,$2,$3,$4,'active',false,now()-interval '1 day',now()+interval '1 day')`,[source,user,CLUB_PRODUCT,IDEOLOGY_TARIFF]);
    const meta = { source_rule_id: rule, business_subscription_id: source, business_tariff_id: IDEOLOGY_TARIFF };
    async function check(m = meta) { return (await db.query<{allowed:boolean}>('select historical_business_source_is_current($1,$2,$3,NULL) allowed',[user,targets[8],m])).rows[0].allowed; }
    assertEquals(await check(), true);
    // Current BUSINESS source may end before a still-valid older IDEOLOGY
    // source. Historical lineage is useful only while that exact row is live.
    const transitioned = { source_rule_id: RULE_FAMILIES[0][0], business_subscription_id: user,
      business_tariff_id: '7c748940-dcad-4c7c-a92e-76a2344622d3', equivalent_rule_lineage_history: [meta] };
    assertEquals(await check(transitioned as any), true);
    await db.exec("UPDATE subscriptions_v2 SET status='superseded'");
    assertEquals(await check(transitioned as any), false);
    await db.exec("UPDATE subscriptions_v2 SET status='active'");
    assertEquals(await check({...transitioned, equivalent_rule_lineage_history: [{...meta, business_subscription_id: user}]} as any),false);

    await db.exec("UPDATE fixture_actor SET role='anon'"); assertEquals(await check(),false);
    await db.exec("UPDATE fixture_actor SET role='service_role'");
    await db.exec("UPDATE subscriptions_v2 SET status='superseded'"); assertEquals(await check(),false);
    await db.exec("UPDATE subscriptions_v2 SET status='canceled'"); assertEquals(await check(),true);
    await db.exec('UPDATE subscriptions_v2 SET is_trial=true'); assertEquals(await check(),false);
    await db.exec("UPDATE subscriptions_v2 SET is_trial=false,access_end_at=now()-interval '1 second'"); assertEquals(await check(),false);
    await db.exec("UPDATE subscriptions_v2 SET access_end_at=now()+interval '1 day',access_start_at=now()+interval '1 hour'"); assertEquals(await check(),false);
    await db.exec("UPDATE subscriptions_v2 SET access_start_at=now()-interval '1 day'");
    await db.exec('UPDATE access_rules SET is_active=false'); assertEquals(await check(),false);
    await db.exec('UPDATE access_rules SET is_active=true');
    await db.query('UPDATE access_rules SET conditions=$1',[{...conditions,extra:'unknown'}]); assertEquals(await check(),false);
    await db.query('UPDATE access_rules SET conditions=$1',[conditions]);
    assertEquals(await check({...meta,business_subscription_id: user}),false);
    await db.exec('DELETE FROM subscriptions_v2');
    await db.query(`INSERT INTO entitlement_sources VALUES($1,$2,$3,$4,'active','bonus',$5,now()-interval '1 day',now()+interval '1 day')`,[source,user,CLUB_PRODUCT,IDEOLOGY_TARIFF,{origin:'upsert_club_bonus_entitlement_source'}]);
    const bonusMeta = {...meta,business_subscription_id:'',source_entitlement_source_id:source};
    assertEquals(await check(bonusMeta),true);
    await db.exec("UPDATE entitlement_sources SET meta='{}'"); assertEquals(await check(bonusMeta),false);
    // Existing independently paid/manual access remains valid without a club.
    await db.query('UPDATE entitlement_sources SET product_id=$1,source_type=\'manual_grant\'',[targets[8]]);
    assertEquals(await check(),true);
    await db.exec('DELETE FROM entitlement_sources');
    // Dedicated Ideology product uses its own existing nine-target rule.
    await db.query('UPDATE access_rules SET id=$1,product_id=$2,tariff_id=NULL',[RULE_FAMILIES[0][2],IDEOLOGY_PRODUCT]);
    await db.query(`INSERT INTO subscriptions_v2 VALUES($1,$2,$3,NULL,'active',false,now()-interval '1 day',now()+interval '1 day')`,[source,user,IDEOLOGY_PRODUCT]);
    assertEquals(await check({...meta,source_rule_id:RULE_FAMILIES[0][2]}),true);
  } finally { await db.close(); }
});
