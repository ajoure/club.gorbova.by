-- The enriched view filters by ->> equality without a key-existence predicate.
-- PostgreSQL cannot infer meta ? 'payment_link_id' from that expression, so the
-- existing partial idx_orders_v2_payment_link_id is not eligible for this view.
-- Preserve the view, rows, RLS and old index. This index also covers null keys.
-- Standard CREATE INDEX is transactional (unlike CONCURRENTLY); writes can wait
-- briefly while building. Fail rather than wait behind a long-running writer.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
CREATE INDEX idx_orders_v2_payment_link_id_lookup
  ON public.orders_v2 USING btree ((meta ->> 'payment_link_id'));
RESET LOCAL statement_timeout;
RESET LOCAL lock_timeout;
-- Rollback, only with separate authorization:
-- DROP INDEX public.idx_orders_v2_payment_link_id_lookup;
