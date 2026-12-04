import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createClient } from '@supabase/supabase-js';

const source = readFileSync('supabase/functions/admin-repair-missing-payments/index.ts', 'utf8');

describe('missing-payment repair candidate boundary', () => {
  it('applies all retirement exclusions server-side before the candidate limit', async () => {
    // Execute only the actual read-only query expression, never the repair
    // handler (including dry_run). The SDK fetch is intercepted locally.
    const ast = ts.createSourceFile('repair.ts', source, ts.ScriptTarget.Latest, true);
    let query: string | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(ast).includes('missingOrders') &&
          node.initializer && ts.isAwaitExpression(node.initializer)) {
        query = node.initializer.expression.getText(ast);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    expect(query).toBeDefined();
    const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response('[]', { headers: { 'Content-Type': 'application/json' } }));
    const client = createClient('http://127.0.0.1:1', 'synthetic-test-key', {
      global: { fetch }, auth: { persistSession: false, autoRefreshToken: false },
    });
    const since = '2026-01-01T00:00:00Z';
    await new Function('supabase', 'sinceDate', 'limit', `return ${query};`)(client, since, 1);
    expect(fetch).toHaveBeenCalledOnce();
    const url = new URL(String(fetch.mock.calls[0][0]));
    expect(url.pathname).toBe('/rest/v1/orders_v2');
    expect(url.searchParams.get('or')).toBe('(is_deleted.is.null,is_deleted.eq.false)');
    expect(url.searchParams.get('deleted_at')).toBe('is.null');
    // -> retains JSON null, so a present malformed preservation marker is
    // excluded rather than being mistaken for a missing key by ->>.
    expect(url.searchParams.get('deletion_context->preserved_payment_id')).toBe('is.null');
    expect(url.searchParams.get('limit')).toBe('1');
    expect(url.searchParams.get('status')).toBe('eq.paid');
    expect(url.searchParams.get('created_at')).toBe(`gte.${since}`);
    expect(url.searchParams.get('user_id')).toBe('not.is.null');
    expect(fetch.mock.calls[0][1]?.method ?? 'GET').toBe('GET');
  });
});
