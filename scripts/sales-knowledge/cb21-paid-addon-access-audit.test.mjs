import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';

const auditSql = await readFile(new URL('./cb21-paid-addon-access-audit.sql', import.meta.url), 'utf8');
const businessParents = [
  '5f79fccc-015f-5846-b423-aea2a2ba1ed1',
  '1ec06293-920c-550d-bd14-4e8cbcdb5754',
  '8028fdcf-fdf0-50fb-ad78-27dc3ca35e1a',
  '91b14409-0e35-5034-aac7-ad820dbe871d',
];
const alumniSources = [
  '379f9ce6-5bbe-4d62-8881-b1f889547970',
  '010982b2-c153-40c2-9b43-65d13894c508',
  '7a3eb87b-79a8-4de7-b264-8b2c42b267d3',
  '1134dda8-0089-4b4c-bbbc-2ef253a6aa26',
];

async function fixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE tariff_offers(id uuid PRIMARY KEY, is_active boolean NOT NULL, amount numeric NOT NULL, tariff_id uuid);
    CREATE TABLE products_v2(id uuid PRIMARY KEY, name text NOT NULL DEFAULT '', is_active boolean NOT NULL);
    CREATE TABLE tariffs(id uuid PRIMARY KEY, is_active boolean NOT NULL, product_id uuid);
    CREATE TABLE training_modules(id uuid PRIMARY KEY, product_id uuid, parent_module_id uuid, is_active boolean NOT NULL);
    CREATE TABLE module_access(module_id uuid, tariff_id uuid);
    CREATE TABLE access_rules(id uuid PRIMARY KEY, product_id uuid, tariff_id uuid, grant_target_type text, target_ref text, conditions jsonb, is_active boolean NOT NULL);
    CREATE TABLE offer_addons(
      id uuid PRIMARY KEY, parent_offer_id uuid NOT NULL, addon_product_id uuid NOT NULL,
      addon_tariff_id uuid NOT NULL, addon_offer_id uuid NOT NULL, pricing_mode text NOT NULL,
      discount_percent numeric, is_required boolean NOT NULL, is_default_selected boolean NOT NULL,
      access_delivery_mode text NOT NULL, access_opens_at timestamptz, is_active boolean NOT NULL
    );
    CREATE TABLE orders_v2(user_id uuid, product_id uuid, status text, is_deleted boolean);
    CREATE TABLE entitlements(user_id uuid, product_id uuid, status text, expires_at timestamptz);
    CREATE TABLE scheduled_product_access(product_id uuid, status text, opens_at timestamptz);
    -- Test-local clock: the production audit SQL and its release date stay intact.
    CREATE SCHEMA audit_test_clock;
    CREATE FUNCTION audit_test_clock.now() RETURNS timestamptz
      LANGUAGE sql STABLE AS $$SELECT current_setting('audit_test.now')::timestamptz$$;
    SET search_path = audit_test_clock, public, pg_catalog;
  `);
  await db.query("SELECT set_config('audit_test.now', $1, false)", ['2026-12-01T00:00:00Z']);
  const alumniParents = (await Promise.all(alumniSources.map(async source => (
    await db.query("SELECT md5('cb21-full-sync-v2:' || $1)::uuid AS id", [source])
  )))).map(result => result.rows[0].id);
  const parents = [...businessParents, ...alumniParents];
  const courseProduct = randomUUID();
  const courseTariffs = [];
  await db.query('INSERT INTO products_v2 VALUES($1,$2,true)', [courseProduct, 'ЦБ21']);
  for (const parent of parents) {
    const courseTariff = randomUUID();
    courseTariffs.push(courseTariff);
    await db.query('INSERT INTO tariffs VALUES($1,true,$2)', [courseTariff, courseProduct]);
    await db.query('INSERT INTO tariff_offers VALUES($1,true,1,$2)', [parent, courseTariff]);
  }
  const paidUser = randomUUID();
  const products = [];
  for (let index = 0; index < 9; index += 1) {
    const product = randomUUID();
    const tariff = randomUUID();
    const offer = randomUUID();
    products.push(product);
    await db.query('INSERT INTO products_v2 VALUES($1,$2,true)', [product, `Модуль ${index + 1}`]);
    await db.query('INSERT INTO tariffs VALUES($1,true,$2)', [tariff, product]);
    await db.query('INSERT INTO tariff_offers VALUES($1,true,400,$2)', [offer, tariff]);
    for (const parent of parents) {
      await db.query(
        `INSERT INTO offer_addons VALUES($1,$2,$3,$4,$5,'percent_discount',50,false,false,'fixed_date','2026-12-09T21:00:00Z',true)`,
        [randomUUID(), parent, product, tariff, offer],
      );
    }
  }
  const paidModules = [];
  for (const product of products) {
    const paidModule = randomUUID();
    paidModules.push(paidModule);
    await db.query('INSERT INTO training_modules VALUES($1,$2,NULL,true)', [paidModule, product]);
    await db.query(
      "INSERT INTO access_rules VALUES($1,$2,NULL,'training_content',$3,$4,true)",
      [randomUUID(), product, paidModule, JSON.stringify({access_mode: 'full'})],
    );
  }
  await db.query("INSERT INTO orders_v2 VALUES($1,$2,'paid',false)", [paidUser, products[0]]);
  await db.query("INSERT INTO scheduled_product_access VALUES($1,'scheduled','2026-12-09T21:00:00Z')", [products[1]]);
  return {db, parents, products, paidModules, courseProduct, courseTariffs, paidUser};
}

async function runAudit(db) {
  return (await db.query(auditSql)).rows[0].cb21_paid_addon_audit;
}

test('paid add-on audit checks the release boundary with a fixture clock', async () => {
  const {db, paidUser, products} = await fixture();
  try {
    await db.query("INSERT INTO entitlements VALUES($1,$2,'active',NULL)", [paidUser, products[0]]);
    for (const [at, expected] of [
      ['2026-12-09T20:59:59.999Z', 1],
      ['2026-12-09T21:00:00.000Z', 0],
      ['2026-12-09T21:00:00.001Z', 0],
    ]) {
      await db.query("SELECT set_config('audit_test.now', $1, false)", [at]);
      const audit = await runAudit(db);
      assert.equal(audit.fulfilment.active_addon_entitlements, 1);
      assert.equal(audit.fulfilment.active_entitlements_before_release, expected);
    }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM entitlements')).rows[0].n, 1);
  } finally {
    await db.close();
  }
});

test('read-only paid add-on audit accepts only the configured paid catalogue', async () => {
  const {db, parents, products, paidModules, courseProduct, courseTariffs, paidUser} = await fixture();
  try {
    const before = await Promise.all([
      db.query('SELECT count(*)::int AS count FROM offer_addons'),
      db.query('SELECT count(*)::int AS count FROM entitlements'),
      db.query('SELECT count(*)::int AS count FROM scheduled_product_access'),
    ]);
    const audit = await runAudit(db);
    assert.equal(audit.catalogue.expected_active_addon_rows, 72);
    assert.equal(audit.catalogue.active_addon_rows, 72);
    assert.equal(audit.catalogue.parent_offers_with_exactly_nine_addons, 8);
    assert.equal(audit.catalogue.parent_details.length, 8);
    assert.ok(audit.catalogue.parent_details.every(parent => parent.parent_offer_active && parent.active_addon_rows === 9));
    assert.equal(audit.catalogue.paid_product_details.length, 9);
    assert.ok(audit.catalogue.paid_product_details.every(product => product.deliverable && product.active_addon_rows === 8));
    assert.equal(audit.catalogue.cardinality_mismatches, 0);
    assert.equal(audit.catalogue.invalid_active_addon_rules, 0);
    assert.equal(audit.catalogue.paid_products_without_active_root_training_module, 0);
    assert.equal(audit.catalogue.paid_products_without_full_product_delivery_rule, 0);
    assert.equal(audit.catalogue.undeliverable_paid_products, 0);
    assert.equal(audit.catalogue.base_tariff_module_access_leaks, 0);
    assert.equal(audit.catalogue.base_tariff_cross_product_rule_leaks, 0);
    assert.equal(audit.fulfilment.active_addon_entitlements, 0);
    assert.equal(audit.fulfilment.active_entitlements_before_release, 0);
    assert.equal(audit.fulfilment.active_without_matching_paid_order_review, 0);
    assert.equal(audit.fulfilment.scheduled_with_wrong_opening, 0);
    const after = await Promise.all([
      db.query('SELECT count(*)::int AS count FROM offer_addons'),
      db.query('SELECT count(*)::int AS count FROM entitlements'),
      db.query('SELECT count(*)::int AS count FROM scheduled_product_access'),
    ]);
    assert.deepEqual(after.map(result => result.rows[0].count), before.map(result => result.rows[0].count));

    await db.query("INSERT INTO entitlements VALUES($1,$2,'active',NULL)", [paidUser, products[0]]);
    await db.query("INSERT INTO entitlements VALUES($1,$2,'active',NULL)", [randomUUID(), products[2]]);
    await db.query('INSERT INTO module_access VALUES($1,$2)', [paidModules[0], courseTariffs[0]]);
    await db.query("INSERT INTO access_rules VALUES($1,$2,$3,'training_content',$4,$5,true)", [randomUUID(), courseProduct, courseTariffs[0], paidModules[0], JSON.stringify({allowed_module_ids: [paidModules[0]]})]);
    await db.query('UPDATE offer_addons SET is_default_selected=true WHERE parent_offer_id=$1 AND addon_product_id=$2', [parents[0], products[0]]);
    await db.query('DELETE FROM offer_addons WHERE parent_offer_id=$1 AND addon_product_id=$2', [parents[1], products[1]]);
    const mismatched = await runAudit(db);
    assert.equal(mismatched.fulfilment.active_entitlements_before_release, 2);
    assert.equal(mismatched.fulfilment.active_without_matching_paid_order_review, 1);
    assert.equal(mismatched.catalogue.active_addon_rows, 71);
    assert.equal(mismatched.catalogue.cardinality_mismatches, 1);
    assert.equal(mismatched.catalogue.invalid_active_addon_rules, 1);
    assert.equal(mismatched.catalogue.base_tariff_module_access_leaks, 1);
    assert.equal(mismatched.catalogue.base_tariff_cross_product_rule_leaks, 1);
  } finally {
    await db.close();
  }
});

test('read-only paid add-on audit flags a paid product that cannot grant its training', async () => {
  const {db, products} = await fixture();
  try {
    await db.query(
      "DELETE FROM access_rules WHERE product_id=$1 AND tariff_id IS NULL AND grant_target_type='training_content'",
      [products[3]],
    );
    const missingRule = await runAudit(db);
    assert.equal(missingRule.catalogue.paid_products_without_active_root_training_module, 0);
    assert.equal(missingRule.catalogue.paid_products_without_full_product_delivery_rule, 1);
    assert.equal(missingRule.catalogue.undeliverable_paid_products, 1);
    assert.equal(missingRule.catalogue.paid_product_details.find(product => product.product_id === products[3]).deliverable, false);

    await db.query('DELETE FROM training_modules WHERE product_id=$1', [products[4]]);
    const missingTraining = await runAudit(db);
    assert.equal(missingTraining.catalogue.paid_products_without_active_root_training_module, 1);
    assert.equal(missingTraining.catalogue.paid_products_without_full_product_delivery_rule, 2);
    assert.equal(missingTraining.catalogue.undeliverable_paid_products, 2);
    assert.equal(missingTraining.catalogue.paid_product_details.find(product => product.product_id === products[4]).active_root_training_modules, 0);
  } finally {
    await db.close();
  }
});

test('read-only paid add-on audit accepts a full product-access delivery rule', async () => {
  const {db, products} = await fixture();
  try {
    await db.query(
      "DELETE FROM access_rules WHERE product_id=$1 AND tariff_id IS NULL AND grant_target_type='training_content'",
      [products[0]],
    );
    await db.query(
      "INSERT INTO access_rules VALUES($1,$2,NULL,'product_access',$3,$4,true)",
      [randomUUID(), products[0], products[0], JSON.stringify({access_mode: 'full'})],
    );

    const audit = await runAudit(db);
    assert.equal(audit.catalogue.paid_products_without_active_root_training_module, 0);
    assert.equal(audit.catalogue.paid_products_without_full_product_delivery_rule, 0);
    assert.equal(audit.catalogue.undeliverable_paid_products, 0);
  } finally {
    await db.close();
  }
});
