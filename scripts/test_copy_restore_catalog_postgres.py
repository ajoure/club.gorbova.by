"""Explicitly gated PostgreSQL 17 localhost-only rollback integration test.

Default offline execution skips. CI must opt in with COPY_RESTORE_LOCAL_PG_TEST=1
and PGPASSWORD. Host/db/user are pinned; no DSN/PGHOST/remote fallback is accepted.
The fixture, optional test role, and every delta live in one rolled-back Tx.
"""
import os
import ipaddress
import unittest
from copy_restore_plan import compile_plan
from copy_restore_catalog import capture_catalog_contract, verify_catalog, CatalogBlocked

PREFIX = '_copy_catalog_ci_'

NATIVE_COMMON = '''
CREATE SCHEMA public;
CREATE SCHEMA private;
CREATE SCHEMA referral_private;
CREATE SCHEMA drizzle;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA private GRANT SELECT ON TABLES TO anon;
CREATE TABLE public._copy_catalog_ci_parent (id integer NOT NULL, label text);
ALTER TABLE ONLY public._copy_catalog_ci_parent ADD CONSTRAINT _copy_catalog_ci_parent_pk PRIMARY KEY (id);
CREATE INDEX _copy_catalog_ci_parent_include ON public._copy_catalog_ci_parent USING btree (id) INCLUDE (label);
'''
NATIVE_CHANGING = '''CREATE FUNCTION public._copy_catalog_ci_changing() RETURNS integer LANGUAGE sql AS $$select 1$$;'''
SOURCE_CHANGING = NATIVE_CHANGING.replace('select 1', 'select 2')
NATIVE_EXTRA = '''CREATE FUNCTION public._copy_catalog_ci_copy_keep() RETURNS integer LANGUAGE sql AS $$select 7$$;'''
SOURCE_ADDITIONS = '''
CREATE FUNCTION public._copy_catalog_ci_new_trigger() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
CREATE FUNCTION public._copy_catalog_ci_new_sql(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select a + 1$$;
CREATE TABLE private._copy_catalog_ci_child (
 id integer NOT NULL,
 parent_id integer,
 label text,
 created_at timestamp with time zone DEFAULT now() NOT NULL,
 payload jsonb DEFAULT '{}'::jsonb NOT NULL,
 CONSTRAINT _copy_catalog_ci_label_check CHECK (label = ANY (ARRAY['one'::text, 'two'::text]))
);
ALTER TABLE ONLY private._copy_catalog_ci_child ADD CONSTRAINT _copy_catalog_ci_child_pk PRIMARY KEY (id);
CREATE INDEX _copy_catalog_ci_child_include ON private._copy_catalog_ci_child USING btree (parent_id) INCLUDE (label);
CREATE TRIGGER _copy_catalog_ci_before BEFORE INSERT ON private._copy_catalog_ci_child FOR EACH ROW EXECUTE FUNCTION public._copy_catalog_ci_new_trigger();
ALTER TABLE ONLY private._copy_catalog_ci_child ADD CONSTRAINT _copy_catalog_ci_child_fk FOREIGN KEY (parent_id) REFERENCES public._copy_catalog_ci_parent(id) ON UPDATE CASCADE ON DELETE RESTRICT;
ALTER TABLE private._copy_catalog_ci_child ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON FUNCTION public._copy_catalog_ci_new_sql(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public._copy_catalog_ci_new_sql(integer) TO anon;
GRANT SELECT, INSERT ON TABLE private._copy_catalog_ci_child TO anon;
GRANT UPDATE (label) ON TABLE private._copy_catalog_ci_child TO anon WITH GRANT OPTION;
'''


@unittest.skipUnless(os.environ.get('COPY_RESTORE_LOCAL_PG_TEST') == '1',
                     'explicit localhost PostgreSQL integration opt-in required')
class LocalPostgresCatalogTest(unittest.TestCase):
    def test_exact_delta_then_native_overlay_tamper_rejected_and_rollback(self):
        import psycopg
        password = os.environ.get('PGPASSWORD')
        if not password:
            self.fail('PGPASSWORD must be supplied for the explicitly enabled local test')
        port_text = os.environ.get('COPY_RESTORE_LOCAL_PG_PORT', '5432')
        if not port_text.isdecimal() or not 1 <= int(port_text) <= 65535:
            self.fail('invalid localhost test port')
        db = psycopg.connect(host='127.0.0.1', port=int(port_text), dbname='postgres',
                              user='postgres', password=password, autocommit=False,
                              connect_timeout=5)
        try:
            with db.cursor() as cur:
                cur.execute('SELECT current_user,current_database(),pg_catalog.host(pg_catalog.inet_server_addr()),current_setting(\'server_version_num\')::integer')
                user, database, address, version = cur.fetchone()
                expected_address = os.environ.get('COPY_RESTORE_LOCAL_PG_SERVER_ADDRESS', '127.0.0.1')
                if expected_address != '127.0.0.1':
                    # GitHub's published localhost port forwards to the exact
                    # service container. CI obtains this address using docker
                    # inspect of job.services.postgres.id, never a remote DSN.
                    self.assertEqual(os.environ.get('GITHUB_ACTIONS'), 'true')
                    self.assertTrue(ipaddress.ip_address(expected_address).is_private)
                self.assertEqual((user, database, address), ('postgres', 'postgres', expected_address))
                self.assertTrue(170000 <= version < 180000, 'PostgreSQL 17 required')
                cur.execute("SET LOCAL search_path = ''")
                # Refuse collisions; never drop/overwrite any pre-existing object.
                cur.execute("SELECT 1 FROM pg_catalog.pg_class WHERE relname LIKE %s UNION ALL SELECT 1 FROM pg_catalog.pg_proc WHERE proname LIKE %s LIMIT 1",
                            (PREFIX + '%', PREFIX + '%'))
                self.assertIsNone(cur.fetchone(), 'CI fixture object collision')
                for schema in ('private', 'referral_private', 'drizzle'):
                    cur.execute('CREATE SCHEMA IF NOT EXISTS ' + schema)
                cur.execute("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='anon'")
                if cur.fetchone() is None:
                    cur.execute('CREATE ROLE anon NOLOGIN')
                # Existing public schema is represented in compile inputs but is
                # not created again. Setup DDL is local CI fixture data only.
                setup = NATIVE_COMMON.split('ALTER DEFAULT PRIVILEGES', 1)[1]
                cur.execute('ALTER DEFAULT PRIVILEGES' + setup)
                cur.execute(NATIVE_CHANGING)
                cur.execute(NATIVE_EXTRA)
            plan = compile_plan((NATIVE_COMMON + SOURCE_CHANGING + SOURCE_ADDITIONS).encode(),
                                (NATIVE_COMMON + NATIVE_CHANGING + NATIVE_EXTRA).encode())
            contract = capture_catalog_contract(db, plan)
            self.assertNotIn('CREATE FUNCTION', str(contract.metadata()))
            with db.cursor() as cur:
                for operation in plan.pre_data + plan.post_data:
                    cur.execute(operation.sql)
            result = verify_catalog(db, plan, contract)
            self.assertEqual(result['state'], 'verified')
            self.assertEqual(result['verified_delta']['tables'], 1)
            self.assertEqual(result['verified_delta']['functions'], 3)
            with db.cursor() as cur:
                cur.execute('CREATE OR REPLACE FUNCTION public._copy_catalog_ci_copy_keep() RETURNS integer LANGUAGE sql AS $$select 8$$;')
            with self.assertRaises(CatalogBlocked) as caught:
                verify_catalog(db, plan, contract)
            self.assertEqual(caught.exception.code, 'unexpected_baseline_catalog_delta')
        finally:
            db.rollback()
            db.close()


if __name__ == '__main__':
    unittest.main()
