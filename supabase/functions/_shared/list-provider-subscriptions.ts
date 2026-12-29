import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

/** Read the complete DB layer; PostgREST caps each individual response. */
export async function listProviderSubscriptions<Columns extends string>(db: SupabaseClient, provider: string, columns: Columns) {
  const rows = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await db.from('provider_subscriptions')
      .select(columns).eq('provider', provider)
      .order('id', { ascending: true }).range(offset, offset + pageSize - 1);
    if (error || !data) throw new Error('provider_subscriptions_read_failed');
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}
