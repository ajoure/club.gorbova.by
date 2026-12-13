BEGIN;
SET LOCAL statement_timeout='15s';
SET LOCAL lock_timeout='2s';
CREATE TEMP TABLE restore_parent(a integer,b integer,PRIMARY KEY(a,b)) ON COMMIT DROP;
CREATE TEMP TABLE restore_child(a integer,b integer,
 CONSTRAINT restore_child_fk FOREIGN KEY(a,b) REFERENCES restore_parent(a,b) MATCH FULL) ON COMMIT DROP;
CREATE TEMP SEQUENCE restore_seq_false START 7 CACHE 1;
CREATE TEMP SEQUENCE restore_seq_cache START 11 CACHE 5;
SET LOCAL session_replication_role=replica;
INSERT INTO restore_child VALUES(NULL,1);
SET LOCAL session_replication_role=origin;
DO $proof$
DECLARE baseline_value bigint;baseline_called boolean;after_value bigint;after_called boolean;cache_value bigint;rejected boolean:=false;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM restore_child WHERE a IS NULL AND b=1)
 THEN RAISE EXCEPTION 'replica_fixture_missing'; END IF;
 BEGIN
  ALTER TABLE restore_child DROP CONSTRAINT restore_child_fk;
  ALTER TABLE restore_child ADD CONSTRAINT restore_child_fk FOREIGN KEY(a,b) REFERENCES restore_parent(a,b) MATCH FULL NOT VALID;
  ALTER TABLE restore_child VALIDATE CONSTRAINT restore_child_fk;
 EXCEPTION WHEN foreign_key_violation THEN rejected:=true;
 END;
 IF NOT rejected THEN RAISE EXCEPTION 'explicit_FK_validation_did_not_reject_orphan'; END IF;
 DELETE FROM restore_child;
 INSERT INTO restore_parent VALUES(1,1);
 INSERT INTO restore_child VALUES(1,1);
 ALTER TABLE restore_child DROP CONSTRAINT restore_child_fk;
 ALTER TABLE restore_child ADD CONSTRAINT restore_child_fk FOREIGN KEY(a,b) REFERENCES restore_parent(a,b) MATCH FULL NOT VALID;
 ALTER TABLE restore_child VALIDATE CONSTRAINT restore_child_fk;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='pg_temp.restore_child'::regclass AND conname='restore_child_fk' AND convalidated)
 THEN RAISE EXCEPTION 'valid_FK_not_validated'; END IF;
 SELECT last_value,is_called INTO baseline_value,baseline_called FROM restore_seq_false;
 BEGIN
  ALTER SEQUENCE restore_seq_false RESTART WITH 42;
  PERFORM setval('pg_temp.restore_seq_false',84,false);
  RAISE SQLSTATE 'Z0001';
 EXCEPTION WHEN SQLSTATE 'Z0001' THEN NULL;
 END;
 SELECT last_value,is_called INTO after_value,after_called FROM restore_seq_false;
 IF baseline_value<>after_value OR baseline_called<>after_called THEN RAISE EXCEPTION 'false_sequence_rollback_failed';END IF;
 PERFORM nextval('pg_temp.restore_seq_cache');
 SELECT last_value,is_called INTO baseline_value,baseline_called FROM restore_seq_cache;
 BEGIN
  ALTER SEQUENCE restore_seq_cache RESTART WITH 42 CACHE 1;
  PERFORM nextval('pg_temp.restore_seq_cache');
  PERFORM setval('pg_temp.restore_seq_cache',84,true);
  RAISE SQLSTATE 'Z0001';
 EXCEPTION WHEN SQLSTATE 'Z0001' THEN NULL;
 END;
 SELECT last_value,is_called INTO after_value,after_called FROM restore_seq_cache;
 SELECT seqcache INTO cache_value FROM pg_sequence WHERE seqrelid='pg_temp.restore_seq_cache'::regclass;
 IF baseline_value<>after_value OR baseline_called<>after_called OR cache_value<>5 THEN RAISE EXCEPTION 'cached_sequence_rollback_failed';END IF;
END $proof$;
SELECT true AS explicit_fk_orphan_rejection,true AS explicit_fk_valid_acceptance,
 true AS sequence_false_rollback,true AS sequence_cache_rollback,
 current_setting('server_version') AS postgres_version;
ROLLBACK;
