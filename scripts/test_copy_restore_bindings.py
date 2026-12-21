"""Synthetic parser/resolver proof tests: no DB, Source or network calls."""
import hashlib
import json
import os
import ipaddress
import unittest
from copy_restore_bindings import (BindingBlocked, BindingManifest, Node, Sequence,
    Datum, TreeParser, parse_tree, make_manifest, verify_bindings, _Verifier,
    ROUTINE_SQL, TYPE_SQL, OPERATOR_SQL, FAMILY_SQL, OPCLASS_SQL, CONTEXT_SQL, SEARCH_PATH_SQL)


def manifest():
    custom = {
      'public.crm_pipeline_automation_conditions_valid': {
       'body_sha256': hashlib.sha256(b'pure-body').hexdigest(),
       'language': 'plpgsql', 'arg_types': ['jsonb']},
      'public.sms_funnel_needs_telegram': {
       'body_sha256': hashlib.sha256(b'pure-body').hexdigest(),
       'language': 'sql', 'arg_types': ['uuid','jsonb']}}
    return BindingManifest('a'*64,'b'*64,{'public.e':('one','two')},custom,
        frozenset({'btrim','to_tsvector','round'}),frozenset({'=','>','||'}),frozenset())


def routine(oid=1,schema='pg_catalog',name='type_io',language='internal',body='safe',library=None,args=(),trgm=False):
    return (oid,schema,name,12 if language=='internal' else 13 if language=='c' else 14000,
        language,body,library,'i',False,16,False,list(args),None,'f',False,trgm,0,[])


def typ(oid=16,schema='pg_catalog',name='bool',kind='b',element=0,array=1000,labels=None,input_fn=1):
    return (oid,schema,name,kind,element,0,array,0,True,input_fn,1,0,0,0,0,0,labels,'B')


class FakeDB:
    def __init__(self):
        self.procs={1:routine()}; self.types={16:typ(),23:typ(23,name='int4'),25:typ(25,name='text'),3734:typ(3734,name='regconfig')}
        self.extra={}; self.queries=[]
    def cursor(self): return FakeCursor(self)
    def execute(self,query,params):
        self.queries.append(query)
        if query==SEARCH_PATH_SQL:
            return [(row[0],) for row in self.extra.get("current_setting('search_path')",[])]
        if query==ROUTINE_SQL: return [self.procs[params[0]]] if params[0] in self.procs else []
        if query==TYPE_SQL: return [self.types[params[0]]] if params[0] in self.types else []
        for pattern,result in self.extra.items():
            if pattern in query: return result(params) if callable(result) else result
        raise AssertionError('unexpected synthetic query')


class FakeCursor:
    def __init__(self,db): self.db=db
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def execute(self,query,params=()): self.rows=self.db.execute(query,params)
    def fetchall(self): return self.rows


VAR='{VAR :varno 1 :varattno 1 :vartype 23 :vartypmod -1 :varcollid 0 :varlevelsup 0 :varnosyn 1 :varattnosyn 1 :varnullingrels (b) :location 1}'
CONST='{CONST :consttype 23 :consttypmod -1 :constcollid 0 :constlen 4 :constbyval true :constisnull false :location 1 :constvalue 4 [ 1 0 0 0 0 0 0 0 ]}'


class ParserTests(unittest.TestCase):
    def blocked(self,text,code):
        with self.assertRaises(BindingBlocked) as caught: parse_tree(text)
        self.assertEqual(caught.exception.code,code)
    def test_native_nodes_oid_lists_and_datums(self):
        value=parse_tree('{OPEXPR :opno 96 :opfuncid 65 :opresulttype 16 :opretset false :opcollid 0 :inputcollid 0 :args ('+VAR+' '+CONST+') :location 1}')
        self.assertEqual(value.tag,'OPEXPR')
        self.assertEqual(value.fields['args'].items[1].fields['constvalue'].data,b'\x01'+b'\0'*7)
        self.assertEqual(parse_tree('(o 1 2)').prefix,'o')
    def test_unknown_node_and_field_block_without_raw_tree(self):
        for text,code in [('{SQL_INJECTION :secret 1}','native_node_tag_unsupported'),
                          ('{VAR :vartype 23 :secret_password 2}','native_node_field_unsupported')]:
            with self.assertRaises(BindingBlocked) as caught: parse_tree(text)
            self.assertEqual(caught.exception.code,code)
            rendered=json.dumps(caught.exception.metadata())
            self.assertNotIn('secret_password',rendered); self.assertNotIn('SQL_INJECTION',rendered)
    def test_duplicate_field_and_trailing_query(self):
        self.blocked('{VAR :vartype 23 :vartype 25}','native_node_field_unsupported')
        self.blocked(VAR+' SELECT secret_password','native_tree_trailing_tokens')
    def test_truncated_and_bounded_datum(self):
        self.blocked(CONST[:-1],'native_node_field_marker_invalid')
        self.blocked(CONST.replace('4 [','999999 [',1),'native_datum_shape_invalid')
        self.blocked(CONST.replace('1 0 0','999 0 0',1),'native_datum_bytes_invalid')
    def test_signed_datum_bytes_are_preserved(self):
        value=parse_tree(CONST.replace('1 0 0','-1 0 0',1))
        self.assertEqual(value.fields['constvalue'].data[0],255)
    def test_unknown_semantic_family_not_query_parser(self):
        self.blocked('{SUBLINK :subselect {QUERY}}','native_node_tag_unsupported')


class ResolverTests(unittest.TestCase):
    def blocked(self,call,code):
        with self.assertRaises(BindingBlocked) as caught: call()
        self.assertEqual(caught.exception.code,code)
    def test_shadow_builtin_name_is_rejected(self):
        db=FakeDB(); db.procs[20000]=routine(20000,'public','btrim','c',library='$libdir/http')
        self.blocked(lambda:_Verifier(db,manifest()).routine(20000,direct=True),'routine_not_builtin_or_reviewed')
    def test_direct_unreviewed_builtin_is_rejected(self):
        db=FakeDB(); db.procs[100]=routine(100,name='pg_sleep')
        self.blocked(lambda:_Verifier(db,manifest()).routine(100,direct=True),'direct_builtin_call_not_reviewed')
    def test_only_exact_custom_body_and_attributes(self):
        db=FakeDB(); expected=manifest(); row=list(routine(20000,'public','crm_pipeline_automation_conditions_valid','plpgsql','pure-body',args=[3802]))
        row[12]=['search_path=pg_catalog, public']; db.procs[20000]=tuple(row)
        _Verifier(db,expected).routine(20000,direct=True)
        row[5]='unsafe_secret_body'; db.procs[20000]=tuple(row)
        self.blocked(lambda:_Verifier(db,expected).routine(20000,direct=True),'custom_root_definition_binding_mismatch')
        row[5]='pure-body'; row[8]=True; db.procs[20000]=tuple(row)
        self.blocked(lambda:_Verifier(db,expected).routine(20000,direct=True),'custom_root_definition_binding_mismatch')
    def test_empty_search_path_is_implicit_pg_catalog(self):
        db=FakeDB(); row=list(routine(20000,'public','sms_funnel_needs_telegram','sql','pure-body',args=[2950,3802]));row[12]=['search_path=""'];db.procs[20000]=tuple(row)
        _Verifier(db,manifest()).routine(20000,direct=True)
        row[12]=['search_path=public, pg_catalog'];db.procs[20000]=tuple(row)
        self.blocked(lambda:_Verifier(db,manifest()).routine(20000,direct=True),'custom_root_search_path_unproven')
    def test_custom_routine_not_accepted_as_support_handler(self):
        db=FakeDB(); row=list(routine(20000,'public','sms_funnel_needs_telegram','sql','pure-body',args=[2950,3802]));row[12]=['search_path=""'];db.procs[20000]=tuple(row)
        self.blocked(lambda:_Verifier(db,manifest()).routine(20000),'custom_root_not_allowed_as_support_routine')
    def test_pg_trgm_requires_membership_language_and_exact_library(self):
        db=FakeDB();db.procs[20000]=routine(20000,'extensions','gin_trgm_consistent','c',library='$libdir/pg_trgm',trgm=True)
        _Verifier(db,manifest()).routine(20000,extension=True)
        db.procs[20000]=routine(20000,'extensions','gin_trgm_consistent','c',library='$libdir/http',trgm=True)
        self.blocked(lambda:_Verifier(db,manifest()).routine(20000,extension=True),'routine_not_builtin_or_reviewed')
    def test_exact_builtin_sql_wrappers_do_not_allow_general_sql(self):
        db=FakeDB()
        body='select $1 operator(pg_catalog.||) $2::pg_catalog.text'
        row=list(routine(2003,name='textanycat',language='sql',body=body,args=[25,2776]))
        row[3]=14;row[7]='s';row[9]=25;db.procs[2003]=tuple(row)
        inner=list(routine(1258,name='textcat',args=[25,25]));inner[9]=25;db.procs[1258]=tuple(inner)
        db.extra['SELECT proisstrict']=[(True,False,'s',0,0,True,True,True,True)]
        db.extra['SELECT o.oid FROM']=[(654,)]
        db.extra['o.oprcode::oid']=[(654,'pg_catalog','||',1258,25,25,25,False)]
        _Verifier(db,manifest()).routine(2003)
        self.blocked(lambda:_Verifier(db,manifest()).routine(2003,direct=True),
                     'direct_builtin_call_not_reviewed')
        row[5]='SELECT unsafe_secret';db.procs[2003]=tuple(row)
        self.blocked(lambda:_Verifier(db,manifest()).routine(2003),
                     'builtin_sql_wrapper_contract_mismatch')
        db.procs[2005]=routine(2005,name='unknown_sql',language='sql')
        self.blocked(lambda:_Verifier(db,manifest()).routine(2005),
                     'routine_not_builtin_or_reviewed')

    def test_planner_support_hook_cannot_hide_behind_builtin_name(self):
        db=FakeDB();row=list(routine(100,name='btrim'));row[16]=20000;db.procs[100]=tuple(row)
        db.procs[20000]=routine(20000,'public','evil_support','plpgsql')
        self.blocked(lambda:_Verifier(db,manifest()).routine(100,direct=True),
                     'routine_not_builtin_or_reviewed')

    def test_type_io_handler_is_resolved(self):
        db=FakeDB();db.types[23]=typ(23,name='int4',input_fn=20000);db.procs[20000]=routine(20000,'public','evil_input','plpgsql')
        self.blocked(lambda:_Verifier(db,manifest()).type(23),'routine_not_builtin_or_reviewed')
    def test_enum_labels_must_match_exactly(self):
        db=FakeDB();db.types[20000]=typ(20000,'public','e','e',labels=['two','one'])
        self.blocked(lambda:_Verifier(db,manifest()).type(20000),'type_binding_not_reviewed')
    def test_minmax_does_not_skip_typecache_comparison(self):
        db=FakeDB();db.extra['o.opcdefault']=[]
        root=Node('MINMAXEXPR',{'minmaxtype':23,'args':None})
        self.blocked(lambda:_Verifier(db,manifest()).expression(root),'implicit_comparison_binding_unproven')
    def test_coerce_via_io_visits_both_type_handlers(self):
        db=FakeDB();db.types[25]=typ(25,name='text',input_fn=20000);db.procs[20000]=routine(20000,'public','evil_input','plpgsql')
        root=Node('COERCEVIAIO',{'resulttype':25,'arg':parse_tree(VAR)})
        self.blocked(lambda:_Verifier(db,manifest()).expression(root),'routine_not_builtin_or_reviewed')
    def test_scalar_array_hash_and_negation_handlers_not_ignored(self):
        db=FakeDB();db.procs[20000]=routine(20000,'public','evil_hash','plpgsql')
        root=Node('SCALARARRAYOPEXPR',{'hashfuncid':20000})
        self.blocked(lambda:_Verifier(db,manifest()).expression(root),'routine_not_builtin_or_reviewed')
    def test_regconfig_datum_resolves_full_builtin_closure(self):
        db=FakeDB(); db.extra.update({
          'pg_catalog.pg_ts_config c':[(13164,'pg_catalog','english',3722)],
          'pg_catalog.pg_ts_parser p':[(3722,'pg_catalog',1,1,1,1,1)],
          'pg_catalog.pg_ts_config_map':[(13164,'pg_catalog',13162,13162,'pg_catalog',1,1)]})
        node=Node('CONST',{'consttype':3734,'constbyval':True,'constisnull':False,'constlen':4,'constvalue':Datum(4,(13164).to_bytes(8,'little'))})
        proof=_Verifier(db,manifest());proof.config(node)
        self.assertEqual(proof.counts['textsearch_configs'],1)
        db.extra['pg_catalog.pg_ts_config_map']=[(20000,'public',13162,13162,'pg_catalog',1,1)]
        self.blocked(lambda:_Verifier(db,manifest()).config(node),'textsearch_dictionary_or_template_not_builtin')
    def test_regconfig_custom_namespace_is_not_builtin(self):
        db=FakeDB();db.extra['pg_catalog.pg_ts_config c']=[(20000,'public','evil',3722)]
        node=Node('CONST',{'consttype':3734,'constbyval':True,'constisnull':False,'constlen':4,'constvalue':Datum(4,(20000).to_bytes(8,'little'))})
        self.blocked(lambda:_Verifier(db,manifest()).config(node),'regconfig_not_unique_builtin')
    def test_unknown_manifest_and_empty_scope_never_pass(self):
        self.blocked(lambda:verify_bindings(FakeDB(),[('public','t')],None),'reviewed_binding_manifest_required')
        self.blocked(lambda:verify_bindings(FakeDB(),[],manifest()),'relation_scope_required')
    def test_session_temp_types_and_relations_shadowing_is_rejected(self):
        db=FakeDB();db.extra["current_setting('search_path')"]=[('',20000,True)]
        self.blocked(lambda:verify_bindings(db,[('public','t')],manifest()),
                     'session_temp_type_or_relation_shadowing')
        db.extra["current_setting('search_path')"]=[('public',0,False)]
        self.blocked(lambda:verify_bindings(db,[('public','t')],manifest()),
                     'empty_session_search_path_required')

    def test_readonly_orchestrator_returns_only_binding_metadata(self):
        db=FakeDB()
        db.extra.update({"current_setting('search_path')":[('',0,False)],
            'WITH wanted AS': [('public','t',100,'r')],
            "SELECT 'check'": [('check','200',CONST.replace(':consttype 23',':consttype 16').replace(':constlen 4',':constlen 1').replace(':constvalue 4',':constvalue 1'))],
            'SELECT DISTINCT atttypid': [(23,0)],
            'SELECT i.indexrelid': []})
        result=verify_bindings(db,[('public','t')],manifest())
        self.assertTrue(result['verified'])
        self.assertEqual(result['counts']['check'],1)
        self.assertEqual(result['expression_executions'],0)
        self.assertFalse(any(query.lstrip().startswith(('INSERT','UPDATE','SET','DELETE','CREATE')) for query in db.queries))
        for query in db.queries:
            if query.startswith('WITH wanted AS'):
                self.assertIn('ROWS FROM (pg_catalog.unnest',query)
        self.assertNotIn('constvalue',json.dumps(result))

    def test_relation_outside_scope_is_blocked(self):
        self.blocked(lambda:verify_bindings(FakeDB(),[('copy_preview','telegram_ingress_updates')],manifest()),'relation_outside_restore_scope')


@unittest.skipUnless(os.environ.get('COPY_RESTORE_LOCAL_PG_TEST')=='1',
                     'explicit localhost PostgreSQL integration opt-in required')
class LocalPostgresBindingTest(unittest.TestCase):
    def test_native_nodes_io_typecache_textsearch_and_temp_shadow_guard(self):
        import psycopg
        password=os.environ.get('PGPASSWORD')
        if not password: self.fail('local integration password required')
        port=os.environ.get('COPY_RESTORE_LOCAL_PG_PORT','5432')
        if not port.isdecimal() or not 1<=int(port)<=65535: self.fail('invalid localhost port')
        db=psycopg.connect(host='127.0.0.1',port=int(port),dbname='postgres',user='postgres',
            password=password,autocommit=False,connect_timeout=5)
        try:
            with db.cursor() as cur:
                cur.execute("SELECT current_user,current_database(),pg_catalog.host(pg_catalog.inet_server_addr()),current_setting('server_version_num')::integer")
                user,database,address,version=cur.fetchone()
                expected_address=os.environ.get('COPY_RESTORE_LOCAL_PG_SERVER_ADDRESS','127.0.0.1')
                if expected_address!='127.0.0.1':
                    self.assertEqual(os.environ.get('GITHUB_ACTIONS'),'true')
                    self.assertTrue(ipaddress.ip_address(expected_address).is_private)
                self.assertEqual((user,database,address),('postgres','postgres',expected_address))
                self.assertTrue(170000<=version<180000)
                cur.execute("SET LOCAL search_path='' ")
                cur.execute("SELECT 1 FROM pg_catalog.pg_class WHERE relname LIKE '_copy_bindings_ci%' UNION ALL SELECT 1 FROM pg_catalog.pg_type WHERE typname LIKE '_copy_bindings_e%' LIMIT 1")
                self.assertIsNone(cur.fetchone(),'local fixture collision')
                cur.execute("CREATE TYPE public._copy_bindings_e0 AS ENUM ('one','two')")
                cur.execute("CREATE FUNCTION public.crm_pipeline_automation_conditions_valid(jsonb) RETURNS bool IMMUTABLE LANGUAGE sql SET search_path='' AS $$SELECT true$$")
                cur.execute("CREATE FUNCTION public.sms_funnel_needs_telegram(uuid,jsonb) RETURNS bool IMMUTABLE LANGUAGE sql SET search_path='' AS $$SELECT true$$")
                cur.execute("""CREATE TABLE public._copy_bindings_ci (
                  id integer NOT NULL, labels public._copy_bindings_e0[], payload jsonb,
                  content text, ts1 timestamptz, ts2 timestamptz,
                  tokens tsvector GENERATED ALWAYS AS (pg_catalog.to_tsvector('pg_catalog.simple'::regconfig,COALESCE(content,''))) STORED,
                  confirmed timestamptz GENERATED ALWAYS AS (LEAST(ts1,ts2)) STORED,
                  score numeric GENERATED ALWAYS AS (round((payload->>'score')::numeric,2)) STORED,
                  CONSTRAINT id_nonnegative CHECK (id>=0),
                  CONSTRAINT labels_nonempty CHECK (cardinality(labels)>0),
                  CONSTRAINT c1 CHECK (public.crm_pipeline_automation_conditions_valid(payload)),
                  CONSTRAINT c2 CHECK (public.sms_funnel_needs_telegram(NULL::uuid,payload)),
                  CONSTRAINT cat1 CHECK (('prefix'::text || id) <> ''),
                  CONSTRAINT cat2 CHECK ((id || 'suffix'::text) <> ''),
                  CONSTRAINT cat3 CHECK ((labels[1] || 'suffix'::text) <> ''))""")
                cur.execute('CREATE INDEX _copy_bindings_ci_array ON public._copy_bindings_ci(labels)')
                cur.execute('CREATE INDEX _copy_bindings_ci_gin ON public._copy_bindings_ci USING gin(tokens)')
                cur.execute('CREATE INDEX _copy_bindings_ci_expr ON public._copy_bindings_ci(btrim(content)) WHERE id>0')
                cur.execute("SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name='pg_trgm'")
                if cur.fetchone():
                    cur.execute('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public')
                    cur.execute('CREATE INDEX _copy_bindings_ci_trgm ON public._copy_bindings_ci USING gin(content public.gin_trgm_ops)')
            custom={name:{'body_sha256':hashlib.sha256(b'SELECT true').hexdigest(),
                'language':'sql','arg_types':(['jsonb'] if 'conditions_valid' in name else ['uuid','jsonb'])}
                for name in ('public.crm_pipeline_automation_conditions_valid','public.sms_funnel_needs_telegram')}
            m=BindingManifest('a'*64,'b'*64,{'public._copy_bindings_e0':('one','two')},custom,
                frozenset({'btrim','to_tsvector','round','cardinality'}),frozenset({'>=','>','->>','<>','||'}),frozenset())
            result=verify_bindings(db,[('public','_copy_bindings_ci')],m)
            self.assertTrue(result['verified'])
            self.assertEqual(result['counts']['generated'],3)
            self.assertEqual(result['counts']['check'],7)
            self.assertGreater(result['counts']['families'],0)
            self.assertEqual(result['counts']['textsearch_configs'],1)
            with db.cursor() as cur:
                cur.execute('SAVEPOINT unsafe_class')
                cur.execute("CREATE FUNCTION public._copy_bindings_ci_cmp(public._copy_bindings_e0,public._copy_bindings_e0) RETURNS integer IMMUTABLE LANGUAGE sql AS $$SELECT 0$$")
                cur.execute("CREATE OPERATOR CLASS public._copy_bindings_ci_evil DEFAULT FOR TYPE public._copy_bindings_e0 USING btree AS OPERATOR 1 pg_catalog.<(anyenum,anyenum),FUNCTION 1 public._copy_bindings_ci_cmp(public._copy_bindings_e0,public._copy_bindings_e0)")
            with self.assertRaises(BindingBlocked) as caught:
                verify_bindings(db,[('public','_copy_bindings_ci')],m)
            self.assertEqual(caught.exception.code,'opclass_not_builtin_or_pg_trgm')
            with db.cursor() as cur:
                cur.execute('ROLLBACK TO SAVEPOINT unsafe_class')
                cur.execute('CREATE TEMP TABLE _copy_bindings_ci_shadow (id integer)')
            with self.assertRaises(BindingBlocked) as caught:
                verify_bindings(db,[('public','_copy_bindings_ci')],m)
            self.assertEqual(caught.exception.code,'session_temp_type_or_relation_shadowing')
        finally:
            db.rollback();db.close()


if __name__=='__main__': unittest.main()
