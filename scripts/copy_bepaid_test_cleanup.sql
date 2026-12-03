-- Only after the verified worker deleted its exact run and temporary function is gone.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM copy_preview.bepaid_test_runs)
 THEN RAISE EXCEPTION 'test_runs_not_empty_reconcile_first'; END IF;
END $$;
DROP FUNCTION public.copy_bepaid_test_accept(uuid,text,text,text,integer,text,boolean,text,text);
DROP TABLE copy_preview.bepaid_test_runs;
