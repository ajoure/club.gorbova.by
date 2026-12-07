#!/usr/bin/env python3
"""Read-only Native expression binding proof; no Source SQL execution/connections.

The caller owns its guarded connection/Tx and full relation allowlist. Raw server
node trees, Datum bytes, procedure bodies and catalog values stay in RAM. Unknown
nodes/fields, bindings or extension support block the proof, never reduce scope.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
import re
from types import MappingProxyType
from typing import Any

LOW_OID_LIMIT = 16384
CUSTOM_ROOTS = frozenset({'public.crm_pipeline_automation_conditions_valid',
                         'public.sms_funnel_needs_telegram'})
MAX_TREE = 2 * 1024 * 1024
MAX_TOKENS = 200000
MAX_DEPTH = 256
MAX_DATUM = 262144

# Exact PostgreSQL pg_proc.dat SQL wrappers; no general LANGUAGE sql exception.
_SQL_WRAPPERS = {
 2003: ('textanycat',(25,2776),'86612dd4718b16f4bad402dbb129188f7aca6d50b99b423d4f15af8e0fb8247c'),
 2004: ('anytextcat',(2776,25),'400ee890a2574c90cd2d912f454baa865615fbae1d6baa9b9231c4726d134530'),
}


def _sha(value: str | bytes) -> str:
    return hashlib.sha256(value.encode() if isinstance(value, str) else value).hexdigest()


class BindingBlocked(ValueError):
    def __init__(self, code: str, *, counts=None, diagnostics=None):
        self.code, self.counts = code, dict(counts or {})
        self.diagnostics = dict(diagnostics or {})
        super().__init__('native_expression_bindings_blocked')

    def metadata(self):
        return {'state': 'blocked', 'verified': False, 'code': self.code,
                'counts': self.counts, 'diagnostics': self.diagnostics}


def _blocked(code, **diagnostics):
    raise BindingBlocked(code, diagnostics=diagnostics)


@dataclass(frozen=True, repr=False)
class BindingManifest:
    archive_sha256: str
    review_sha256: str
    enums: dict[str, tuple[str, ...]] = field(repr=False)
    custom: dict[str, dict[str, Any]] = field(repr=False)
    calls: frozenset[str]
    operators: frozenset[str]
    body_calls: frozenset[str]
    auth_enum_review_sha256: str | None = None

    def metadata(self):
        enums = json.dumps(dict(self.enums), sort_keys=True, separators=(',', ':'))
        return {'archive_sha256': self.archive_sha256, 'review_evidence_sha256': self.review_sha256,
                'enum_manifest_sha256': _sha(enums), 'enum_count': len(self.enums),
                'custom_root_count': len(self.custom),
                'auth_enum_review_sha256': self.auth_enum_review_sha256}


def make_manifest(review_receipt_bytes: bytes, enum_types: dict[str, Any],
                  archive_sha256: str, auth_enum_receipt_bytes: bytes | None = None) -> BindingManifest:
    try:
        review = json.loads(review_receipt_bytes)
        if not re.fullmatch('[a-f0-9]{64}', archive_sha256) or review['archive_sha256'] != archive_sha256:
            _blocked('source_archive_review_binding_mismatch')
        if review['scope'] != '418_APP_tables_only' or review['source_SQL_or_rows_persisted'] is not False:
            _blocked('expression_review_scope_invalid')
        enums = {}
        if len(enum_types) != 14:
            _blocked('exact_source_enum_manifest_required')
        for name, labels in enum_types.items():
            if (not isinstance(name, str) or name.split('.', 1)[0] not in {'public', 'private', 'referral_private', 'drizzle'}
                    or not isinstance(labels, (list, tuple)) or not labels
                    or any(not isinstance(x, str) for x in labels) or len(set(labels)) != len(labels)):
                _blocked('source_enum_manifest_invalid')
            enums[name] = tuple(labels)
        auth_review_sha = None
        if auth_enum_receipt_bytes is not None:
            auth = json.loads(auth_enum_receipt_bytes)
            extra = auth['source_auth_enums']
            if (auth['state'] != 'PASS_Source_Native_auth_enum_manifest'
                    or extra != auth['native_auth_enums'] or len(extra) != 9
                    or any(not name.startswith('auth.') for name in extra)
                    or any(not isinstance(labels, list) or not labels or len(set(labels)) != len(labels)
                           or any(not isinstance(label, str) for label in labels) for labels in extra.values())):
                _blocked('auth_enum_review_invalid')
            enums.update({name: tuple(labels) for name, labels in extra.items()})
            auth_review_sha = _sha(auth_enum_receipt_bytes)
        custom = {item['identity']: item for item in review['functions'] if item['identity'] in CUSTOM_ROOTS}
        if custom.keys() != CUSTOM_ROOTS:
            _blocked('both_reviewed_custom_roots_required')
        for item in custom.values():
            if (item['classification'] != 'reachable_CHECK_pure_syntax_binding_pending'
                    or item['unparsed'] != 0 or item['security_definer'] is not False
                    or item['volatility'] != 'immutable' or item['return_type'] != 'boolean'
                    or item['language'] not in {'sql', 'plpgsql'}
                    or not re.fullmatch('[a-f0-9]{64}', item['body_sha256'])):
                _blocked('custom_root_review_incomplete')
        calls = set()
        for family in ('CONSTR_CHECK', 'CONSTR_GENERATED', 'INDEX'):
            calls.update(review['expression_calls'][family])
        # Defaults are excluded only because the parent separately proves exact
        # explicit COPY column coverage, including all Native/Auth columns.
        if review['default_columns_missing_from_explicit_COPY']:
            _blocked('default_invocation_review_incomplete')
        body_calls = {name for item in custom.values() for name in item['calls']}
        custom = {name: MappingProxyType({'body_sha256': item['body_sha256'],
                  'language': item['language'], 'arg_types': tuple(item['arg_types'])})
                  for name, item in custom.items()}
        return BindingManifest(archive_sha256, _sha(review_receipt_bytes), MappingProxyType(enums), MappingProxyType(custom),
            frozenset(name.removeprefix('pg_catalog.') for name in calls),
            frozenset(review['executable_operator_names']), frozenset(body_calls), auth_review_sha)
    except BindingBlocked:
        raise
    except Exception:
        _blocked('binding_manifest_invalid')


@dataclass(frozen=True, repr=False)
class Node:
    tag: str
    fields: dict[str, Any]


@dataclass(frozen=True, repr=False)
class Sequence:
    prefix: str | None
    items: tuple[Any, ...]


@dataclass(frozen=True, repr=False)
class Datum:
    length: int
    data: bytes = field(repr=False)


# Explicit server-expression grammar, not arbitrary s-expressions/Query nodes.
_FIELDS = {
 'VAR': 'varno varattno vartype vartypmod varcollid varlevelsup varnosyn varattnosyn varnullingrels varreturningtype location',
 'CONST': 'consttype consttypmod constcollid constlen constbyval constisnull location constvalue',
 'PARAM': 'paramkind paramid paramtype paramtypmod paramcollid location',
 'FUNCEXPR': 'funcid funcresulttype funcretset funcvariadic funcformat funccollid inputcollid args location',
 'NAMEDARGEXPR': 'arg name argnumber location',
 'OPEXPR': 'opno opfuncid opresulttype opretset opcollid inputcollid args location',
 'DISTINCTEXPR': 'opno opfuncid opresulttype opretset opcollid inputcollid args location',
 'NULLIFEXPR': 'opno opfuncid opresulttype opretset opcollid inputcollid args location',
 'SCALARARRAYOPEXPR': 'opno opfuncid hashfuncid negfuncid useOr inputcollid args location',
 'BOOLEXPR': 'boolop args location',
 'NULLTEST': 'arg nulltesttype argisrow location',
 'BOOLEANTEST': 'arg booltesttype location',
 'RELABELTYPE': 'arg resulttype resulttypmod resultcollid relabelformat location',
 'COERCEVIAIO': 'arg resulttype resultcollid coerceformat location',
 'ARRAYCOERCEEXPR': 'arg elemexpr resulttype resulttypmod resultcollid coerceformat location',
 'COLLATEEXPR': 'arg collOid location',
 'CASEEXPR': 'casetype casecollid arg args defresult location',
 'CASEWHEN': 'expr result location',
 'CASETESTEXPR': 'typeId typeMod collation',
 'ARRAYEXPR': 'array_typeid array_collid element_typeid elements multidims location',
 'ROWEXPR': 'args row_typeid row_format colnames location',
 'ROWCOMPAREEXPR': 'rctype opnos opfamilies inputcollids largs rargs',
 'COALESCEEXPR': 'coalescetype coalescecollid args location',
 'MINMAXEXPR': 'minmaxtype minmaxcollid inputcollid op args location',
 'SQLVALUEFUNCTION': 'op type typmod location',
 'FIELDSELECT': 'arg fieldnum resulttype resulttypmod resultcollid',
 'SUBSCRIPTINGREF': 'refcontainertype refelemtype refrestype reftypmod refcollid refupperindexpr reflowerindexpr refexpr refassgnexpr',
 'AGGREF': 'aggfnoid aggtype aggcollid inputcollid aggtranstype aggargtypes aggdirectargs args aggorder aggdistinct aggfilter aggstar aggvariadic aggkind agglevelsup aggsplit aggno aggtransno location',
 'WINDOWFUNC': 'winfnoid wintype wincollid inputcollid args aggfilter winref winstar winagg location',
 'TARGETENTRY': 'expr resno resname ressortgroupref resorigtbl resorigcol resjunk',
 'SORTGROUPCLAUSE': 'tleSortGroupRef eqop sortop nulls_first hashable',
}
_FIELDS = {tag: frozenset(names.split()) for tag, names in _FIELDS.items()}
_REQUIRED = {'VAR': {'vartype'}, 'CONST': {'consttype','constlen','constbyval','constisnull','constvalue'},
             'FUNCEXPR': {'funcid','funcresulttype','funcformat'},
             'OPEXPR': {'opno','opfuncid','opresulttype'},
             'SCALARARRAYOPEXPR': {'opno','opfuncid'}, 'COERCEVIAIO': {'arg','resulttype'}}
_TYPE_FIELDS = frozenset('vartype consttype paramtype funcresulttype opresulttype resulttype casetype typeId array_typeid element_typeid row_typeid coalescetype minmaxtype refcontainertype refelemtype refrestype aggtype aggtranstype wintype'.split())
_COLLATION_FIELDS = frozenset('varcollid constcollid paramcollid funccollid inputcollid opcollid resultcollid collOid casecollid collation array_collid coalescecollid minmaxcollid refcollid aggcollid wincollid'.split())
_FUNCTION_FIELDS = frozenset({'funcid','aggfnoid','winfnoid','opfuncid','hashfuncid','negfuncid'})
_OPERATOR_FIELDS = frozenset({'opno','eqop','sortop'})


class TreeParser:
    def __init__(self, text: str):
        if not isinstance(text, str) or len(text.encode()) > MAX_TREE:
            _blocked('native_tree_size_invalid')
        self.text, self.pos, self.tokens, self.nodes = text, 0, 0, 0

    def token(self):
        n = len(self.text)
        while self.pos < n and self.text[self.pos].isspace(): self.pos += 1
        if self.pos >= n: return None
        self.tokens += 1
        if self.tokens > MAX_TOKENS: _blocked('native_tree_token_limit')
        char = self.text[self.pos]
        if char in '{}()[]:':
            self.pos += 1
            return char
        if self.text.startswith('<>', self.pos):
            self.pos += 2
            return '<>'
        value = []
        quoted = char == '"'
        if quoted: self.pos += 1
        while self.pos < n:
            char = self.text[self.pos]
            if quoted and char == '"':
                self.pos += 1
                return ''.join(value)
            if not quoted and (char.isspace() or char in '{}()[]:'):
                break
            if char == '\\':
                self.pos += 1
                if self.pos >= n: _blocked('native_tree_escape_invalid')
                char = self.text[self.pos]
            value.append(char)
            self.pos += 1
        if quoted or not value: _blocked('native_tree_token_invalid')
        return ''.join(value)

    def peek(self):
        pos, tokens = self.pos, self.tokens
        value = self.token()
        self.pos, self.tokens = pos, tokens
        return value

    def value(self, depth=0):
        if depth > MAX_DEPTH: _blocked('native_tree_depth_limit')
        token = self.token()
        if token is None: _blocked('native_tree_truncated')
        if token == '<>': return None
        if token == '{':
            tag = self.token()
            if tag not in _FIELDS:
                _blocked('native_node_tag_unsupported', node_tag_sha256=_sha(str(tag)))
            fields = {}
            while self.peek() != '}':
                if self.token() != ':': _blocked('native_node_field_marker_invalid')
                name = self.token()
                if name not in _FIELDS[tag] or name in fields:
                    _blocked('native_node_field_unsupported', node_tag_sha256=_sha(tag), field_sha256=_sha(str(name)))
                if tag == 'CONST' and name == 'constvalue' and self.peek() != '<>':
                    length = self.value(depth + 1)
                    if type(length) is not int or length < 0 or length > MAX_DATUM or self.token() != '[':
                        _blocked('native_datum_shape_invalid')
                    data = []
                    while self.peek() != ']':
                        item = self.value(depth + 1)
                        if type(item) is not int or not -128 <= item <= 255 or len(data) >= MAX_DATUM:
                            _blocked('native_datum_bytes_invalid')
                        data.append(item & 255)
                    self.token()
                    fields[name] = Datum(length, bytes(data))
                else:
                    fields[name] = self.value(depth + 1)
            self.token()
            if not _REQUIRED.get(tag, set()) <= fields.keys():
                _blocked('native_required_field_missing', node_tag_sha256=_sha(tag))
            self.nodes += 1
            return Node(tag, fields)
        if token == '(':
            prefix = self.token() if self.peek() in {'i','o','b'} else None
            values = []
            while self.peek() != ')': values.append(self.value(depth + 1))
            self.token()
            return Sequence(prefix, tuple(values))
        if token in {'}',')','[',']',':'}: _blocked('native_tree_delimiter_invalid')
        if token in {'true','false'}: return token == 'true'
        if re.fullmatch('-?[0-9]+', token): return int(token)
        return token

    def parse(self):
        result = self.value()
        if self.token() is not None: _blocked('native_tree_trailing_tokens')
        return result


def parse_tree(text):
    return TreeParser(text).parse()


def _oid(value, *, optional=True):
    if type(value) is not int or not 0 <= value <= 0xffffffff or (not optional and value == 0):
        _blocked('native_oid_invalid')
    return value


def _walk(value):
    if isinstance(value, Node):
        yield value
        for field in value.fields.values(): yield from _walk(field)
    elif isinstance(value, Sequence):
        for field in value.items: yield from _walk(field)


def _fetch(db, query, params=()):
    try:
        with db.cursor() as cursor:
            cursor.execute(query, params)
            return cursor.fetchall()
    except BindingBlocked:
        raise
    except Exception as error:
        state = getattr(error, 'sqlstate', None)
        if not isinstance(state, str) or not re.fullmatch('[A-Z0-9]{5}', state): state = None
        raise BindingBlocked('native_binding_catalog_query_failed', diagnostics={
            'query_sha256': _sha(query), 'sqlstate': state,
            'exception_class': type(error).__name__}) from None

SEARCH_PATH_SQL = "SELECT pg_catalog.current_setting('search_path')"
CONTEXT_SQL = """SELECT pg_catalog.current_setting('search_path'),pg_catalog.pg_my_temp_schema(),
EXISTS(SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace=pg_catalog.pg_my_temp_schema()) OR
EXISTS(SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace=pg_catalog.pg_my_temp_schema())"""

RELATIONS_SQL = """WITH wanted AS (SELECT * FROM ROWS FROM (pg_catalog.unnest(%s::text[]),pg_catalog.unnest(%s::text[])) AS w(schema_name,table_name))
SELECT w.schema_name,w.table_name,c.oid,c.relkind FROM wanted w
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=w.schema_name
LEFT JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=w.table_name"""
TREES_SQL = """SELECT 'check',c.oid::text,c.conbin::text FROM pg_catalog.pg_constraint c WHERE c.conrelid=ANY(%s::oid[]) AND c.contype='c'
UNION ALL SELECT 'generated',a.attrelid::text||':'||a.attnum,d.adbin::text
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=ANY(%s::oid[]) AND a.attgenerated<>''
UNION ALL SELECT 'index_expression',i.indexrelid::text,i.indexprs::text FROM pg_catalog.pg_index i WHERE i.indrelid=ANY(%s::oid[]) AND i.indexprs IS NOT NULL
UNION ALL SELECT 'index_predicate',i.indexrelid::text,i.indpred::text FROM pg_catalog.pg_index i WHERE i.indrelid=ANY(%s::oid[]) AND i.indpred IS NOT NULL"""
ROUTINE_SQL = """SELECT p.oid,n.nspname,p.proname,l.oid,l.lanname,p.prosrc,p.probin,p.provolatile,p.prosecdef,p.prorettype,p.proretset,p.proargtypes::oid[],p.proconfig,p.prokind,p.prosqlbody IS NOT NULL,
EXISTS(SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid WHERE d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' AND e.extname='pg_trgm' AND e.extnamespace=p.pronamespace),p.prosupport::oid,p.protrftypes::oid[]
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.oid=%s::oid"""
TYPE_SQL = """SELECT t.oid,n.nspname,t.typname,t.typtype,t.typelem,t.typbasetype,t.typarray,t.typcollation,t.typisdefined,t.typinput::oid,t.typoutput::oid,t.typreceive::oid,t.typsend::oid,t.typmodin::oid,t.typmodout::oid,t.typsubscript::oid,
(SELECT pg_catalog.array_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid=t.oid),t.typcategory
FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE t.oid=%s::oid"""
OPERATOR_SQL = """SELECT o.oid,n.nspname,o.oprname,o.oprcode::oid,o.oprleft,o.oprright,o.oprresult,
EXISTS(SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid WHERE d.classid='pg_catalog.pg_operator'::regclass AND d.objid=o.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' AND e.extname='pg_trgm' AND e.extnamespace=o.oprnamespace)
FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid=o.oprnamespace WHERE o.oid=%s::oid"""
INDEX_SQL = """SELECT i.indexrelid,i.indclass::oid[],i.indcollation::oid[],am.oid,am.amname,am.amhandler::oid,i.indnkeyatts
FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid JOIN pg_catalog.pg_am am ON am.oid=c.relam WHERE i.indrelid=ANY(%s::oid[])"""
OPCLASS_SQL = """SELECT o.oid,n.nspname,o.opcname,o.opcfamily,o.opcintype,o.opckeytype,o.opcmethod,
EXISTS(SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid WHERE d.classid='pg_catalog.pg_opclass'::regclass AND d.objid=o.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' AND e.extname='pg_trgm' AND e.extnamespace=o.opcnamespace)
FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid=o.opcnamespace WHERE o.oid=%s::oid"""
FAMILY_SQL = """SELECT o.oid,n.nspname,o.opfname,o.opfmethod,
EXISTS(SELECT 1 FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid WHERE d.classid='pg_catalog.pg_opfamily'::regclass AND d.objid=o.oid AND d.refclassid='pg_catalog.pg_extension'::regclass AND d.deptype='e' AND e.extname='pg_trgm' AND e.extnamespace=o.opfnamespace)
FROM pg_catalog.pg_opfamily o JOIN pg_catalog.pg_namespace n ON n.oid=o.opfnamespace WHERE o.oid=%s::oid"""


class _Verifier:
    def __init__(self, db, manifest):
        self.db, self.manifest = db, manifest
        self.counts = {'relations': 0, 'trees': 0, 'nodes': 0, 'check': 0, 'generated': 0,
            'index_expression': 0, 'index_predicate': 0, 'indexes': 0,
            'routines': 0, 'operators': 0, 'types': 0, 'collations': 0,
            'opclasses': 0, 'families': 0, 'textsearch_configs': 0}
        self.routines, self.types, self.operators = {}, {}, {}
        self.verified_types, self.verified_collations = set(), set()
        self.verified_families, self.verified_classes, self.configs = set(), set(), set()
        self.class_methods, self.family_methods, self.am_verified, self.default_dispatch = {}, {}, set(), set()
        self.bindings = []
        self.support_verified, self.support_stack = set(), set()

    def one(self, query, params, code):
        rows = _fetch(self.db, query, params)
        if len(rows) != 1: _blocked(code)
        return rows[0]

    def routine(self, oid, *, direct=False, extension=False, cast=False):
        oid = _oid(int(oid), optional=False)
        if oid not in self.routines:
            self.routines[oid] = self.one(ROUTINE_SQL, (oid,), 'routine_oid_missing')
            self.counts['routines'] += 1
        row = self.routines[oid]
        (_, schema, name, lang_oid, language, body, library, volatility, definer,
         returns, retset, args, config, kind, sql_body, trgm, support, transforms) = row
        builtin = oid < LOW_OID_LIMIT and schema == 'pg_catalog' and language in {'internal','c'} and int(lang_oid) in {12,13}
        ext = extension and bool(trgm) and language == 'c' and library == '$libdir/pg_trgm'
        identity = schema + '.' + name
        if identity in self.manifest.custom:
            expected = self.manifest.custom[identity]
            expected_args = {'jsonb': 3802, 'uuid': 2950}
            if (kind != 'f' or volatility != 'i' or definer or int(returns) != 16 or retset
                    or language != expected['language'] or sql_body or int(support) or transforms
                    or list(map(int, args)) != [expected_args[t] for t in expected['arg_types']]
                    or _sha(body) != expected['body_sha256']):
                _blocked('custom_root_definition_binding_mismatch', identity_sha256=_sha(identity))
            paths = [item.split('=',1)[1] for item in config or () if item.startswith('search_path=')]
            if len(paths) != 1 or len(config or ()) != 1:
                _blocked('custom_root_search_path_unproven', identity_sha256=_sha(identity))
            path = paths[0].strip()
            if path not in {'','""'}:
                first = path.split(',',1)[0].strip().strip('"')
                if first != 'pg_catalog':
                    _blocked('custom_root_search_path_unproven', identity_sha256=_sha(identity))
            if not direct:
                _blocked('custom_root_not_allowed_as_support_routine')
        elif oid in _SQL_WRAPPERS:
            self.sql_wrapper(oid,row)
        elif not (builtin or ext):
            _blocked('routine_not_builtin_or_reviewed', identity_sha256=_sha(identity), routine_oid_sha256=_sha(str(oid)))
        if direct and identity not in self.manifest.custom and not cast and name not in self.manifest.calls:
            _blocked('direct_builtin_call_not_reviewed', identity_sha256=_sha(identity))
        if oid not in self.support_verified:
            if oid in self.support_stack: _blocked('routine_support_cycle_unproven')
            self.support_stack.add(oid)
            if int(support): self.routine(int(support),extension=extension)
            self.support_stack.remove(oid); self.support_verified.add(oid)
        self.bindings.append(('routine', oid, schema, name, _sha(body or ''), library, language,int(support)))
        return row

    def sql_wrapper(self, oid, row):
        name,args,body_sha = _SQL_WRAPPERS[oid]
        if (row[1]!='pg_catalog' or row[2]!=name or int(row[3])!=14 or row[4]!='sql'
                or _sha(row[5])!=body_sha or row[6] is not None or row[7]!='s'
                or row[8] or int(row[9])!=25 or row[10] or tuple(map(int,row[11]))!=args
                or row[12] or row[13]!='f' or row[14] or int(row[16]) or row[17]):
            _blocked('builtin_sql_wrapper_contract_mismatch',routine_oid_sha256=_sha(str(oid)))
        flags=self.one("SELECT proisstrict,proleakproof,proparallel,provariadic::oid,pronargdefaults,proargdefaults IS NULL,proargnames IS NULL,proargmodes IS NULL,proallargtypes IS NULL FROM pg_catalog.pg_proc WHERE oid=%s::oid",(oid,),'sql_wrapper_flags_missing')
        if tuple(flags)!=(True,False,'s',0,0,True,True,True,True):
            _blocked('builtin_sql_wrapper_flags_mismatch')
        inner=self.one("SELECT o.oid FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid=o.oprnamespace WHERE n.nspname='pg_catalog' AND o.oprname='||' AND o.oprleft=25 AND o.oprright=25",(),'textcat_operator_missing')
        operation=self.operator(int(inner[0]),expected_function=1258)
        if operation[2]!='||' or tuple(map(int,operation[4:7]))!=(25,25,25):
            _blocked('builtin_sql_wrapper_textcat_binding_mismatch')
        self.type(25)
        self.bindings.append(('sql_wrapper',oid,name,body_sha))

    def type(self, oid):
        oid = _oid(int(oid), optional=False)
        if oid in self.verified_types: return self.types[oid]
        if oid in self.types: _blocked('recursive_type_binding_unproven')
        row = self.one(TYPE_SQL, (oid,), 'type_oid_missing')
        self.types[oid] = row
        (_, schema, name, kind, element, base, array, collation, defined,
         input_fn, output_fn, receive_fn, send_fn, modin, modout, subscript, labels, category) = row
        identity = schema + '.' + name
        builtin = oid < LOW_OID_LIMIT and schema == 'pg_catalog'
        enum = kind == 'e' and identity in self.manifest.enums and tuple(labels or ()) == self.manifest.enums[identity]
        enum_array = False
        if not builtin and not enum and kind == 'b' and int(element):
            enum_row = self.type(int(element))
            enum_array = (enum_row[3] == 'e' and enum_row[1] + '.' + enum_row[2] in self.manifest.enums
                and int(enum_row[6]) == oid and enum_row[1] == schema and category == 'A')
        if not int(input_fn) or not int(output_fn): _blocked('type_io_handler_missing')
        if not defined or not (builtin or enum or enum_array):
            _blocked('type_binding_not_reviewed', type_identity_sha256=_sha(identity), type_oid_sha256=_sha(str(oid)))
        for function in (input_fn, output_fn, receive_fn, send_fn, modin, modout, subscript):
            if int(function): self.routine(int(function))
        if int(base): self.type(int(base))
        if int(element) and not enum_array: self.type(int(element))
        if int(collation): self.collation(int(collation))
        if kind in {'r','m'}:
            ranges = _fetch(self.db, "SELECT rngsubtype,rngcollation,rngcanonical::oid,rngsubdiff::oid FROM pg_catalog.pg_range WHERE rngtypid=%s::oid OR rngmultitypid=%s::oid", (oid,oid))
            if len(ranges) != 1: _blocked('range_type_binding_unproven')
            subtype, coll, canonical, diff = ranges[0]
            self.type(int(subtype))
            if int(coll): self.collation(int(coll))
            for function in (canonical, diff):
                if int(function): self.routine(int(function))
        self.verified_types.add(oid)
        # Enum/array generic operators can dispatch through typecache support
        # rather than an explicit opfuncid. Prove the element/default classes.
        if enum: self.default_classes(oid)
        if int(element): self.default_classes(int(element))
        self.counts['types'] += 1
        self.bindings.append(('type',oid,schema,name,tuple(labels or ()),tuple(map(int,row[9:16]))))
        return row

    def collation(self, oid):
        oid = _oid(int(oid))
        if not oid or oid in self.verified_collations: return
        row = self.one("SELECT c.oid,n.nspname,c.collname FROM pg_catalog.pg_collation c JOIN pg_catalog.pg_namespace n ON n.oid=c.collnamespace WHERE c.oid=%s::oid", (oid,), 'collation_oid_missing')
        if oid >= LOW_OID_LIMIT or row[1] != 'pg_catalog':
            _blocked('collation_not_builtin', collation_identity_sha256=_sha(row[1]+'.'+row[2]))
        self.verified_collations.add(oid)
        self.counts['collations'] += 1
        self.bindings.append(('collation',) + tuple(row))

    def operator(self, oid, *, expression=False, extension=False, expected_function=0):
        oid = _oid(int(oid), optional=False)
        if oid not in self.operators:
            self.operators[oid] = self.one(OPERATOR_SQL, (oid,), 'operator_oid_missing')
            self.counts['operators'] += 1
        row = self.operators[oid]
        _, schema, name, function, left, right, result, trgm = row
        builtin = oid < LOW_OID_LIMIT and schema == 'pg_catalog'
        if not builtin and not (extension and trgm):
            _blocked('operator_not_builtin', operator_identity_sha256=_sha(schema+'.'+name))
        if expression and name not in self.manifest.operators:
            _blocked('expression_operator_not_reviewed', operator_identity_sha256=_sha(schema+'.'+name))
        if int(expected_function) and int(function) != int(expected_function):
            _blocked('operator_function_binding_mismatch')
        implementation=self.routine(int(function), extension=extension)
        expected_args=tuple(int(typ) for typ in (left,right) if int(typ))
        if tuple(map(int,implementation[11]))!=expected_args or int(implementation[9])!=int(result) or implementation[10]:
            _blocked('operator_signature_binding_mismatch')
        for typ in (left,right,result):
            if int(typ): self.type(int(typ))
        self.bindings.append(('operator',oid,schema,name,int(function)))
        return row

    def family(self, oid, *, method=None):
        oid = _oid(int(oid), optional=False)
        if oid in self.verified_families:
            if method is not None and int(method) != self.family_methods[oid]: _blocked('opfamily_access_method_mismatch')
            return
        row = self.one(FAMILY_SQL, (oid,), 'opfamily_oid_missing')
        _, schema, name, actual_method, trgm = row
        builtin = oid < LOW_OID_LIMIT and schema == 'pg_catalog'
        if not builtin and not trgm: _blocked('opfamily_not_builtin_or_pg_trgm', identity_sha256=_sha(schema+'.'+name))
        if method is not None and int(actual_method) != int(method): _blocked('opfamily_access_method_mismatch')
        # Mark while expanding: polymorphic support routines can revisit types,
        # but every recorded member below is still individually checked.
        self.access_method(int(actual_method))
        self.verified_families.add(oid)
        self.family_methods[oid] = int(actual_method)
        procedures = _fetch(self.db, 'SELECT amproclefttype,amprocrighttype,amproc::oid FROM pg_catalog.pg_amproc WHERE amprocfamily=%s::oid', (oid,))
        if not procedures: _blocked('opfamily_support_procedures_missing')
        for left,right,function in procedures:
            self.type(int(left)); self.type(int(right)); self.routine(int(function), extension=bool(trgm))
        operators = _fetch(self.db, 'SELECT amoplefttype,amoprighttype,amopopr FROM pg_catalog.pg_amop WHERE amopfamily=%s::oid', (oid,))
        if not operators: _blocked('opfamily_operators_missing')
        for left,right,operator in operators:
            self.type(int(left)); self.type(int(right)); self.operator(int(operator), extension=bool(trgm))
        self.counts['families'] += 1
        self.bindings.append(('family',oid,schema,name,int(actual_method),bool(trgm)))

    def opclass(self, oid, method=None):
        oid = _oid(int(oid), optional=False)
        if oid in self.verified_classes:
            if method is not None and int(method) != self.class_methods[oid]: _blocked('opclass_access_method_mismatch')
            return
        row = self.one(OPCLASS_SQL, (oid,), 'opclass_oid_missing')
        _, schema, name, family, input_type, key_type, actual_method, trgm = row
        if not (oid < LOW_OID_LIMIT and schema == 'pg_catalog') and not trgm:
            _blocked('opclass_not_builtin_or_pg_trgm', identity_sha256=_sha(schema+'.'+name))
        if method is not None and int(actual_method) != int(method): _blocked('opclass_access_method_mismatch')
        self.type(int(input_type))
        if int(key_type): self.type(int(key_type))
        self.family(int(family), method=int(actual_method))
        self.verified_classes.add(oid)
        self.class_methods[oid] = int(actual_method)
        self.counts['opclasses'] += 1
        self.bindings.append(('opclass',oid,schema,name,int(family)))

    def access_method(self, oid):
        if oid in self.am_verified: return
        row = self.one('SELECT amname,amhandler::oid FROM pg_catalog.pg_am WHERE oid=%s::oid',(oid,),'access_method_missing')
        if oid >= LOW_OID_LIMIT: _blocked('access_method_not_builtin')
        self.routine(int(row[1]))
        self.am_verified.add(oid)

    def default_class(self, typ, am, required=True):
        row = self.type(typ)
        query = "SELECT o.oid,o.opcmethod FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_am a ON a.oid=o.opcmethod WHERE a.amname=%s AND o.opcdefault AND o.opcintype=%s::oid"
        matches = _fetch(self.db,query,(am,typ))
        if not matches:
            fallback = 3500 if row[3]=='e' else 2277 if int(row[4]) else None
            if fallback is not None: matches = _fetch(self.db,query,(am,fallback))
        if len(matches) != 1:
            if not matches and not required: return
            _blocked('implicit_comparison_binding_unproven',type_oid_sha256=_sha(str(typ)))
        self.opclass(int(matches[0][0]),int(matches[0][1]))

    def default_classes(self, typ):
        if typ in self.default_dispatch: return
        self.default_dispatch.add(typ)
        # A concrete custom default class must not be bypassed in favour of the
        # builtin anyenum/anyarray fallback. Both comparison and hashing matter.
        for method in ('btree','hash'): self.default_class(typ,method,required=True)

    def comparison(self, typ):
        self.default_class(int(typ),'btree',required=True)

    def config(self, node):
        fields = node.fields
        datum = fields.get('constvalue')
        if fields.get('constisnull') or fields.get('constbyval') is not True or fields.get('constlen') != 4 or not isinstance(datum, Datum) or datum.length != 4 or len(datum.data) != 8:
            _blocked('regconfig_datum_unproven')
        # outDatum is native-endian Datum-width. Prove a unique builtin OID
        # candidate, rather than assume the server's machine byte order.
        candidates = sorted({int.from_bytes(datum.data, order) for order in ('little','big')} - {0})
        candidates = [value for value in candidates if value <= 0xffffffff]
        rows = _fetch(self.db, "SELECT c.oid,n.nspname,c.cfgname,c.cfgparser FROM pg_catalog.pg_ts_config c JOIN pg_catalog.pg_namespace n ON n.oid=c.cfgnamespace WHERE c.oid=ANY(%s::oid[])", (candidates,))
        rows = [r for r in rows if int(r[0]) < LOW_OID_LIMIT and r[1] == 'pg_catalog']
        if len(rows) != 1: _blocked('regconfig_not_unique_builtin')
        oid, namespace, name, parser = rows[0]
        if int(oid) in self.configs: return
        p = self.one("SELECT p.oid,n.nspname,p.prsstart::oid,p.prstoken::oid,p.prsend::oid,p.prsheadline::oid,p.prslextype::oid FROM pg_catalog.pg_ts_parser p JOIN pg_catalog.pg_namespace n ON n.oid=p.prsnamespace WHERE p.oid=%s::oid", (parser,), 'textsearch_parser_missing')
        if int(p[0]) >= LOW_OID_LIMIT or p[1] != 'pg_catalog': _blocked('textsearch_parser_not_builtin')
        for function in p[2:]:
            if int(function): self.routine(int(function))
        dictionaries = _fetch(self.db, "SELECT DISTINCT d.oid,n.nspname,d.dicttemplate,t.oid,tn.nspname,t.tmplinit::oid,t.tmpllexize::oid FROM pg_catalog.pg_ts_config_map m JOIN pg_catalog.pg_ts_dict d ON d.oid=m.mapdict JOIN pg_catalog.pg_namespace n ON n.oid=d.dictnamespace JOIN pg_catalog.pg_ts_template t ON t.oid=d.dicttemplate JOIN pg_catalog.pg_namespace tn ON tn.oid=t.tmplnamespace WHERE m.mapcfg=%s::oid", (oid,))
        if not dictionaries: _blocked('textsearch_dictionary_mapping_empty')
        for dictionary in dictionaries:
            if int(dictionary[0]) >= LOW_OID_LIMIT or dictionary[1] != 'pg_catalog' or int(dictionary[3]) >= LOW_OID_LIMIT or dictionary[4] != 'pg_catalog':
                _blocked('textsearch_dictionary_or_template_not_builtin')
            for function in dictionary[5:]:
                if int(function): self.routine(int(function))
        self.configs.add(int(oid)); self.counts['textsearch_configs'] += 1
        self.bindings.append(('regconfig',int(oid),namespace,name,int(parser),[tuple(row) for row in dictionaries]))

    def expression(self, root):
        for node in _walk(root):
            self.counts['nodes'] += 1
            fields = node.fields
            for key, value in fields.items():
                if key in _TYPE_FIELDS:
                    if int(_oid(value)): self.type(value)
                elif key in _COLLATION_FIELDS:
                    self.collation(_oid(value))
                elif key in _OPERATOR_FIELDS:
                    if _oid(value): self.operator(value, expression=True, expected_function=fields.get('opfuncid',0) if key=='opno' else 0)
                elif key in _FUNCTION_FIELDS and key != 'funcid':
                    if _oid(value): self.routine(value)
            if node.tag in {'VAR','PARAM'} and (node.tag == 'PARAM' or fields.get('varlevelsup',0) != 0):
                _blocked('unbound_expression_context')
            if node.tag == 'FUNCEXPR':
                cast = fields['funcformat'] in {1,2}
                routine = self.routine(fields['funcid'], direct=True, cast=cast)
                args = fields.get('args')
                if args is not None and not isinstance(args, Sequence): _blocked('function_arguments_invalid')
                if routine[2] == 'to_tsvector':
                    if list(map(int,routine[11])) != [3734,25] or args is None or not args.items or not isinstance(args.items[0], Node) or args.items[0].tag != 'CONST' or args.items[0].fields['consttype'] != 3734:
                        _blocked('textsearch_configuration_not_explicit_constant')
                if cast:
                    # No arbitrary builtin FUNCEXPR may bypass the direct-call
                    # whitelist by masquerading as a cast: bind pg_cast too.
                    if args is None or not args.items or not isinstance(args.items[0], Node): _blocked('cast_source_type_unproven')
                    source = expression_type(args.items[0]); target = fields['funcresulttype']
                    rows = _fetch(self.db, "SELECT castfunc FROM pg_catalog.pg_cast WHERE castsource=%s::oid AND casttarget=%s::oid AND castmethod='f'", (source,target))
                    typmod = source == target and routine[2] == self.type(target)[2] and len(args.items) in {2,3}
                    if not typmod and (len(rows) != 1 or int(rows[0][0]) != fields['funcid']): _blocked('cast_function_binding_unproven')
            if node.tag == 'CONST':
                value = fields['constvalue']
                if fields['constisnull']:
                    if value is not None: _blocked('null_constant_has_datum')
                elif not isinstance(value, Datum): _blocked('constant_datum_missing')
                elif fields['constbyval']:
                    if fields['constlen'] not in {1,2,4,8} or value.length != fields['constlen'] or len(value.data) != 8:
                        _blocked('byvalue_datum_shape_invalid')
                elif value.length != len(value.data): _blocked('byreference_datum_shape_invalid')
                if fields['consttype'] == 3734: self.config(node)
            if node.tag == 'MINMAXEXPR': self.comparison(fields['minmaxtype'])
            if node.tag == 'SQLVALUEFUNCTION': self.type(_oid(fields['type'],optional=False))
            for list_key, handler in (('opnos',lambda oid:self.operator(oid,expression=True)),
                                      ('opfamilies',lambda oid:self.family(oid)),
                                      ('inputcollids',self.collation),('aggargtypes',self.type)):
                value = fields.get(list_key)
                if value is not None:
                    if not isinstance(value, Sequence) or value.prefix not in {'o','i'}: _blocked('oid_list_invalid')
                    for oid in value.items: handler(_oid(oid,optional=False))


def expression_type(node):
    fields = node.fields
    for key in ('vartype','consttype','paramtype','funcresulttype','opresulttype','resulttype',
                'casetype','typeId','array_typeid','row_typeid','coalescetype','minmaxtype','refrestype','aggtype','wintype'):
        if key in fields: return _oid(fields[key], optional=False)
    if node.tag in {'BOOLEXPR','NULLTEST','BOOLEANTEST','SCALARARRAYOPEXPR','ROWCOMPAREEXPR'}: return 16
    _blocked('expression_result_type_unproven', node_tag_sha256=_sha(node.tag))


def verify_bindings(db, relations, manifest):
    """Read-only proof for exact caller-supplied APP/Auth/QA relation scope."""
    verifier = None
    try:
        if not isinstance(manifest, BindingManifest): _blocked('reviewed_binding_manifest_required')
        if not isinstance(relations,(list,tuple,set,frozenset)) or not relations: _blocked('relation_scope_required')
        normalized = []
        for relation in relations:
            if not isinstance(relation,(list,tuple)) or len(relation)!=2 or not all(isinstance(s,str) and s for s in relation): _blocked('relation_identity_invalid')
            schema,name = relation
            if schema not in {'public','private','referral_private','drizzle','auth','copy_preview'} or (schema=='copy_preview' and name!='qa_users'):
                _blocked('relation_outside_restore_scope')
            normalized.append((schema,name))
        if len(set(normalized)) != len(normalized): _blocked('duplicate_relation_scope')
        normalized.sort()
        verifier = _Verifier(db,manifest)
        # Check GUC before any catalog query using operators/type names; even
        # the guard must not resolve a public current_setting/operator shadow.
        paths = _fetch(db,SEARCH_PATH_SQL)
        if len(paths)!=1 or len(paths[0])!=1 or paths[0][0] not in {'','""'}:
            _blocked('empty_session_search_path_required')
        context = _fetch(db,CONTEXT_SQL)
        if len(context)!=1 or context[0][0] not in {'','""'}:
            _blocked('empty_session_search_path_required')
        if context[0][2]:
            _blocked('session_temp_type_or_relation_shadowing')
        rows = _fetch(db,RELATIONS_SQL,([r[0] for r in normalized],[r[1] for r in normalized]))
        if len(rows)!=len(normalized) or {(r[0],r[1]) for r in rows}!=set(normalized) or any(r[2] is None or r[3]!='r' for r in rows): _blocked('exact_relation_scope_not_found')
        oids = [int(r[2]) for r in rows]
        verifier.counts['relations']=len(oids)
        trees = _fetch(db,TREES_SQL,(oids,oids,oids,oids))
        parsed = []
        for family, identity, tree in trees:
            if family not in {'check','generated','index_expression','index_predicate'} or tree is None: _blocked('native_tree_row_invalid')
            verifier.counts[family]+=1; verifier.counts['trees']+=1
            root=parse_tree(tree)
            if family in {'check','index_predicate'} and (not isinstance(root,Node) or expression_type(root)!=16):
                _blocked('boolean_expression_root_required')
            if family=='index_expression' and (not isinstance(root,Sequence) or root.prefix is not None or any(not isinstance(node,Node) for node in root.items)):
                _blocked('index_expression_list_required')
            parsed.append(root)
        # Full parse/counts precede resolution, so a blocker never appears to
        # cover only a convenient subset of the restored relations.
        for row in _fetch(db,"SELECT DISTINCT atttypid,attcollation FROM pg_catalog.pg_attribute WHERE attrelid=ANY(%s::oid[]) AND attnum>0 AND NOT attisdropped",(oids,)):
            verifier.type(int(row[0])); verifier.collation(int(row[1]))
        for root in parsed: verifier.expression(root)
        for index_oid, classes, collations, am_oid, am_name, handler, key_count in _fetch(db,INDEX_SQL,(oids,)):
            if len(classes)!=int(key_count) or not classes: _blocked('index_opclass_coverage_invalid')
            verifier.routine(int(handler))
            if int(am_oid)>=LOW_OID_LIMIT: _blocked('index_access_method_not_builtin')
            for oid in classes: verifier.opclass(int(oid),int(am_oid))
            for oid in collations: verifier.collation(int(oid))
            verifier.counts['indexes']+=1
        bindings = json.dumps(sorted({json.dumps(item,sort_keys=True,separators=(',',':')) for item in verifier.bindings}),separators=(',',':'))
        return {'state':'verified','verified':True,'method':'native-node-bindings-v1',
                'manifest':manifest.metadata(),'counts':verifier.counts,
                'relation_scope_sha256':_sha(json.dumps(normalized,separators=(',',':'))),
                'binding_sha256':_sha(bindings),'raw_tree_or_body_persisted':False,
                'expression_executions':0,'database_mutations':0}
    except BindingBlocked as error:
        if verifier is not None: error.counts=dict(verifier.counts)
        raise
    except Exception as error:
        frames=[]; trace=error.__traceback__
        while trace is not None:
            frames.append({'function':trace.tb_frame.f_code.co_name,'line':trace.tb_lineno})
            trace=trace.tb_next
        raise BindingBlocked('native_binding_internal_failure',counts=verifier.counts if verifier else {},
            diagnostics={'exception_class':type(error).__name__,'trace':frames[-8:]}) from None
