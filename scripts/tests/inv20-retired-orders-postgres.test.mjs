import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

assert.equal(process.env.INV20_NATIVE_TEST, '1');
assert.equal(process.env.PGDATABASE, 'inv20_retired_orders_test');
assert.ok(['127.0.0.1', 'localhost'].includes(process.env.PGHOST) ||
  process.env.PGHOST?.startsWith('/tmp/inv20-native-'));
const sql = text => execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1'], {
  input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
});
const migration = readFileSync(new URL('../../supabase/migrations/20261204110832_inv20_exclude_retired_orders.sql', import.meta.url), 'utf8');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('real PostgreSQL INV-20 excludes every retirement marker without hiding live missing money', () => {
  // Everything, including fixture schema and roles, is rolled back. This file
  // can only address the explicitly named isolated local/CI database above.
  const result = sql(`BEGIN;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
    END $$;
    CREATE TABLE orders_v2(id uuid PRIMARY KEY, order_number text, created_at timestamptz DEFAULT now(),
      user_id uuid DEFAULT '${id(900)}', provider text DEFAULT 'bepaid', reconcile_source text,
      bepaid_subscription_id text, meta jsonb DEFAULT '{}', final_price numeric DEFAULT 250,
      paid_amount numeric DEFAULT 250, status text DEFAULT 'paid', is_deleted boolean DEFAULT false,
      deleted_at timestamptz, deletion_context jsonb);
    CREATE TABLE payments_v2(id uuid, order_id uuid, user_id uuid, status text, is_deleted boolean);
    CREATE TABLE order_groups(id uuid, primary_order_id uuid, user_id uuid, status text);
    CREATE TABLE order_group_items(order_group_id uuid, order_id uuid, role text);
    ${migration}
    INSERT INTO orders_v2(id,order_number) SELECT
      ('00000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,'SYNTHETIC-'||n
      FROM generate_series(1,14)n;
    -- Retire each marker independently, including inconsistent legacy flags.
    UPDATE orders_v2 SET is_deleted=true WHERE id='${id(1)}';
    UPDATE orders_v2 SET deleted_at=now() WHERE id='${id(2)}';
    UPDATE orders_v2 SET deletion_context='{"preserved_payment_id":"synthetic-existing-payment"}' WHERE id='${id(3)}';
    UPDATE orders_v2 SET is_deleted=NULL, deleted_at=now() WHERE id='${id(4)}';
    UPDATE orders_v2 SET is_deleted=true,deleted_at=now(),deletion_context='{"preserved_payment_id":"synthetic-existing-payment"}' WHERE id='${id(5)}';
    UPDATE orders_v2 SET deletion_context='{"preserved_payment_id":null}' WHERE id='${id(6)}';
    UPDATE orders_v2 SET deletion_context='{"preserved_payment_id":""}' WHERE id='${id(7)}';
    -- Healthy legacy NULL flag and unrelated context remain eligible.
    UPDATE orders_v2 SET is_deleted=NULL,deletion_context='{"other_marker":true}' WHERE id='${id(8)}';
    -- A deleted payment still does not settle a live order; an active one does.
    INSERT INTO payments_v2 VALUES ('${id(108)}','${id(8)}','${id(900)}','succeeded',true),
      ('${id(109)}','${id(9)}','${id(900)}','succeeded',false);
    -- Existing classification of four synthetic rows is unchanged.
    UPDATE orders_v2 SET provider='manual' WHERE id='${id(11)}';
    UPDATE orders_v2 SET final_price=0 WHERE id='${id(12)}';
    UPDATE orders_v2 SET reconcile_source='getcourse_historical' WHERE id='${id(13)}';
    UPDATE orders_v2 SET order_number='MIG-SYNTHETIC' WHERE id='${id(14)}';
    SELECT public.inv20_paid_orders_actionable(now()-interval '30 days',100)::text;
    SELECT jsonb_build_object('anon',has_function_privilege('anon','public.inv20_paid_orders_actionable(timestamptz,integer)','execute'),
      'authenticated',has_function_privilege('authenticated','public.inv20_paid_orders_actionable(timestamptz,integer)','execute'),
      'service',has_function_privilege('service_role','public.inv20_paid_orders_actionable(timestamptz,integer)','execute'))::text;
    ROLLBACK;`);
  const values = result.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.equal(values.length, 2);
  const [counts, acl] = values;
  assert.equal(counts.actionable_count, 2);
  assert.equal(counts.synthetic_count, 4);
  assert.equal(counts.orphan_count, 0);
  assert.equal(counts.suppressed_count, 0);
  assert.equal(counts.total, 6);
  assert.deepEqual(counts.samples.map(row => row.id).sort(), [id(8),id(10)].sort());
  assert.deepEqual(acl, { anon:false, authenticated:false, service:true });
});
