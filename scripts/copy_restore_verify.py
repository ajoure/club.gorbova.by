#!/usr/bin/env python3
"""Read-only native verification. Never print rows or database exceptions.

Caller owns the transaction (including stable snapshot/locks), target identity,
rollback, and credentials. Fingerprints attest archive COPY columns only; stored
Source generated values are deliberately not asserted. Returned ledger snapshots
are sensitive, memory-only objects and must never be serialized or logged.
"""
from dataclasses import dataclass, field
import hashlib
from contextlib import contextmanager
from psycopg import sql
from psycopg.pq import TransactionStatus

MODULUS = 1 << 256


class VerificationError(Exception):
    """Only fixed, payload-free reason codes may leave this module."""


@contextmanager
def _cursor(db):
    try:
        if hasattr(db, 'copy'):
            yield db
        else:
            with db.cursor() as cur:
                yield cur
    except VerificationError:
        raise
    except Exception:
        raise VerificationError('database_verification_failed_payload_suppressed') from None


def _rows(cur):
    names = [c.name if hasattr(c, 'name') else c[0] for c in cur.description]
    return [dict(row) if isinstance(row, dict) else dict(zip(names, row)) for row in cur.fetchall()]


def require_bypassrls(db):
    with _cursor(db) as cur:
        cur.execute('SELECT rolsuper OR rolbypassrls AS permitted FROM pg_catalog.pg_roles WHERE rolname = current_user')
        rows = _rows(cur)
        if len(rows) != 1 or rows[0]['permitted'] is not True:
            raise VerificationError('explicit_bypassrls_role_required')


def configure_copy_text(db):
    """Requires an explicit caller transaction; settings last until rollback."""
    connection = getattr(db, 'connection', db)
    if connection.info.transaction_status != TransactionStatus.INTRANS:
        raise VerificationError('explicit_transaction_required')
    with _cursor(db) as cur:
        for name, value in [('TimeZone', 'UTC'), ('DateStyle', 'ISO, MDY'),
                            ('IntervalStyle', 'postgres'), ('extra_float_digits', '3'),
                            ('bytea_output', 'hex'), ('client_encoding', 'UTF8')]:
            cur.execute('SELECT pg_catalog.set_config(%s, %s, true)', (name, value))


def fingerprint_chunks(chunks):
    """Order independent count + sum SHA256 of each COPY text line including LF."""
    pending = bytearray()
    count = total = 0
    for chunk in chunks:
        pending.extend(bytes(chunk))
        start = 0
        while True:
            end = pending.find(b'\n', start)
            if end < 0:
                del pending[:start]
                break
            row = pending[start:end + 1]
            total = (total + int.from_bytes(hashlib.sha256(row).digest(), 'big')) % MODULUS
            count += 1
            start = end + 1
    if pending:
        raise VerificationError('incomplete_copy_row')
    return {'rows': count, 'row_multiset_sha256_sum': format(total, '064x')}


def copy_fingerprint(db, schema, table, columns):
    if not columns or len(columns) != len(set(columns)):
        raise VerificationError('invalid_copy_columns')
    query = sql.SQL('COPY (SELECT {} FROM {}) TO STDOUT WITH (FORMAT text)').format(
        sql.SQL(', ').join(map(sql.Identifier, columns)), sql.Identifier(schema, table))
    with _cursor(db) as cur:
        with cur.copy(query) as stream:
            return fingerprint_chunks(stream)


def verify_archive_tables(db, inventory, allowlist, *, expected_auth=26, expected_app=418):
    """Exact archive table coverage; caller provides the independently frozen list."""
    tables = inventory['tables']
    allowed = list(allowlist)
    if len(allowed) != len(set(allowed)) or set(tables) != set(allowed):
        raise VerificationError('archive_allowlist_mismatch')
    if sum(k.startswith('auth.') for k in allowed) != expected_auth or sum(not k.startswith('auth.') for k in allowed) != expected_app:
        raise VerificationError('archive_scope_counts_mismatch')
    require_bypassrls(db)
    configure_copy_text(db)
    result = {}
    for key in allowed:
        if key.count('.') != 1:
            raise VerificationError('unsupported_inventory_table_name')
        schema, table = key.split('.')
        item = tables[key]
        actual = copy_fingerprint(db, schema, table, item['columns'])
        if actual != {k: item[k] for k in actual}:
            raise VerificationError('table_fingerprint_mismatch')
        result[key] = actual
    return result


# Restrict rather than infer equality semantics for domain/array/custom types.
_BUILTIN_EQUALITY_TYPES = frozenset(('bool', 'int2', 'int4', 'int8', 'text', 'varchar',
    'bpchar', 'bytea', 'uuid', 'date', 'timestamp', 'timestamptz', 'time', 'timetz',
    'interval', 'numeric', 'float4', 'float8', 'oid', 'name', 'jsonb', 'inet', 'cidr',
    'macaddr', 'macaddr8', 'money', 'bit', 'varbit'))


@dataclass(frozen=True)
class ForeignKey:
    oid: int
    child_schema: str
    child_table: str
    parent_schema: str
    parent_table: str
    child_kind: str
    parent_kind: str
    child_partition: bool
    parent_partition: bool
    match: str
    validated: bool
    deferrable: bool
    initially_deferred: bool
    columns: tuple


def collect_foreign_keys(db, relations):
    """Collect every FK touching restored tables, including inbound dependencies."""
    targets = list(relations)
    if not targets or len(targets) != len(set(targets)):
        raise VerificationError('invalid_fk_scope')
    with _cursor(db) as cur:
        cur.execute('''SELECT n.nspname || '.' || c.relname AS relation
          FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE (n.nspname || '.' || c.relname)=ANY(%s) AND c.relkind IN ('r','p')''', (targets,))
        if {r['relation'] for r in _rows(cur)} != set(targets):
            raise VerificationError('missing_fk_scope_relation')
        cur.execute('''SELECT c.oid, cn.nspname AS child_schema, ch.relname AS child_table,
          pn.nspname AS parent_schema, p.relname AS parent_table,
          ch.relkind AS child_kind, p.relkind AS parent_kind,
          (ch.relispartition OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=ch.oid OR i.inhparent=ch.oid)) AS child_partition,
          (p.relispartition OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=p.oid OR i.inhparent=p.oid)) AS parent_partition,
          c.confmatchtype AS match, c.convalidated AS validated,
          c.condeferrable AS deferrable, c.condeferred AS initially_deferred,
          ca.attname AS child_column, pa.attname AS parent_column,
          ca.atttypid AS child_type, pa.atttypid AS parent_type,
          ca.atttypmod AS child_typmod, pa.atttypmod AS parent_typmod,
          ca.attcollation AS child_collation, pa.attcollation AS parent_collation,
          tn.nspname AS type_schema, t.typname AS type_name,
          opn.nspname AS operator_schema, op.oprname AS operator_name,
          op.oprleft AS operator_left, op.oprright AS operator_right,
          prn.nspname AS procedure_schema, pr.prosrc AS procedure_source,
          pr.prolang AS procedure_language, pr.probin AS procedure_binary,
          op.oprresult AS operator_result, op.oid AS operator_oid, pr.oid AS procedure_oid, x.ord
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class ch ON ch.oid=c.conrelid
        JOIN pg_catalog.pg_namespace cn ON cn.oid=ch.relnamespace
        JOIN pg_catalog.pg_class p ON p.oid=c.confrelid
        JOIN pg_catalog.pg_namespace pn ON pn.oid=p.relnamespace
        CROSS JOIN LATERAL unnest(c.conkey,c.confkey,c.conpfeqop) WITH ORDINALITY AS x(ck,pk,opid,ord)
        JOIN pg_catalog.pg_attribute ca ON ca.attrelid=ch.oid AND ca.attnum=x.ck
        JOIN pg_catalog.pg_attribute pa ON pa.attrelid=p.oid AND pa.attnum=x.pk
        JOIN pg_catalog.pg_type t ON t.oid=ca.atttypid
        JOIN pg_catalog.pg_namespace tn ON tn.oid=t.typnamespace
        JOIN pg_catalog.pg_operator op ON op.oid=x.opid
        JOIN pg_catalog.pg_namespace opn ON opn.oid=op.oprnamespace
        JOIN pg_catalog.pg_proc pr ON pr.oid=op.oprcode
        JOIN pg_catalog.pg_namespace prn ON prn.oid=pr.pronamespace
        WHERE c.contype='f' AND
          ((cn.nspname || '.' || ch.relname)=ANY(%s) OR (pn.nspname || '.' || p.relname)=ANY(%s))
        ORDER BY c.oid,x.ord''', (targets, targets))
        grouped = {}
        for row in _rows(cur):
            grouped.setdefault(row['oid'], []).append(row)
    result = []
    header = tuple(ForeignKey.__dataclass_fields__)[:-1]
    for oid, rows in grouped.items():
        if [r['ord'] for r in rows] != list(range(1, len(rows) + 1)):
            raise VerificationError('invalid_fk_metadata')
        result.append(ForeignKey(**{k: rows[0][k] for k in header}, columns=tuple(rows)))
    return result


def fk_violation_query(fk):
    if fk.child_kind != 'r' or fk.parent_kind != 'r' or fk.child_partition or fk.parent_partition or fk.match not in ('s', 'f') or not fk.columns:
        raise VerificationError('unsupported_fk_shape')
    children, equalities = [], []
    for c in fk.columns:
        if (c['child_type'] != c['parent_type'] or c['child_typmod'] != c['parent_typmod'] or
            c['child_collation'] != c['parent_collation'] or c['type_schema'] != 'pg_catalog' or
            c['type_name'] not in _BUILTIN_EQUALITY_TYPES or c['operator_schema'] != 'pg_catalog' or
            c['operator_name'] != '=' or c['operator_oid'] >= 16384 or c['procedure_oid'] >= 16384 or c['operator_left'] != c['parent_type'] or
            c['operator_right'] != c['child_type'] or c['operator_result'] != 16 or
            c['procedure_schema'] != 'pg_catalog' or c['procedure_language'] != 12 or
            c['procedure_binary'] is not None):
            raise VerificationError('unsupported_fk_equality')
        child = sql.Identifier('ch', c['child_column'])
        children.append(child)
        equalities.append(sql.SQL('{} OPERATOR(pg_catalog.=) {}').format(sql.Identifier('p', c['parent_column']), child))
    all_nonnull = sql.SQL(' AND ').join(sql.SQL('{} IS NOT NULL').format(c) for c in children)
    orphan = sql.SQL('({}) AND NOT EXISTS (SELECT 1 FROM {} AS p WHERE {})').format(
        all_nonnull, sql.Identifier(fk.parent_schema, fk.parent_table), sql.SQL(' AND ').join(equalities))
    if fk.match == 'f':
        any_null = sql.SQL(' OR ').join(sql.SQL('{} IS NULL').format(c) for c in children)
        any_nonnull = sql.SQL(' OR ').join(sql.SQL('{} IS NOT NULL').format(c) for c in children)
        orphan = sql.SQL('(({}) AND ({})) OR ({})').format(any_null, any_nonnull, orphan)
    return sql.SQL('SELECT count(*) AS violations FROM {} AS ch WHERE {}').format(sql.Identifier(fk.child_schema, fk.child_table), orphan)


def verify_foreign_keys(db, constraints):
    require_bypassrls(db)
    # Compile every shape before executing; unsupported means reject, never skip.
    queries = [(fk, fk_violation_query(fk)) for fk in constraints]
    for fk, query in queries:
        with _cursor(db) as cur:
            cur.execute(query)
            if _rows(cur)[0]['violations'] != 0:
                raise VerificationError('foreign_key_violation')
    return {'foreign_keys_checked': len(queries), 'all_rows_checked': True}


def verify_generated_columns(db, relations):
    """Check recomputed expressions, without asserting Source stored-value parity."""
    require_bypassrls(db)
    count = 0
    with _cursor(db) as cur:
        cur.execute('''SELECT n.nspname AS schema, c.relname AS table, a.attname AS column,
           pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS expression
           FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
           JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
           WHERE a.attgenerated <> '' AND NOT a.attisdropped
             AND (n.nspname || '.' || c.relname)=ANY(%s)''', (list(relations),))
        metadata = _rows(cur)
        for item in metadata:
            cur.execute(sql.SQL('SELECT count(*) AS violations FROM {} WHERE {} IS DISTINCT FROM ({})').format(
                sql.Identifier(item['schema'], item['table']), sql.Identifier(item['column']), sql.SQL(item['expression'])))
            if _rows(cur)[0]['violations']:
                raise VerificationError('generated_recomputation_mismatch')
            count += 1
    return {'generated_columns_recomputed': count, 'source_stored_generated_parity': False}


@dataclass(repr=False)
class LedgerBaseline:
    schema: str
    table: str
    columns: tuple
    id_columns: tuple
    hash_columns: tuple
    rows: dict = field(repr=False)


def capture_ledger_baseline(db, schema='copy_preview', table='telegram_ingress_updates', *, id_columns=('bot_id', 'update_id'), hash_columns=('payload_sha256',)):
    """Full contents digest plus explicit identity/hash; do not log return object."""
    require_bypassrls(db)
    configure_copy_text(db)
    id_columns, hash_columns = tuple(id_columns), tuple(hash_columns)
    if len(set(id_columns + hash_columns)) != len(id_columns + hash_columns):
        raise VerificationError('invalid_ledger_columns')
    with _cursor(db) as cur:
        cur.execute('''SELECT a.attname FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname=%s AND c.relname=%s AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum''', (schema, table))
        columns = tuple(r['attname'] for r in _rows(cur))
        if not id_columns or not hash_columns or not set(id_columns + hash_columns) <= set(columns):
            raise VerificationError('invalid_ledger_columns')
        # JSON array preserves named column order. Values never leave process memory.
        cur.execute(sql.SQL('SELECT {}, pg_catalog.jsonb_build_array({})::text AS row_content FROM {}').format(
            sql.SQL(', ').join(sql.Identifier(c) for c in id_columns + hash_columns),
            sql.SQL(', ').join(sql.Identifier(c) for c in columns), sql.Identifier(schema, table)))
        rows = {}
        for row in cur.fetchall():
            values = tuple(row.values()) if isinstance(row, dict) else tuple(row)
            key = values[:len(id_columns)]
            if key in rows or any(v is None for v in key):
                raise VerificationError('invalid_ledger_identity')
            rows[key] = (values[len(id_columns):-1], hashlib.sha256(values[-1].encode()).digest())
    return LedgerBaseline(schema, table, columns, tuple(id_columns), tuple(hash_columns), rows)


def verify_ledger_baseline(db, baseline):
    current = capture_ledger_baseline(db, baseline.schema, baseline.table,
                                     id_columns=baseline.id_columns, hash_columns=baseline.hash_columns)
    if current.columns != baseline.columns or len(current.rows) < len(baseline.rows) or any(current.rows.get(k) != v for k, v in baseline.rows.items()):
        raise VerificationError('preexisting_ledger_changed')
    return {'preexisting_rows_unchanged': True, 'additional_rows': len(current.rows) - len(baseline.rows)}
