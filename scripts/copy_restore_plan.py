#!/usr/bin/env python3
"""Offline, fail-closed APP schema delta compiler. No connections or SQL persistence.

pglast 8.x is required. The caller must independently verify dump provenance,
callback fences, transaction/rollback guards, data scope, and runtime isolation.
A returned plan is not authorization to execute it. SQL exists only in Operation.sql.
"""
from __future__ import annotations

import collections
import hashlib
import json
from dataclasses import dataclass, field
from typing import Any

from pglast import ast, parse_sql
from pglast.stream import RawStream

APP_SCHEMAS = frozenset({'public', 'private', 'referral_private', 'drizzle'})
PROTECTED_FUNCTIONS = frozenset({
    'invoke_bepaid_webhook_realtime_queue', 'invoke_instagram_monitor_worker',
    'invoke_process_scheduled_broadcasts', 'invoke_referral_redemption_worker',
    'invoke_sales_runtime_worker', 'invoke_telegram_daily_summary',
    'notify_admins_on_ticket_message', 'trigger_card_verification',
})
EXCLUDED_RECIPIENTS = frozenset({'sandbox_exec', 'sandbox_exec_hdjgkjceownmmnrqqtuz'})
NATIVE_RECIPIENTS = frozenset({'anon', 'authenticated', 'service_role', 'postgres',
    'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin',
    'dashboard_user', 'authenticator', 'PUBLIC'})
DUMP_SETTINGS = frozenset({'statement_timeout', 'lock_timeout',
    'idle_in_transaction_session_timeout', 'transaction_timeout', 'client_encoding',
    'standard_conforming_strings', 'check_function_bodies', 'xmloption',
    'client_min_messages', 'row_security', 'default_tablespace',
    'default_table_access_method'})


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _sql(node: Any) -> str:
    return RawStream()(node)


def _clone(node: Any) -> Any:
    # pglast AST deepcopy multiplies Python recursion depth on SQL-standard
    # function bodies. Parser/deparser roundtrip preserves the canonical tree
    # without weakening classification or changing the process recursion limit.
    return parse_sql(_sql(node))[0].stmt


def _stable(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _stable(v) for k, v in value.items()
                if k not in {'location', 'list_start', 'list_end'} and not k.endswith('_location')}
    if isinstance(value, (tuple, list)):
        return [_stable(x) for x in value]
    return value


def _shape(node: Any) -> str:
    return json.dumps(_stable(node() if isinstance(node, ast.Node) else node),
                      sort_keys=True, separators=(',', ':'))


def _column_shape(column: Any) -> str:
    payload = column()
    # PostgreSQL 17/18 pg_dump may print DEFAULT/NOT NULL clauses in different
    # orders. Only these independent, singleton column properties are unordered;
    # expression operands, function args, enum labels and CHECKs remain ordered.
    constraints = column.constraints or ()
    singleton_kinds = {'CONSTR_DEFAULT', 'CONSTR_NOTNULL', 'CONSTR_NULL',
                       'CONSTR_IDENTITY', 'CONSTR_GENERATED'}
    kinds = [constraint.contype.name for constraint in constraints]
    seen = set()
    for kind in kinds:
        if kind in singleton_kinds and kind in seen:
            raise _Blocked('duplicate_column_property')
        seen.add(kind)
    if {'CONSTR_NULL', 'CONSTR_NOTNULL'} <= seen:
        raise _Blocked('conflicting_column_nullability')
    if len(seen & {'CONSTR_DEFAULT', 'CONSTR_IDENTITY', 'CONSTR_GENERATED'}) > 1:
        raise _Blocked('conflicting_column_generation')
    if set(kinds) <= singleton_kinds:
        payload['constraints'] = sorted(payload['constraints'] or [],
            key=lambda item: json.dumps(_stable(item), sort_keys=True))
    return _shape(payload)


def _names(items: Any) -> str:
    return '.'.join(x.sval for x in items)


def _relation(node: Any) -> str:
    schema = node.schemaname
    if schema not in APP_SCHEMAS:
        raise _Blocked('relation_outside_app')
    return schema + '.' + node.relname


def _qualified(items: Any) -> str:
    name = _names(items)
    if len(items) != 2 or items[0].sval not in APP_SCHEMAS:
        raise _Blocked('object_outside_app')
    return name


def _protected(name: str) -> bool:
    return name.startswith('public.') and name.split('.', 1)[1] in PROTECTED_FUNCTIONS


class _Blocked(Exception):
    pass


class PlanBlocked(ValueError):
    """Safe structured blocker. Never includes SQL, parser errors or function bodies."""
    def __init__(self, findings: list[dict[str, Any]]):
        self.findings = tuple(findings)
        super().__init__('schema_plan_blocked')

    def metadata(self) -> dict[str, Any]:
        return {'state': 'blocked', 'findings': list(self.findings), 'executable': False}


@dataclass(frozen=True, repr=False)
class Operation:
    kind: str
    key: str
    sql: str = field(repr=False)
    before_hash: str | None = None
    after_hash: str | None = None

    @property
    def executable_sql(self) -> str:
        return self.sql

    def metadata(self) -> dict[str, Any]:
        return {k: getattr(self, k) for k in ('kind', 'key', 'before_hash', 'after_hash')}


@dataclass(repr=False)
class Plan:
    pre_data: list[Operation]
    post_data: list[Operation]
    preserved: list[dict[str, Any]]
    excluded: list[dict[str, Any]]
    input_fingerprints: dict[str, str]
    coverage: dict[str, Any]
    catalog_source: dict[str, Any] = field(default_factory=dict, repr=False)
    catalog_native: dict[str, Any] = field(default_factory=dict, repr=False)

    def metadata(self) -> dict[str, Any]:
        result = {'state': 'compiled', 'method': 'pglast-ast-canonical-catalog-sha256-v2',
                  'pre_data': [x.metadata() for x in self.pre_data],
                  'post_data': [x.metadata() for x in self.post_data],
                  'preserved': self.preserved, 'excluded': self.excluded,
                  'inputs': self.input_fingerprints, 'coverage': self.coverage,
                  'raw_sql_in_metadata': False, 'database_validation_performed': False,
                  'required_session_contract': ['transactional_rollback_guard',
                      'check_function_bodies_off', 'empty_search_path',
                      'native_callback_overlay_independently_verified',
                      'data_and_auth_sequence_scope_verified_by_caller']}
        result['plan_sha256'] = _hash(json.dumps(result, sort_keys=True))
        return result


@dataclass(repr=False)
class _Entry:
    kind: str
    key: str
    node: Any
    canonical: str
    compatibility: str | None = None

    @property
    def digest(self) -> str:
        return _hash(self.canonical)


def _function(node: Any) -> tuple[str, str]:
    name = _qualified(node.funcname)
    params = node.parameters or ()
    inputs = [p for p in params if p.mode.name not in {'FUNC_PARAM_OUT', 'FUNC_PARAM_TABLE'}]
    signature = ','.join(_sql(p.argType) + ':' + p.mode.name for p in inputs)
    # Input/output names matter to CREATE OR REPLACE PostgreSQL compatibility.
    compatibility = _shape({'parameters': [_stable(p()) for p in params],
                            'return': _stable(node.returnType()) if node.returnType else None,
                            'procedure': node.is_procedure})
    # Defaults may be changed safely, but avoid guessing compatibility for them.
    return name + '(' + signature + ')', compatibility


def _grant_entries(node: Any) -> tuple[list[_Entry], list[dict[str, Any]]]:
    entries, excluded = [], []
    action = node.action if isinstance(node, ast.AlterDefaultPrivilegesStmt) else node
    if action.targtype.name not in {'ACL_TARGET_OBJECT', 'ACL_TARGET_DEFAULTS'}:
        raise _Blocked('grant_target_unsupported')
    if action.behavior.name != 'DROP_RESTRICT':
        raise _Blocked('grant_cascade_forbidden')
    allowed_privs = {'select', 'insert', 'update', 'delete', 'truncate', 'references',
                     'trigger', 'execute', 'usage', 'create', 'maintain'}
    for privilege in action.privileges or ():
        if privilege.priv_name.lower() not in allowed_privs:
            raise _Blocked('grant_privilege_unsupported')
        if privilege.cols and (action.objtype.name != 'OBJECT_TABLE'
                or privilege.priv_name.lower() not in {'select', 'insert', 'update', 'references'}
                or any(not isinstance(col, ast.String) for col in privilege.cols)):
            raise _Blocked('grant_column_privilege_unsupported')
    if action.objtype.name not in {'OBJECT_TABLE', 'OBJECT_SEQUENCE', 'OBJECT_FUNCTION',
                                   'OBJECT_PROCEDURE', 'OBJECT_SCHEMA', 'OBJECT_TYPE'}:
        raise _Blocked('grant_object_unsupported')
    protected = False
    if not isinstance(node, ast.AlterDefaultPrivilegesStmt):
        for obj in action.objects or ():
            if isinstance(obj, ast.RangeVar):
                _relation(obj)
            elif isinstance(obj, ast.ObjectWithArgs):
                protected |= _protected(_qualified(obj.objname))
            elif isinstance(obj, ast.String):
                if obj.sval not in APP_SCHEMAS:
                    raise _Blocked('grant_schema_outside_app')
            elif isinstance(obj, tuple):
                _qualified(obj)
            else:
                raise _Blocked('grant_object_identity_unsupported')
    for recipient in action.grantees or ():
        role = 'PUBLIC' if recipient.roletype.name == 'ROLESPEC_PUBLIC' else recipient.rolename
        if role in EXCLUDED_RECIPIENTS:
            excluded.append({'kind': 'grant', 'reason': 'reviewed_source_platform_recipient',
                             'fingerprint': _hash(_sql(node))})
            continue
        if role not in NATIVE_RECIPIENTS:
            raise _Blocked('grant_unknown_recipient')
        clone = _clone(node)
        target = clone.action if isinstance(clone, ast.AlterDefaultPrivilegesStmt) else clone
        target.grantees = (recipient,)
        canonical = _sql(clone)
        kind = 'default_acl' if isinstance(node, ast.AlterDefaultPrivilegesStmt) else 'acl'
        if protected:
            kind = 'protected_acl'
        # Privileges are independent statements. Opposite GRANT/REVOKE remain distinct.
        entries.append(_Entry(kind, kind + ':' + _hash(canonical), clone, canonical))
    return entries, excluded


def _catalog(raw: bytes, side: str) -> tuple[dict[str, _Entry], list[dict[str, Any]]]:
    excluded: list[dict[str, Any]] = []
    try:
        lines = raw.decode('utf-8').splitlines()
        for line in lines:
            if line.startswith('\\') and not (line.startswith('\\restrict ') or line.startswith('\\unrestrict ')):
                raise _Blocked('psql_command_forbidden')
        parsed = parse_sql('\n'.join(x for x in lines if not x.startswith('\\')))
    except _Blocked:
        raise
    except Exception:
        raise _Blocked('sql_parse_failed') from None
    catalog: dict[str, _Entry] = {}
    def add(entry: _Entry) -> None:
        if entry.key in catalog:
            raise _Blocked('duplicate_object_identity')
        catalog[entry.key] = entry
    for ordinal, raw_stmt in enumerate(parsed):
        n = raw_stmt.stmt
        tag = type(n).__name__
        try:
            canonical = _sql(n)
            if isinstance(n, ast.VariableSetStmt):
                if n.name not in DUMP_SETTINGS or n.kind.name != 'VAR_SET_VALUE' or n.is_local:
                    raise _Blocked('dump_setting_forbidden')
                excluded.append({'kind': tag, 'reason': 'dump_session_setting', 'fingerprint': _hash(canonical)})
                continue
            if isinstance(n, ast.SelectStmt):
                expected = parse_sql("SELECT pg_catalog.set_config('search_path', '', false)")[0].stmt
                if _shape(n) != _shape(expected):
                    raise _Blocked('select_execution_forbidden')
                excluded.append({'kind': tag, 'reason': 'dump_empty_search_path', 'fingerprint': _hash(canonical)})
                continue
            if isinstance(n, ast.CommentStmt):
                excluded.append({'kind': tag, 'reason': 'nonfunctional_comment', 'fingerprint': _hash(canonical)})
                continue
            if isinstance(n, ast.AlterPublicationStmt):
                excluded.append({'kind': tag, 'reason': 'preserve_native_realtime_source_excluded', 'fingerprint': _hash(canonical)})
                continue
            if isinstance(n, (ast.GrantStmt, ast.AlterDefaultPrivilegesStmt)):
                entries, omitted = _grant_entries(n)
                excluded.extend(omitted)
                for entry in entries:
                    add(entry)
                continue
            compatibility = None
            if isinstance(n, ast.CreateSchemaStmt):
                if n.schemaname not in APP_SCHEMAS or n.authrole or n.schemaElts:
                    raise _Blocked('schema_definition_unsupported')
                kind, key = 'schema', n.schemaname
            elif isinstance(n, ast.CreateStmt):
                kind, key = 'table', _relation(n.relation)
                if n.relation.relpersistence != 'p' or n.oncommit.name != 'ONCOMMIT_NOOP':
                    raise _Blocked('table_lifetime_unsupported')
                if n.inhRelations or n.partbound or n.partspec or n.ofTypename or n.options or n.tablespacename:
                    raise _Blocked('table_feature_unsupported')
                columns, checks = {}, []
                for col in n.tableElts or ():
                    if isinstance(col, ast.ColumnDef):
                        if col.colname in columns:
                            raise _Blocked('duplicate_column_identity')
                        if any(c.contype.name == 'CONSTR_FOREIGN' for c in col.constraints or ()):
                            raise _Blocked('inline_foreign_key_requires_explicit_plan')
                        columns[col.colname] = _column_shape(col)
                    elif isinstance(col, ast.Constraint) and col.contype.name == 'CONSTR_CHECK':
                        checks.append(_shape(col))
                    else:
                        raise _Blocked('inline_table_constraint_requires_explicit_plan')
                # Preserve all named column properties and checks, ignore ordinal only.
                compatibility = json.dumps({'columns': columns, 'checks': sorted(checks)}, sort_keys=True)
            elif isinstance(n, ast.CreateEnumStmt):
                kind, key = 'enum', _qualified(n.typeName)
            elif isinstance(n, ast.CreateFunctionStmt):
                kind = 'function'
                key, compatibility = _function(n)
                n = _clone(n)
                n.replace = False
                canonical = _sql(n)
            elif isinstance(n, ast.CreateSeqStmt):
                kind, key = 'sequence', _relation(n.sequence)
            elif isinstance(n, ast.AlterSeqStmt):
                if any(option.defname != 'owned_by' for option in n.options or ()):
                    raise _Blocked('sequence_alter_execution_forbidden')
                for option in n.options or ():
                    names = option.arg
                    if len(names) != 3 or names[0].sval not in APP_SCHEMAS:
                        raise _Blocked('sequence_owner_outside_app')
                kind, key = 'sequence_alter', _relation(n.sequence)
            elif isinstance(n, ast.IndexStmt):
                if n.concurrent or n.whereClause and n.unique and n.nulls_not_distinct:
                    raise _Blocked('index_feature_requires_review')
                kind, key = 'index', _relation(n.relation) + ':' + str(n.idxname)
            elif isinstance(n, ast.CreatePolicyStmt):
                kind, key = 'policy', _relation(n.table) + ':' + n.policy_name
            elif isinstance(n, ast.CreateTrigStmt):
                if n.replace:
                    raise _Blocked('trigger_replace_forbidden')
                kind, key = 'trigger', _relation(n.relation) + ':' + n.trigname
            elif isinstance(n, ast.ViewStmt):
                if n.replace:
                    raise _Blocked('view_replace_requires_review')
                kind, key = 'view', _relation(n.view)
            elif isinstance(n, ast.AlterTableStmt):
                relation = _relation(n.relation)
                if len(n.cmds or ()) != 1:
                    raise _Blocked('multi_alter_requires_review')
                cmd = n.cmds[0]
                subtype = cmd.subtype.name
                if subtype == 'AT_AddConstraint':
                    if not cmd.def_.conname:
                        raise _Blocked('unnamed_constraint')
                    kind, key = 'constraint', relation + ':' + cmd.def_.conname
                elif subtype == 'AT_ColumnDefault':
                    kind, key = 'default', relation + ':' + cmd.name
                elif subtype in {'AT_EnableRowSecurity', 'AT_ForceRowSecurity',
                                  'AT_DisableRowSecurity', 'AT_NoForceRowSecurity'}:
                    kind, key = 'rls', relation + ':' + ('force' if 'Force' in subtype else 'enable')
                elif subtype in {'AT_DisableTrig', 'AT_EnableTrig'}:
                    if not cmd.name or cmd.name.lower() in {'all', 'user'}:
                        raise _Blocked('broad_trigger_state_change_forbidden')
                    kind, key = 'trigger_state', relation + ':' + cmd.name
                elif subtype == 'AT_ReplicaIdentity':
                    # Standalone pg_dump table metadata, never a data operation.
                    kind, key = 'replica_identity', relation
                elif subtype == 'AT_AddIdentity':
                    kind, key = 'identity', relation + ':' + cmd.name
                else:
                    raise _Blocked('alter_table_unsupported')
            else:
                raise _Blocked('statement_unsupported')
            add(_Entry(kind, kind + ':' + key, n, canonical, compatibility))
        except _Blocked as error:
            raise PlanBlocked([{'side': side, 'ordinal': ordinal, 'kind': tag,
                                'code': str(error)}]) from None
        except Exception:
            raise PlanBlocked([{'side': side, 'ordinal': ordinal, 'kind': tag,
                                'code': 'ast_classification_failed'}]) from None
    return catalog, excluded


def table_compatibility_diagnostics(source_compatibility: str,
                                    native_compatibility: str) -> dict[str, Any]:
    """Return only AST paths/counts/hash identities for a table drift review.

    No values, SQL, defaults, expressions or constraint names are returned.
    Named checks are paired by their identity, not their serialized sort order.
    This is diagnostic only and never changes the compilation decision.
    """
    def paths(left: Any, right: Any, path: str = '$') -> list[str]:
        if type(left) is not type(right):
            return [path + ':type']
        if isinstance(left, dict):
            result = []
            for key in sorted(left.keys() | right.keys()):
                if key not in left or key not in right:
                    result.append(path + '.' + key + ':presence')
                else:
                    result.extend(paths(left[key], right[key], path + '.' + key))
            return result
        if isinstance(left, list):
            result = [path + ':length'] if len(left) != len(right) else []
            for index, (a, b) in enumerate(zip(left, right)):
                result.extend(paths(a, b, path + '[' + str(index) + ']'))
            return result
        return [] if left == right else [path]

    try:
        left, right = json.loads(source_compatibility), json.loads(native_compatibility)
        column_diffs = []
        for name in sorted(left['columns'].keys() | right['columns'].keys()):
            a, b = left['columns'].get(name), right['columns'].get(name)
            if a != b:
                column_diffs.append({'identity_sha256': _hash(name),
                    'paths': paths(json.loads(a) if a is not None else None,
                                   json.loads(b) if b is not None else None)})

        def checks(items: list[str]) -> dict[str, Any]:
            result = {}
            for ordinal, item in enumerate(items):
                parsed = json.loads(item)
                name = parsed.get('conname')
                identity = 'name:' + name if name is not None else 'anonymous:' + str(ordinal)
                if identity in result:
                    raise _Blocked('duplicate_check_identity')
                result[identity] = parsed
            return result
        a_checks, b_checks = checks(left['checks']), checks(right['checks'])
        check_diffs = []
        for identity in sorted(a_checks.keys() | b_checks.keys()):
            a, b = a_checks.get(identity), b_checks.get(identity)
            if a != b:
                check_diffs.append({'identity_sha256': _hash(identity),
                    'paths': paths(a, b),
                    'source_shape_sha256': _hash(_shape(a)) if a is not None else None,
                    'native_shape_sha256': _hash(_shape(b)) if b is not None else None})
        return {'source_column_count': len(left['columns']),
                'native_column_count': len(right['columns']),
                'source_check_count': len(left['checks']),
                'native_check_count': len(right['checks']),
                'column_diffs': column_diffs, 'check_diffs': check_diffs}
    except Exception:
        raise PlanBlocked([{'code': 'table_diagnostic_input_invalid'}]) from None


def _catalog_fingerprint(catalog: dict[str, _Entry], excluded: list[dict[str, Any]]) -> str:
    # pg_dump client comments and randomized psql restrict tokens are transport
    # provenance, not database state. Actual COMMENT ON and classified exclusions
    # remain represented by their canonical statement hashes.
    objects = [(key, entry.digest) for key, entry in sorted(catalog.items())]
    exclusions = sorted(json.dumps(item, sort_keys=True, separators=(',', ':'))
                        for item in excluded)
    return _hash(json.dumps({'objects': objects, 'excluded': exclusions},
                           sort_keys=True, separators=(',', ':')))


def compile_plan(source_sql: bytes, native_sql: bytes) -> Plan:
    """Compile an additive APP delta; unsupported/drifting objects block all SQL.

    Existing Native-only objects are always preserved. FK validation is deferred
    until post_data; no data statement is accepted. Existing constraint validity
    and native callback fence integrity require the caller's independent checks.
    """
    try:
        source, source_excluded = _catalog(source_sql, 'source')
        native, native_excluded = _catalog(native_sql, 'native')
    except _Blocked as error:
        raise PlanBlocked([{'code': str(error)}]) from None
    pre, post, preserved, findings = [], [], [], []
    for key, entry in source.items():
        current = native.get(key)
        same = current is not None and current.canonical == entry.canonical
        name = _names(entry.node.funcname) if entry.kind == 'function' else ''
        if entry.kind == 'protected_acl' or (entry.kind == 'function' and _protected(name)):
            if entry.kind == 'function' and current is None:
                findings.append({'key': key, 'code': 'protected_native_function_missing'})
            else:
                preserved.append({'key': key, 'reason': 'native_callback_overlay',
                                  'source_hash': entry.digest,
                                  'native_hash': current.digest if current else None})
            continue
        if entry.kind == 'default_acl':
            if not same:
                findings.append({'key': key, 'code': 'native_default_acl_subset_mismatch'})
            else:
                preserved.append({'key': key, 'reason': 'native_default_acl_equal', 'native_hash': current.digest})
            continue
        if entry.kind == 'table' and current:
            if entry.compatibility != current.compatibility:
                findings.append({'key': key, 'code': 'existing_columns_drift'})
            elif not same:
                # All table-level properties other than column ordinal must match.
                a, b = _clone(entry.node), _clone(current.node)
                a.tableElts = b.tableElts = ()
                if _shape(a) != _shape(b):
                    findings.append({'key': key, 'code': 'existing_table_properties_drift'})
                else:
                    preserved.append({'key': key, 'reason': 'column_ordinal_or_clause_order_only', 'native_hash': current.digest})
            if same:
                preserved.append({'key': key, 'reason': 'canonical_equal', 'native_hash': current.digest})
            continue
        if same:
            preserved.append({'key': key, 'reason': 'canonical_equal', 'native_hash': current.digest})
            continue
        if current:
            if entry.kind != 'function' or entry.compatibility != current.compatibility:
                findings.append({'key': key, 'code': 'existing_object_drift',
                                 'kind': entry.kind, 'before_hash': current.digest,
                                 'after_hash': entry.digest})
                continue
            replacement = _clone(entry.node)
            replacement.replace = True
            pre.append(Operation('replace_function', key, _sql(replacement) + ';', current.digest, entry.digest))
            continue
        if entry.kind == 'rls' and entry.node.cmds[0].subtype.name in {'AT_DisableRowSecurity', 'AT_NoForceRowSecurity'}:
            findings.append({'key': key, 'code': 'rls_weakening_forbidden'})
            continue
        sql = entry.canonical + ';'
        if entry.kind == 'constraint' and entry.node.cmds[0].def_.contype.name == 'CONSTR_FOREIGN':
            delayed = _clone(entry.node)
            delayed.cmds[0].def_.skip_validation = True
            delayed.cmds[0].def_.initially_valid = False
            pre.append(Operation('add_fk_not_valid', key, _sql(delayed) + ';', None, entry.digest))
            validation = _clone(entry.node)
            cmd = validation.cmds[0]
            from pglast.enums import AlterTableType
            cmd.subtype = AlterTableType.AT_ValidateConstraint
            cmd.name = cmd.def_.conname
            cmd.def_ = None
            post.append(Operation('validate_fk', key, _sql(validation) + ';', None, entry.digest))
        else:
            # Unique/PK constraints and their indexes must precede new FK DDL.
            # Preserve pg_dump dependency order; behavioral objects follow data.
            target = post if entry.kind in {'trigger', 'trigger_state', 'policy', 'acl', 'rls'} else pre
            target.append(Operation('add_' + entry.kind, key, sql, None, entry.digest))
    # Native extras, including ingress RPC/live-writer and copy_* helpers, untouched.
    for key, entry in native.items():
        if key not in source:
            if entry.kind in {'default', 'identity'}:
                table_key = 'table:' + key.split(':', 1)[1].rsplit(':', 1)[0]
                if table_key in source:
                    findings.append({'key': key, 'code': 'native_only_column_semantics_drift'})
                    continue
            preserved.append({'key': key, 'reason': 'native_only', 'native_hash': entry.digest})
    if findings:
        raise PlanBlocked(findings)
    return Plan(pre, post, preserved, source_excluded + native_excluded,
                {'source_catalog_sha256': _catalog_fingerprint(source, source_excluded),
                 'native_catalog_sha256': _catalog_fingerprint(native, native_excluded)},
                {'source_objects': dict(collections.Counter(e.kind for e in source.values())),
                 'native_objects': dict(collections.Counter(e.kind for e in native.values())),
                 'schemas': sorted(APP_SCHEMAS), 'data_rows_verified': False,
                 'auth_schema_included': False}, source, native)
