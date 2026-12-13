#!/usr/bin/env python3
"""Typed, in-transaction baseline + exact APP catalog delta verification.

No connection is opened here. The caller supplies its already guarded connection
and must bind compile_plan's Native dump to its existing full baseline equality
check immediately before capture. Contract and catalog/DDL values remain in RAM.
This module never executes Source SQL, creates objects, commits or persists data.
"""
from __future__ import annotations

import collections
import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any

from pglast import ast, parse_sql
from copy_restore_plan import (APP_SCHEMAS, Plan, _column_shape, _function,
                               _names, _qualified, _relation, _shape, _sql,
                               _stable, _hash)

# Physical storage/statistics and redundant summary flags may change during COPY.
# Logical objects/flags are checked independently below, including index validity.
_CLASS_PHYSICAL = "ARRAY['relpages','reltuples','relallvisible','relallfrozen','relfrozenxid','relminmxid','relfilenode','reltoastrelid','relrewrite','relhasindex','relhasrules','relhastriggers','relchecks','relacl']::text[]"
RECORD_SQL = """
SELECT 'namespace',n.oid::text,jsonb_build_object('catalog',to_jsonb(n)-'nspacl','schema',n.nspname,'owner',n.nspowner)::text
 FROM pg_catalog.pg_namespace n WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'relation',c.oid::text,jsonb_build_object('catalog',to_jsonb(c)-""" + _CLASS_PHYSICAL + """,'schema',n.nspname,'name',c.relname,'owner',c.relowner,'am',am.amname)::text
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_catalog.pg_am am ON am.oid=c.relam WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'column',a.attrelid::text||':'||a.attnum,jsonb_build_object('catalog',to_jsonb(a)-ARRAY['attacl','attcacheoff']::text[],'relation',a.attrelid,'name',a.attname,'type_sql',pg_catalog.format_type(a.atttypid,a.atttypmod),'type_storage',t.typstorage,'type_collation',t.typcollation,'default_expr',pg_catalog.pg_get_expr(d.adbin,d.adrelid),
 'collation_sql',CASE WHEN a.attcollation<>0 AND a.attcollation<>t.typcollation THEN pg_catalog.format('%%I.%%I',cn.nspname,co.collname) END)::text
 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_type t ON t.oid=a.atttypid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid=co.collnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'proc',p.oid::text,jsonb_build_object('catalog',to_jsonb(p)-'proacl','schema',n.nspname,'name',p.proname,'owner',p.proowner,'definition',CASE WHEN p.prokind IN ('f','p') THEN pg_catalog.pg_get_functiondef(p.oid) END)::text
 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'constraint',c.oid::text,jsonb_build_object('catalog',to_jsonb(c),'relation',c.conrelid,'name',c.conname,'definition',pg_catalog.pg_get_constraintdef(c.oid,false))::text
 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'index',i.indexrelid::text,jsonb_build_object('catalog',to_jsonb(i)-'indcheckxmin','relation',i.indrelid,'definition',pg_catalog.pg_get_indexdef(i.indexrelid))::text
 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'trigger',t.oid::text,jsonb_build_object('catalog',to_jsonb(t),'relation',t.tgrelid,'name',t.tgname,'function_schema',pn.nspname,'function_name',p.proname,'definition',CASE WHEN NOT t.tgisinternal THEN pg_catalog.pg_get_triggerdef(t.oid,false) END)::text
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid=p.pronamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'policy',p.oid::text,jsonb_build_object('catalog',to_jsonb(p))::text
 FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'default',d.oid::text,jsonb_build_object('catalog',to_jsonb(d),'relation',d.adrelid,'column_num',d.adnum)::text
 FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_class c ON c.oid=d.adrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'type',t.oid::text,jsonb_build_object('catalog',to_jsonb(t)-'typacl','schema',n.nspname,'name',t.typname,'owner',t.typowner)::text
 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'enum',e.oid::text,jsonb_build_object('catalog',to_jsonb(e))::text
 FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid=e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'default_acl',a.oid::text,jsonb_build_object('catalog',to_jsonb(a))::text
 FROM pg_catalog.pg_default_acl a WHERE a.defaclnamespace=0 OR a.defaclnamespace IN (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=ANY(%s))
UNION ALL SELECT 'rewrite',r.oid::text,jsonb_build_object('catalog',to_jsonb(r))::text
 FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class c ON c.oid=r.ev_class JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'sequence',s.seqrelid::text,jsonb_build_object('catalog',to_jsonb(s))::text
 FROM pg_catalog.pg_sequence s JOIN pg_catalog.pg_class c ON c.oid=s.seqrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
UNION ALL SELECT 'inherit',i.inhrelid::text||':'||i.inhseqno,jsonb_build_object('catalog',to_jsonb(i))::text
 FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid=i.inhrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
"""

DEPEND_SQL = """
WITH app_objects AS (
 SELECT 'pg_catalog.pg_class'::regclass AS classid,c.oid,'relation' AS kind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_proc'::regclass,p.oid,'proc' FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_type'::regclass,t.oid,'type' FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_constraint'::regclass,c.oid,'constraint' FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid=c.connamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_trigger'::regclass,t.oid,'trigger' FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_attrdef'::regclass,d.oid,'default' FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_class c ON c.oid=d.adrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_rewrite'::regclass,r.oid,'rewrite' FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class c ON c.oid=r.ev_class JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'pg_catalog.pg_policy'::regclass,p.oid,'policy' FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s)
)
SELECT 'depend',concat_ws(':',d.classid,d.objid,d.objsubid,d.refclassid,d.refobjid,d.refobjsubid,d.deptype),jsonb_build_object('catalog',to_jsonb(d),'object_kind',a.kind,'object_oid',d.objid)::text
 FROM pg_catalog.pg_depend d JOIN app_objects a ON a.classid=d.classid AND a.oid=d.objid
UNION ALL SELECT 'description',concat_ws(':',d.classoid,d.objoid,d.objsubid),jsonb_build_object('catalog',to_jsonb(d))::text
 FROM pg_catalog.pg_description d JOIN app_objects a ON a.classid=d.classoid AND a.oid=d.objoid
"""

# Effective object ACLs, retaining grantor and column grants. NULL ACLs use the
# server's version-specific built-in defaults; source dump ACLs are relative DDL.
ACL_SQL = """
WITH objects AS (
 SELECT CASE WHEN c.relkind='S' THEN 'sequence' ELSE 'table' END AS kind,c.oid,0 AS subid,c.relowner AS owner,COALESCE(c.relacl,pg_catalog.acldefault(CASE WHEN c.relkind='S' THEN 's' ELSE 'r' END::\"char\",c.relowner)) AS acl
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s) AND c.relkind IN ('r','p','v','m','f','S')
 UNION ALL SELECT 'function',p.oid,0,p.proowner,COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner)) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'schema',n.oid,0,n.nspowner,COALESCE(n.nspacl,pg_catalog.acldefault('n',n.nspowner)) FROM pg_catalog.pg_namespace n WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'type',t.oid,0,t.typowner,COALESCE(t.typacl,pg_catalog.acldefault('T',t.typowner)) FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=ANY(%s)
 UNION ALL SELECT 'column',a.attrelid,a.attnum,c.relowner,COALESCE(a.attacl,pg_catalog.acldefault('c',c.relowner)) FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=ANY(%s) AND a.attnum>0 AND NOT a.attisdropped
)
SELECT o.kind,o.oid,o.subid,o.owner,x.grantee,x.grantor,x.privilege_type,x.is_grantable FROM objects o CROSS JOIN LATERAL pg_catalog.aclexplode(o.acl) x
"""
DEFAULT_ACL_SQL = """SELECT d.defaclrole,d.defaclnamespace,d.defaclobjtype::text,x.grantee,x.grantor,x.privilege_type,x.is_grantable
FROM pg_catalog.pg_default_acl d CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) x
WHERE d.defaclnamespace=0 OR d.defaclnamespace IN (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=ANY(%s))"""
BUILTIN_ACL_SQL = """SELECT k.kind,x.grantee,x.grantor,x.privilege_type,x.is_grantable
FROM (VALUES ('r'),('s'),('f'),('n'),('T')) k(kind)
CROSS JOIN LATERAL pg_catalog.aclexplode(pg_catalog.acldefault(k.kind::\"char\",%s::oid)) x"""
_ALLOWED_OPERATIONS = frozenset({'add_function', 'replace_function', 'add_table',
    'add_constraint', 'add_index', 'add_fk_not_valid', 'validate_fk', 'add_trigger',
    'add_rls', 'add_acl'})


class CatalogBlocked(ValueError):
    def __init__(self, code: str, *, identity: str | None = None, diagnostics: dict[str, Any] | None = None):
        self.code = code
        self.identity_sha256 = _hash(identity) if identity is not None else None
        self.diagnostics = diagnostics or {}
        super().__init__('typed_catalog_verification_blocked')

    def metadata(self) -> dict[str, Any]:
        return {'state': 'blocked', 'code': self.code,
                'identity_sha256': self.identity_sha256, 'verified': False,
                'diagnostics': self.diagnostics}


def _block(code: str, identity: str | None = None) -> None:
    raise CatalogBlocked(code, identity=identity)


def _fetch(db: Any, query: str, params: Any = ()) -> list[Any]:
    try:
        with db.cursor() as cursor:
            cursor.execute(query, params)
            return cursor.fetchall()
    except CatalogBlocked:
        raise
    except Exception as error:
        state = getattr(error, 'sqlstate', None) or getattr(error, 'pgcode', None)
        if not isinstance(state, str) or len(state) != 5 or not state.isalnum():
            state = None
        raise CatalogBlocked('typed_catalog_query_failed', diagnostics={
            'sqlstate': state, 'query_sha256': _hash(query),
            'exception_class': type(error).__name__}) from None


def _digest(value: Any) -> str:
    return _hash(json.dumps(value, sort_keys=True, separators=(',', ':'), default=str))


@dataclass(repr=False)
class _Snapshot:
    records: dict[tuple[str, str], dict[str, Any]]
    acls: dict[tuple[str, int, int, int, int, str], bool]
    default_acls: list[Any]
    builtin_acls: list[Any]
    role_oids: dict[str, int]
    owner: int
    transaction_identity: tuple[Any, Any] | None = None

    def digest(self) -> str:
        # Only hashes leave memory. Semantic keys and payloads stay private.
        return _digest({'records': sorted((k, _digest(v)) for k, v in self.records.items()),
                        'acls': sorted((k, v) for k, v in self.acls.items()),
                        'defaults': sorted(self.default_acls),
                        'builtin': sorted(self.builtin_acls), 'owner': self.owner})


@dataclass(repr=False)
class CatalogContract:
    baseline: _Snapshot = field(repr=False)
    plan_sha256: str

    def metadata(self) -> dict[str, Any]:
        return {'method': 'typed-pg-catalog-baseline-exact-delta-v1',
                'plan_sha256': self.plan_sha256,
                'baseline_catalog_sha256': self.baseline.digest(),
                'record_counts': dict(collections.Counter(k[0] for k in self.baseline.records)),
                'acl_entries': len(self.baseline.acls), 'raw_catalog_persisted': False}


def _logical_column_catalog(catalog: dict[str, Any]) -> dict[str, Any]:
    # PostgreSQL back-branch attribute versioning stores a reserved physical
    # pg_attver token in attoptions (pg_attribute.h / README.attver.md). pg_dump
    # omits it too. Preserve every user option; reject malformed reserved tokens.
    result = dict(catalog)
    if result.get('attoptions'):
        options, reserved = [], 0
        for option in result['attoptions']:
            if option.startswith('pg_attver='):
                if not re.fullmatch(r'pg_attver=[0-9]+', option):
                    _block('malformed_attribute_version')
                reserved += 1
            else:
                options.append(option)
        if reserved > 1:
            _block('duplicate_attribute_version')
        result['attoptions'] = options or None
    return result


def _snapshot(db: Any) -> _Snapshot:
    if getattr(getattr(getattr(db, 'info', None), 'transaction_status', None), 'name', None) != 'INTRANS':
        _block('open_transaction_required')
    context = _fetch(db, """SELECT r.oid,current_setting('search_path'),
        pg_catalog.txid_current_if_assigned() IS NOT NULL OR
        (SELECT xact_start IS NOT NULL FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid())
        ,pg_backend_pid(),(SELECT xact_start::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid())
        FROM pg_catalog.pg_roles r WHERE r.rolname=current_user""")
    if len(context) != 1 or context[0][1] not in ('', '""') or not context[0][2]:
        _block('transaction_and_empty_search_path_required')
    owner = int(context[0][0])
    schemas = sorted(APP_SCHEMAS)
    rows = _fetch(db, RECORD_SQL, tuple(schemas for _ in range(RECORD_SQL.count('%s'))))
    rows += _fetch(db, DEPEND_SQL, tuple(schemas for _ in range(DEPEND_SQL.count('%s'))))
    records = {}
    for kind, key, payload in rows:
        identity = (kind, str(key))
        value = json.loads(payload) if isinstance(payload, str) else payload
        if 'owner' in value:
            value = dict(value)
            value['owner'] = int(value['owner'])
        if kind == 'column':
            value = dict(value)
            value['catalog'] = _logical_column_catalog(value['catalog'])
        if kind == 'depend':
            # pg_depend has no uniqueness constraint: identical edges are a
            # legitimate multigraph. Preserve exact multiplicity, never dedup.
            value = dict(value)
            value['multiplicity'] = 1
        if identity in records:
            if kind == 'depend':
                existing = dict(records[identity])
                multiplicity = existing.pop('multiplicity')
                comparison = dict(value)
                comparison.pop('multiplicity')
                if existing == comparison:
                    records[identity]['multiplicity'] = multiplicity + 1
                    continue
            raise CatalogBlocked('duplicate_typed_catalog_identity', diagnostics={
                'kind': kind, 'key_sha256': _hash(str(key)),
                'payload_equal': records[identity] == value})
        records[identity] = value
    acls = {}
    for kind, oid, subid, object_owner, grantee, grantor, privilege, grantable in _fetch(db, ACL_SQL, tuple(schemas for _ in range(5))):
        key = (kind, int(oid), int(subid), int(grantee), int(grantor), privilege.lower())
        if key in acls:
            _block('duplicate_acl_identity')
        acls[key] = bool(grantable)
    defaults = _fetch(db, DEFAULT_ACL_SQL, (schemas,))
    builtin = _fetch(db, BUILTIN_ACL_SQL, (owner,))
    roles = {name: int(oid) for name, oid in _fetch(db, 'SELECT rolname,oid FROM pg_catalog.pg_roles')}
    roles['PUBLIC'] = 0
    return _Snapshot(records, acls, defaults, builtin, roles, owner, (context[0][3], context[0][4]))


def _parsed(definition: str, expected: type) -> Any:
    try:
        nodes = parse_sql(definition)
        if len(nodes) != 1 or not isinstance(nodes[0].stmt, expected):
            _block('unexpected_catalog_definition_shape')
        return nodes[0].stmt
    except CatalogBlocked:
        raise
    except Exception:
        _block('catalog_definition_parse_failed')


def _function_shape(node: Any) -> str:
    payload = node()
    payload['replace'] = False
    # Stored function configuration/options are named singleton properties.
    # Reject duplicate configuration entries rather than reorder overrides.
    options, identities = [], set()
    for option in node.options or ():
        identity = option.defname
        if identity == 'set':
            if not isinstance(option.arg, ast.VariableSetStmt):
                _block('function_configuration_unsupported')
            identity += ':' + str(option.arg.name)
        if identity in identities:
            _block('duplicate_function_option')
        identities.add(identity)
        options.append((identity, option()))
    payload['options'] = [value for _, value in sorted(options)]
    return _shape(payload)


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _relation_maps(snapshot: _Snapshot) -> tuple[dict[str, tuple[str, dict[str, Any]]], dict[int, str]]:
    named, by_oid = {}, {}
    for (kind, key), row in snapshot.records.items():
        if kind == 'relation':
            name = row['schema'] + '.' + row['name']
            if name in named:
                _block('duplicate_relation_name')
            named[name] = (key, row)
            by_oid[int(key)] = name
    return named, by_oid


def _proc_maps(snapshot: _Snapshot) -> dict[str, tuple[str, dict[str, Any]]]:
    result = {}
    for (kind, oid), row in snapshot.records.items():
        if kind == 'proc' and row.get('definition') is not None:
            node = _parsed(row['definition'], ast.CreateFunctionStmt)
            key = 'function:' + _function(node)[0]
            if key in result:
                _block('duplicate_function_signature')
            result[key] = (oid, row)
    return result


def _constraint_node(row: dict[str, Any], relations: dict[int, str]) -> Any:
    name = relations.get(int(row['relation']))
    if name is None:
        _block('constraint_relation_missing')
    schema, table = name.split('.', 1)
    definition = 'ALTER TABLE ONLY ' + _quote(schema) + '.' + _quote(table)
    definition += ' ADD CONSTRAINT ' + _quote(row['name']) + ' ' + row['definition']
    return _parsed(definition, ast.AlterTableStmt).cmds[0].def_


def _actual_column(row: dict[str, Any]) -> Any:
    cat = row['catalog']
    definition = _quote(row['name']) + ' ' + row['type_sql']
    if row.get('collation_sql'):
        definition += ' COLLATE ' + row['collation_sql']
    if row.get('type_storage') is not None and cat.get('attstorage') != row['type_storage']:
        _block('new_column_storage_mismatch')
    if cat.get('attcompression') not in (None, '', '\x00') or cat.get('attoptions') or cat.get('attfdwoptions'):
        _block('new_column_options_mismatch')
    if cat.get('atthasmissing') or cat.get('attmissingval') is not None:
        _block('new_column_missing_value_mismatch')
    if cat.get('attinhcount', 0) != 0 or not cat.get('attislocal', True):
        _block('new_column_inheritance_mismatch')
    if cat.get('attidentity'):
        _block('new_identity_column_not_supported')
    generated = cat.get('attgenerated')
    if generated:
        if generated != 's' or row.get('default_expr') is None:
            _block('new_generated_column_not_supported')
        definition += ' GENERATED ALWAYS AS (' + row['default_expr'] + ') STORED'
    elif row.get('default_expr') is not None:
        definition += ' DEFAULT ' + row['default_expr']
    if cat['attnotnull']:
        definition += ' NOT NULL'
    node = _parsed('CREATE TABLE public._catalog_column (' + definition + ')', ast.CreateStmt)
    return node.tableElts[0]


def _check_new_table(snapshot: _Snapshot, table_key: str, source: Any,
                     actual_oid: str, actual: dict[str, Any]) -> None:
    cat = actual['catalog']
    if (cat['relkind'] != 'r' or cat['relpersistence'] != 'p' or cat['relispartition']
            or actual['am'] != 'heap' or actual['owner'] != snapshot.owner
            or cat.get('reloptions') or int(cat.get('reltablespace', 0)) != 0):
        _block('new_table_properties_mismatch', table_key)
    if source.node.accessMethod not in (None, 'heap'):
        _block('new_table_access_method_unsupported', table_key)
    expected_columns = {c.colname: c for c in source.node.tableElts or () if isinstance(c, ast.ColumnDef)}
    actual_columns = {r['name']: r for (kind, _), r in snapshot.records.items()
                      if kind == 'column' and int(r['relation']) == int(actual_oid)
                      and r['catalog']['attnum'] > 0 and not r['catalog']['attisdropped']}
    if expected_columns.keys() != actual_columns.keys():
        _block('new_table_columns_mismatch', table_key)
    for name, column in expected_columns.items():
        if column.compression or column.storage_name or column.fdwoptions:
            _block('new_column_feature_unsupported', table_key)
        if _column_shape(column) != _column_shape(_actual_column(actual_columns[name])):
            _block('new_column_definition_mismatch', table_key)


def _planned_entries(plan: Plan) -> dict[str, Any]:
    if not isinstance(getattr(plan, 'catalog_source', None), dict) or not isinstance(getattr(plan, 'catalog_native', None), dict):
        _block('in_memory_ast_contract_missing')
    operations = plan.pre_data + plan.post_data
    if any(op.kind not in _ALLOWED_OPERATIONS for op in operations):
        _block('unsupported_catalog_delta_kind')
    entries = {}
    for operation in operations:
        if operation.key not in plan.catalog_source:
            _block('delta_source_ast_missing', operation.key)
        entries[operation.key] = plan.catalog_source[operation.key]
    return entries


def _capture_catalog_contract(db: Any, plan: Plan) -> CatalogContract:
    """Capture before any DDL, after caller's locks/full Native baseline equality.

    The contract is never serialized; metadata() is safe. Capture also rejects
    unsupported delta kinds and confirms pre-existing function replacement input.
    A read-only preflight capture is supported; recapture under restore locks.
    """
    entries = _planned_entries(plan)
    # Fail before mutations for AST shapes not covered by the exact delta model.
    for key, entry in entries.items():
        if entry.kind == 'function':
            _function_shape(entry.node)
        elif entry.kind == 'table':
            if entry.node.accessMethod not in (None, 'heap'):
                _block('new_table_access_method_unsupported', key)
            for column in entry.node.tableElts or ():
                if isinstance(column, ast.ColumnDef):
                    if (column.compression or column.storage_name or column.fdwoptions
                            or any(c.contype.name == 'CONSTR_IDENTITY' for c in column.constraints or ())):
                        _block('new_column_feature_unsupported', key)
    snapshot = _snapshot(db)
    functions = _proc_maps(snapshot)
    for operation in plan.pre_data:
        if operation.kind == 'replace_function':
            current = functions.get(operation.key)
            native = plan.catalog_native.get(operation.key)
            if current is None or native is None:
                _block('replacement_native_function_missing', operation.key)
            if _function_shape(_parsed(current[1]['definition'], ast.CreateFunctionStmt)) != _function_shape(native.node):
                _block('replacement_native_definition_changed', operation.key)
    # Ensure all additions really are absent in the locked baseline.
    relations, by_oid = _relation_maps(snapshot)
    constraints = {(by_oid.get(int(r['relation'])), r['name'])
                   for (kind, _), r in snapshot.records.items() if kind == 'constraint'}
    for operation in plan.pre_data + plan.post_data:
        entry = entries[operation.key]
        if operation.kind == 'add_function' and operation.key in functions:
            _block('planned_function_already_exists', operation.key)
        if operation.kind == 'add_table' and _relation(entry.node.relation) in relations:
            _block('planned_table_already_exists', operation.key)
        if operation.kind in {'add_constraint', 'add_fk_not_valid'}:
            pair = (_relation(entry.node.relation), entry.node.cmds[0].def_.conname)
            if pair in constraints:
                _block('planned_constraint_already_exists', operation.key)
    return CatalogContract(snapshot, plan.metadata()['plan_sha256'])


def capture_catalog_contract(db: Any, plan: Plan) -> CatalogContract:
    """Capture RAM-only baseline after caller locks/full Native baseline equality."""
    try:
        return _capture_catalog_contract(db, plan)
    except CatalogBlocked:
        raise
    except Exception:
        _block('typed_catalog_capture_internal_failure')


def _acl_code(kind: str) -> str:
    try:
        return {'table': 'r', 'sequence': 's', 'function': 'f', 'schema': 'n', 'type': 'T'}[kind]
    except KeyError:
        _block('acl_object_kind_unsupported')


def _object_acl_maps(snapshot: _Snapshot) -> dict[tuple[str, str], tuple[str, int, int, int, int]]:
    """SQL names -> (ACL kind, oid, subid, owner, namespace)."""
    result = {}
    namespaces = {r['schema']: int(oid) for (kind, oid), r in snapshot.records.items() if kind == 'namespace'}
    relations, by_oid = _relation_maps(snapshot)
    for name, (oid, row) in relations.items():
        kind = 'sequence' if row['catalog']['relkind'] == 'S' else 'table'
        if row['catalog']['relkind'] in {'r', 'p', 'v', 'm', 'f', 'S'}:
            result[(kind, name)] = (kind, int(oid), 0, row['owner'], namespaces[row['schema']])
    for (record_kind, oid), row in snapshot.records.items():
        if record_kind == 'namespace':
            result[('schema', row['schema'])] = ('schema', int(oid), 0, row['owner'], int(oid))
        elif record_kind == 'type':
            result[('type', row['schema'] + '.' + row['name'])] = ('type', int(oid), 0, row['owner'], namespaces[row['schema']])
        elif record_kind == 'column' and row['catalog']['attnum'] > 0 and not row['catalog']['attisdropped']:
            relation = by_oid[int(row['relation'])]
            parent = relations[relation][1]
            result[('column', relation + ':' + row['name'])] = ('column', int(row['relation']), row['catalog']['attnum'], parent['owner'], namespaces[parent['schema']])
        elif record_kind == 'proc' and row.get('definition'):
            node = _parsed(row['definition'], ast.CreateFunctionStmt)
            types = [_sql(p.argType) for p in node.parameters or () if p.mode.name not in {'FUNC_PARAM_OUT', 'FUNC_PARAM_TABLE'}]
            name = _qualified(node.funcname) + '(' + ','.join(types) + ')'
            result[('function', name)] = ('function', int(oid), 0, row['owner'], namespaces[row['schema']])
    return result


def _initial_acl(snapshot: _Snapshot, obj: tuple[str, int, int, int, int], *, automatic_type: bool = False) -> dict[Any, bool]:
    kind, oid, subid, owner, namespace = obj
    if kind == 'column':
        return {}
    if owner != snapshot.owner:
        _block('new_object_owner_mismatch')
    code = _acl_code(kind)
    global_rows = [r for r in snapshot.default_acls if int(r[0]) == owner and int(r[1]) == 0 and r[2] == code]
    # A default ACL can explicitly be empty. Presence comes from pg_default_acl,
    # not from aclexplode, which has no rows for an empty aclitem[].
    global_exists = any(k == 'default_acl' and int(v['catalog']['defaclrole']) == owner
                        and int(v['catalog']['defaclnamespace']) == 0
                        and v['catalog']['defaclobjtype'] == code
                        for (k, _), v in snapshot.records.items())
    entries = {}
    if not automatic_type and global_exists:
        rows = [(r[3], r[4], r[5], r[6]) for r in global_rows]
    else:
        rows = [(r[1], r[2], r[3], r[4]) for r in snapshot.builtin_acls if r[0] == code]
    if not automatic_type:
        rows += [(r[3], r[4], r[5], r[6]) for r in snapshot.default_acls
                 if int(r[0]) == owner and int(r[1]) == namespace and r[2] == code]
    for grantee, grantor, privilege, grantable in rows:
        key = (kind, oid, subid, int(grantee), int(grantor), privilege.lower())
        entries[key] = entries.get(key, False) or bool(grantable)
    return entries


def _grant_objects(node: Any, objects: dict[Any, Any]) -> list[Any]:
    kind = {'OBJECT_TABLE': 'table', 'OBJECT_SEQUENCE': 'sequence',
            'OBJECT_FUNCTION': 'function', 'OBJECT_PROCEDURE': 'function',
            'OBJECT_SCHEMA': 'schema', 'OBJECT_TYPE': 'type'}.get(node.objtype.name)
    if kind is None:
        _block('acl_target_unsupported')
    result = []
    for target in node.objects or ():
        if isinstance(target, ast.RangeVar):
            name = _relation(target)
        elif isinstance(target, ast.ObjectWithArgs):
            if target.args_unspecified:
                _block('acl_unspecified_signature')
            name = _qualified(target.objname) + '(' + ','.join(_sql(t) for t in target.objargs or ()) + ')'
        elif isinstance(target, ast.String):
            name = target.sval
        elif isinstance(target, tuple):
            name = _qualified(target)
        else:
            _block('acl_target_identity_unsupported')
        obj = objects.get((kind, name))
        if obj is None:
            _block('acl_target_missing')
        result.append((name, obj))
    return result


def _expected_acls(before: _Snapshot, after: _Snapshot, plan: Plan) -> dict[Any, bool]:
    expected = dict(before.acls)
    before_objects, after_objects = _object_acl_maps(before), _object_acl_maps(after)
    old_addresses = {(o[0], o[1], o[2]) for o in before_objects.values()}
    for name_key, obj in after_objects.items():
        if (obj[0], obj[1], obj[2]) not in old_addresses:
            automatic_type = obj[0] == 'type'
            expected.update(_initial_acl(before, obj, automatic_type=automatic_type))
    for operation in plan.pre_data + plan.post_data:
        if operation.kind != 'add_acl':
            continue
        node = plan.catalog_source[operation.key].node
        if not isinstance(node, ast.GrantStmt) or node.behavior.name != 'DROP_RESTRICT':
            _block('acl_delta_unsupported', operation.key)
        for name, obj in _grant_objects(node, after_objects):
            kind, oid, subid, owner, namespace = obj
            if node.privileges is None:
                privileges = [(r[3].lower(), ()) for r in before.builtin_acls if r[0] == _acl_code(kind)]
                privileges = list(dict.fromkeys(privileges))
            else:
                privileges = [(p.priv_name.lower(), p.cols or ()) for p in node.privileges]
            for privilege, columns in privileges:
                targets = [obj]
                if columns:
                    targets = []
                    for column in columns:
                        target = after_objects.get(('column', name + ':' + column.sval))
                        if target is None:
                            _block('acl_column_missing', operation.key)
                        targets.append(target)
                for target in targets:
                    acl_kind, target_oid, target_subid, _, _ = target
                    for role in node.grantees or ():
                        role_name = 'PUBLIC' if role.roletype.name == 'ROLESPEC_PUBLIC' else role.rolename
                        if role_name not in before.role_oids:
                            _block('acl_recipient_missing', operation.key)
                        grantee = before.role_oids[role_name]
                        # Superuser GRANT/REVOKE acts as the object owner. Source
                        # explicit grantors are unsupported, never silently lost.
                        if getattr(node, 'grantor', None) is not None:
                            _block('explicit_acl_grantor_unsupported', operation.key)
                        key = (acl_kind, target_oid, target_subid, grantee, owner, privilege)
                        if node.is_grant:
                            expected[key] = expected.get(key, False) or bool(node.grant_option)
                        elif node.grant_option:
                            if key in expected:
                                expected[key] = False
                        else:
                            expected.pop(key, None)
    return expected


def _verify_snapshots(before: _Snapshot, after: _Snapshot, plan: Plan) -> dict[str, Any]:
    entries = _planned_entries(plan)
    if before.transaction_identity != after.transaction_identity:
        _block('catalog_contract_transaction_changed')
    if before.owner != after.owner or before.role_oids != after.role_oids:
        _block('catalog_actor_or_role_set_changed')
    if before.default_acls != after.default_acls or before.builtin_acls != after.builtin_acls:
        # Query ordering is not semantic.
        if sorted(before.default_acls) != sorted(after.default_acls) or sorted(before.builtin_acls) != sorted(after.builtin_acls):
            _block('native_default_acl_changed')
    relations, by_oid = _relation_maps(after)
    old_relations, _ = _relation_maps(before)
    functions, old_functions = _proc_maps(after), _proc_maps(before)
    changed: set[tuple[str, str]] = set()
    added: set[tuple[str, str]] = set()
    new_tables: set[int] = set()
    new_indexes: set[int] = set()
    new_constraints: set[int] = set()
    new_foreign_keys: set[int] = set()
    constraint_indexes: dict[int, tuple[Any, Any]] = {}
    expected_constraint_nodes: dict[tuple[str, str], Any] = {}
    verified = collections.Counter()

    def allow_new(kind: str, oid: str) -> None:
        address = (kind, str(oid))
        if address in before.records:
            _block('new_catalog_object_reuses_baseline_identity', kind)
        if address not in after.records:
            _block('expected_catalog_record_missing', kind)
        added.add(address)

    # Verify exact function definitions and preserve immutable identity/ownership.
    for key, entry in entries.items():
        if entry.kind != 'function':
            continue
        item = functions.get(key)
        if item is None:
            _block('expected_function_missing', key)
        oid, row = item
        actual = _parsed(row['definition'], ast.CreateFunctionStmt)
        if _function_shape(actual) != _function_shape(entry.node):
            _block('source_function_definition_mismatch', key)
        address = ('proc', oid)
        if key in old_functions:
            old_oid, old = old_functions[key]
            if oid != old_oid:
                _block('existing_function_identity_changed', key)
            for property_name in ('oid', 'proowner', 'pronamespace', 'proname',
                                  'prorettype', 'proargtypes', 'prokind'):
                if old['catalog'].get(property_name) != row['catalog'].get(property_name):
                    _block('existing_function_identity_changed', key)
            changed.add(address)
        else:
            if row['owner'] != before.owner:
                _block('new_function_owner_mismatch', key)
            allow_new('proc', oid)
        verified['functions'] += 1

    for key, entry in entries.items():
        if entry.kind == 'table':
            name = _relation(entry.node.relation)
            item = relations.get(name)
            if item is None or name in old_relations:
                _block('new_table_presence_mismatch', key)
            oid, row = item
            _check_new_table(after, key, entry, oid, row)
            allow_new('relation', oid)
            new_tables.add(int(oid))
            for column in entry.node.tableElts or ():
                if isinstance(column, ast.Constraint):
                    if not column.conname or column.contype.name != 'CONSTR_CHECK':
                        _block('new_inline_constraint_unsupported', key)
                    expected_constraint_nodes[(name, column.conname)] = column
            verified['tables'] += 1
        elif entry.kind == 'constraint':
            expected_constraint_nodes[(_relation(entry.node.relation), entry.node.cmds[0].def_.conname)] = entry.node.cmds[0].def_

    constraint_pairs = {}
    for (kind, oid), row in after.records.items():
        if kind == 'constraint':
            pair = (by_oid.get(int(row['relation'])), row['name'])
            if pair in constraint_pairs:
                _block('duplicate_constraint_name')
            constraint_pairs[pair] = (oid, row)
    for pair, expected in expected_constraint_nodes.items():
        item = constraint_pairs.get(pair)
        if item is None:
            _block('new_constraint_missing', str(pair))
        oid, row = item
        actual = _constraint_node(row, by_oid)
        if _shape(expected) != _shape(actual):
            _block('source_constraint_definition_mismatch', str(pair))
        cat = row['catalog']
        if not cat['convalidated'] or int(cat['conparentid']) or not cat['conislocal']:
            _block('new_constraint_flags_mismatch', str(pair))
        allow_new('constraint', oid)
        new_constraints.add(int(oid))
        if cat['contype'] == 'f':
            new_foreign_keys.add(int(oid))
        elif cat['contype'] in ('p', 'u', 'x'):
            index_oid = int(cat['conindid'])
            if not index_oid:
                _block('constraint_index_missing', str(pair))
            if cat['contype'] not in {'p', 'u'}:
                _block('constraint_index_kind_unsupported')
            constraint_indexes[index_oid] = (cat, expected)
            new_indexes.add(index_oid)
        verified['constraints'] += 1

    for key, entry in entries.items():
        if entry.kind == 'index':
            wanted = entry.node.idxname
            name = _relation(entry.node.relation)
            candidates = [(oid, row) for (kind, oid), row in after.records.items()
                          if kind == 'index' and by_oid.get(int(row['relation'])) == name
                          and after.records.get(('relation', oid), {}).get('name') == wanted]
            if len(candidates) != 1:
                _block('new_index_presence_mismatch', key)
            oid, row = candidates[0]
            actual = _parsed(row['definition'], ast.IndexStmt)
            if _shape(actual) != _shape(entry.node):
                _block('source_index_definition_mismatch', key)
            new_indexes.add(int(oid))
            verified['indexes'] += 1
        elif entry.kind == 'trigger':
            name = _relation(entry.node.relation)
            matches = [(oid, row) for (kind, oid), row in after.records.items()
                       if kind == 'trigger' and by_oid.get(int(row['relation'])) == name
                       and row['name'] == entry.node.trigname]
            if len(matches) != 1:
                _block('new_trigger_presence_mismatch', key)
            oid, row = matches[0]
            if row['catalog']['tgisinternal'] or row['catalog']['tgenabled'] != 'O':
                _block('new_trigger_flags_mismatch', key)
            actual = _parsed(row['definition'], ast.CreateTrigStmt)
            if _shape(actual) != _shape(entry.node):
                _block('source_trigger_definition_mismatch', key)
            allow_new('trigger', oid)
            verified['triggers'] += 1

    for oid in new_indexes:
        row = after.records.get(('index', str(oid)))
        rel = after.records.get(('relation', str(oid)))
        if row is None or rel is None or rel['catalog']['relkind'] != 'i':
            _block('new_index_catalog_missing')
        if any(not row['catalog'].get(flag) for flag in ('indisvalid', 'indisready', 'indislive')):
            _block('new_index_not_valid_ready_live')
        if rel['owner'] != before.owner:
            _block('new_index_owner_mismatch')
        if oid in constraint_indexes:
            constraint, expected = constraint_indexes[oid]
            index = row['catalog']
            def vector(value):
                if isinstance(value, str):
                    return [int(item) for item in value.split()]
                return [int(item) for item in value or ()]
            keys = vector(constraint['conkey'])
            including = []
            for column in expected.including or ():
                matches = [r['catalog']['attnum'] for (kind, _), r in after.records.items()
                           if kind == 'column' and int(r['relation']) == int(constraint['conrelid'])
                           and r['name'] == column.sval and not r['catalog']['attisdropped']]
                if len(matches) != 1:
                    _block('constraint_index_include_column_mismatch')
                including.append(int(matches[0]))
            if (not index['indisunique'] or index['indisprimary'] != (constraint['contype'] == 'p')
                    or index['indisexclusion'] or index['indimmediate'] != (not constraint['condeferrable'])
                    or int(row['relation']) != int(constraint['conrelid'])
                    or vector(index['indkey']) != keys + including
                    or int(index['indnkeyatts']) != len(keys)
                    or int(index['indnatts']) != len(keys) + len(including)
                    or bool(index['indnullsnotdistinct']) != bool(expected.nulls_not_distinct)
                    or index['indexprs'] is not None or index['indpred'] is not None
                    or rel['am'] != (expected.access_method or 'btree')):
                _block('constraint_backing_index_mismatch')
            if expected.options or rel['catalog'].get('reloptions'):
                _block('constraint_index_options_unsupported')
        allow_new('index', str(oid))
        allow_new('relation', str(oid))

    # Verify FK-generated trigger closure. No arbitrary internal trigger is exempt.
    fk_actual = collections.defaultdict(collections.Counter)
    action_names = {'a': 'noaction', 'r': 'restrict', 'c': 'cascade',
                    'n': 'setnull', 'd': 'setdefault'}
    fk_expected = {}
    for fk_oid in new_foreign_keys:
        constraint = after.records[('constraint', str(fk_oid))]['catalog']
        child, parent = int(constraint['conrelid']), int(constraint['confrelid'])
        try:
            delete = 'RI_FKey_' + action_names[constraint['confdeltype']] + '_del'
            update = 'RI_FKey_' + action_names[constraint['confupdtype']] + '_upd'
        except KeyError:
            _block('foreign_key_action_unsupported')
        fk_expected[fk_oid] = collections.Counter({
            ('RI_FKey_check_ins', child): 1, ('RI_FKey_check_upd', child): 1,
            (delete, parent): 1, (update, parent): 1})
    for (kind, oid), row in after.records.items():
        if kind != 'trigger' or (kind, oid) in before.records:
            continue
        cat = row['catalog']
        fk_oid = int(cat.get('tgconstraint', 0))
        if cat['tgisinternal'] and fk_oid in new_foreign_keys:
            constraint = after.records[('constraint', str(fk_oid))]['catalog']
            function, relation = row['function_name'], int(row['relation'])
            if (function, relation) not in fk_expected[fk_oid]:
                _block('foreign_key_internal_trigger_mismatch')
            check = function.startswith('RI_FKey_check_')
            other_relation = int(constraint['confrelid'] if check else constraint['conrelid'])
            expected_type = 5 if function.endswith('_ins') else 9 if function.endswith('_del') else 17
            deferred = bool(constraint['condeferrable']) and (check or '_noaction_' in function)
            initially_deferred = bool(constraint['condeferred']) and (check or '_noaction_' in function)
            if (cat['tgenabled'] != 'O' or row['function_schema'] != 'pg_catalog'
                    or int(cat['tgconstrrelid']) != other_relation
                    or int(cat['tgtype']) != expected_type
                    or bool(cat['tgdeferrable']) != deferred
                    or bool(cat['tginitdeferred']) != initially_deferred
                    or int(cat['tgnargs']) != 0 or cat['tgqual'] is not None
                    or cat.get('tgoldtable') is not None or cat.get('tgnewtable') is not None
                    or int(cat.get('tgparentid', 0))):
                _block('foreign_key_internal_trigger_mismatch')
            allow_new('trigger', oid)
            fk_actual[fk_oid][(function, relation)] += 1
    if any(fk_actual[oid] != fk_expected[oid] for oid in new_foreign_keys):
        _block('foreign_key_internal_trigger_closure_incomplete')

    # Auto-created columns/defaults/row types are allowed only for exact new tables
    # or verified indexes. All other additions remain unexpected below.
    new_types = set()
    for table_oid in new_tables:
        table = after.records[('relation', str(table_oid))]['catalog']
        row_type_oid = int(table['reltype'])
        row_type = after.records.get(('type', str(row_type_oid)))
        if (row_type is None or row_type['catalog']['typtype'] != 'c'
                or int(row_type['catalog']['typrelid']) != table_oid or row_type['owner'] != before.owner):
            _block('new_table_rowtype_mismatch')
        new_types.add(row_type_oid)
        array_oid = int(row_type['catalog']['typarray'])
        array_type = after.records.get(('type', str(array_oid)))
        if (array_type is None or int(array_type['catalog']['typelem']) != row_type_oid
                or array_type['catalog']['typtype'] != 'b' or array_type['owner'] != before.owner):
            _block('new_table_arraytype_mismatch')
        new_types.add(array_oid)
    for (kind, oid), row in after.records.items():
        if (kind, oid) in before.records:
            continue
        if kind == 'column' and int(row['relation']) in new_tables | new_indexes:
            allow_new(kind, oid)
        elif kind == 'default' and int(row['relation']) in new_tables:
            allow_new(kind, oid)
        elif kind == 'type' and int(oid) in new_types:
            allow_new(kind, oid)

    # RLS is explicit and monotonic; missing/extra flag changes are rejected.
    expected_rls = {}
    for oid in new_tables:
        expected_rls[str(oid)] = {'relrowsecurity': False, 'relforcerowsecurity': False}
    for key, entry in entries.items():
        if entry.kind != 'rls':
            continue
        name = _relation(entry.node.relation)
        item = relations.get(name)
        if item is None:
            _block('rls_relation_missing', key)
        oid, row = item
        subtype = entry.node.cmds[0].subtype.name
        if subtype not in {'AT_EnableRowSecurity', 'AT_ForceRowSecurity'}:
            _block('rls_delta_not_monotonic', key)
        prop = 'relrowsecurity' if subtype == 'AT_EnableRowSecurity' else 'relforcerowsecurity'
        expected_rls.setdefault(oid, {})[prop] = True
        if ('relation', oid) in before.records:
            changed.add(('relation', oid))
        verified['rls'] += 1
    for oid, flags in expected_rls.items():
        current = after.records[('relation', oid)]
        for prop, expected in flags.items():
            if current['catalog'][prop] != expected:
                _block('rls_expected_flag_mismatch')
        if ('relation', oid) in before.records:
            old = before.records[('relation', oid)]
            adjusted = json.loads(json.dumps(old))
            adjusted['catalog'].update(flags)
            if adjusted != current:
                _block('unexpected_existing_relation_delta')

    # Dependency changes are allowed only on exact-definition-verified functions
    # or newly verified objects. Every dependency of Native overlays stays fixed.
    allowed_dependency_owners = {address for address in added | changed if address[0] != 'depend'}
    allowed_removed_dependencies = set()
    for address, row in after.records.items():
        if address[0] == 'depend':
            owner_address = (row['object_kind'], str(row['object_oid']))
            if owner_address in allowed_dependency_owners:
                if address not in before.records:
                    added.add(address)
                elif owner_address in changed:
                    changed.add(address)
    for address, row in before.records.items():
        if address[0] == 'depend' and (row['object_kind'], str(row['object_oid'])) in changed:
            if address not in after.records:
                allowed_removed_dependencies.add(address)

    # Every old record survives unchanged unless a definition-specific adapter
    # above verified its exact expected mutation. Native overlays are not exempt.
    for address, row in before.records.items():
        if address not in after.records:
            if address in allowed_removed_dependencies:
                continue
            _block('baseline_catalog_record_disappeared', str(address))
        if address not in changed and row != after.records[address]:
            _block('unexpected_baseline_catalog_delta', str(address))
    for address in after.records.keys() - before.records.keys():
        if address not in added:
            _block('unexpected_catalog_addition', str(address))
    expected_acls = _expected_acls(before, after, plan)
    if expected_acls != after.acls:
        _block('exact_acl_delta_mismatch')
    return {'state': 'verified', 'method': 'typed-pg-catalog-baseline-exact-delta-v1',
            'verified_delta': dict(verified), 'baseline_catalog_sha256': before.digest(),
            'actual_catalog_sha256': after.digest(), 'baseline_records': len(before.records),
            'actual_records': len(after.records), 'native_preserved': True,
            'acl_entries': len(after.acls), 'raw_catalog_persisted': False}


def verify_catalog(db: Any, plan: Plan, contract: CatalogContract) -> dict[str, Any]:
    """Verify after all pre/data/post/sequence phases, before unconditional rollback."""
    if not isinstance(contract, CatalogContract) or contract.plan_sha256 != plan.metadata()['plan_sha256']:
        _block('catalog_contract_plan_binding_mismatch')
    try:
        return _verify_snapshots(contract.baseline, _snapshot(db), plan)
    except CatalogBlocked:
        raise
    except Exception:
        _block('typed_catalog_verifier_internal_failure')
