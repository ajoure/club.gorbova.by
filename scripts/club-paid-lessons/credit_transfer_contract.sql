-- Synthetic historical consultation credit: four lessons, one 800 payment and a separate 50 refund.
CREATE TEMP TABLE transfer_checks(label text);
CREATE FUNCTION pg_temp.transfer_check(v boolean,label text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF v IS DISTINCT FROM true THEN RAISE EXCEPTION 'transfer_contract_failed:%',label; END IF;
 INSERT INTO transfer_checks VALUES(label);
END $$;
DO $test$
DECLARE u uuid:='00000000-0000-0000-0000-000000005000';p uuid:='00000000-0000-0000-0000-000000005001';
 h uuid:='00000000-0000-0000-0000-000000005002';s uuid:='00000000-0000-0000-0000-000000005003';
 hp uuid:='00000000-0000-0000-0000-000000005004';cp uuid:='00000000-0000-0000-0000-000000005005';
 co uuid:='00000000-0000-0000-0000-000000005006';ref uuid:='00000000-0000-0000-0000-000000005007';
 l uuid:='00000000-0000-0000-0000-000000005008';sib uuid:='00000000-0000-0000-0000-000000005009';
 t uuid:='00000000-0000-0000-0000-000000000003';r uuid:='00000000-0000-0000-0000-000000000010';
 par uuid:='00000000-0000-0000-0000-000000000008';club uuid:='11c9f1b8-0355-4753-bd74-40b42aa53616';
 k uuid:='00000000-0000-0000-0000-000000005010';m text:=to_char(now()-interval '2 months','YYYY-MM');
 cap timestamptz:=date_trunc('second',now())+interval '18 days';pr jsonb;res jsonb;cmd text;before text;after text;
 c private.club_paid_lesson_corrections;i int;key_i uuid;lesson_i uuid;hash_i text;
BEGIN
 INSERT INTO auth.users VALUES(u);INSERT INTO public.profiles VALUES(p,u);
 INSERT INTO public.training_lessons VALUES(l,par,m,true,true),(sib,par,m,true,true);
 INSERT INTO public.orders_v2(id,user_id,profile_id,product_id,tariff_id,status,meta,final_price,currency) VALUES(co,u,p,club,t,'paid','{}',250,'BYN');
 INSERT INTO public.orders_v2(id,user_id,profile_id,product_id,tariff_id,status,meta,final_price,currency) VALUES('00000000-0000-0000-0000-000000005040',u,p,club,t,'paid','{}',750,'BYN');
 INSERT INTO public.subscriptions_v2(id,user_id,profile_id,product_id,tariff_id,status,access_start_at,access_end_at,order_id) VALUES
 (h,u,p,club,t,'superseded',now()-interval '4 months',now()-interval '10 days','00000000-0000-0000-0000-000000005040'),
 (s,u,p,club,t,'active',now()-interval '10 days',cap,co);
 INSERT INTO public.payments_v2(id,profile_id,user_id,order_id,status,currency,amount,refunded_amount,is_deleted,transaction_type,paid_at,reference_payment_id) VALUES
 (hp,p,u,NULL,'succeeded','BYN',800,0,false,'payment',now()-interval '4 months',NULL),
 (cp,p,u,co,'succeeded','BYN',250,0,false,'Платеж',now()-interval '10 days',NULL),
 (ref,p,u,'00000000-0000-0000-0000-000000005040','succeeded','BYN',50,0,false,'Возврат средств',now()-interval '4 months',NULL);
 -- Represent the four already recorded legacy corrections at their original period.
 FOR i IN 0..3 LOOP
 key_i:=('00000000-0000-0000-0000-'||lpad((5010+i)::text,12,'0'))::uuid;
 lesson_i:=CASE WHEN i=0 THEN l ELSE ('00000000-0000-0000-0000-'||lpad((5020+i)::text,12,'0'))::uuid END;
 IF i>0 THEN INSERT INTO public.training_lessons VALUES(lesson_i,par,m,true,true);END IF;
 c:=NULL;c.correction_key:=key_i;c.user_id:=u;c.profile_id:=p;c.lesson_id:=lesson_i;c.tariff_id:=t;c.deal_month:=m;
 c.source_subscription_id:=h;c.source_payment_id:=hp;c.rule_id:=r;c.agreement_amount:=750;
 c.valid_until:=now()-interval '10 days';c.evidence_ref:='synthetic-historical-credit-agreement';c.operator_ref:='synthetic-original-operator';c.created_at:=now()-interval '15 days';
 INSERT INTO private.club_paid_lesson_corrections SELECT(c).*;
 INSERT INTO private.club_paid_lesson_correction_audit(correction_key,operator_ref,evidence_ref,snapshot) VALUES(key_i,c.operator_ref,c.evidence_ref,to_jsonb(c)-ARRAY['historical_subscription_id','historical_order_id','current_payment_id','current_order_id','receipt_lineage_hash']);
 END LOOP;
 SELECT md5(jsonb_build_array((SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.orders_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.payments_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.subscriptions_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY correction_key) FROM private.club_paid_lesson_corrections q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY correction_key) FROM private.club_paid_lesson_correction_audit q))::text) INTO before;
 PERFORM pg_temp.transfer_check(NOT public.user_has_training_lesson_access(u,l),'expired original remains blocked before approval');
 FOR i IN 0..3 LOOP
 key_i:=('00000000-0000-0000-0000-'||lpad((5010+i)::text,12,'0'))::uuid;
 pr:=private.preview_club_paid_credit_transfer(key_i,s,cp,cap);
 PERFORM pg_temp.transfer_check((pr->>'eligible')::boolean,'explicit existing historical credit eligible');
 BEGIN
 PERFORM private.record_club_paid_credit_transfer(key_i,s,cp,cap,repeat('0',32),'synthetic-owner-transfer-approval','synthetic-operator');
 RAISE EXCEPTION 'bad CAS accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'credit_transfer_source_drift' THEN RAISE;END IF;END;
 res:=private.record_club_paid_credit_transfer(key_i,s,cp,cap,pr->>'fingerprint','synthetic-owner-transfer-approval','synthetic-operator');
 PERFORM pg_temp.transfer_check((res->>'created')::boolean AND (res->>'active')::boolean,'exact transfer active');
 res:=private.record_club_paid_credit_transfer(key_i,s,cp,cap,pr->>'fingerprint','synthetic-owner-transfer-approval','synthetic-operator');
 PERFORM pg_temp.transfer_check(NOT(res->>'created')::boolean,'repeat idempotent');
 BEGIN
 PERFORM private.record_club_paid_credit_transfer(key_i,s,cp,cap+interval '1 day',pr->>'fingerprint','synthetic-owner-transfer-approval','synthetic-operator');
 RAISE EXCEPTION 'conflicting repeat accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'credit_transfer_idempotency_conflict' THEN RAISE;END IF;END;
 END LOOP;
 PERFORM pg_temp.transfer_check((SELECT count(*)=4 FROM private.club_paid_credit_transfers),'exactly four transfers');
 PERFORM pg_temp.transfer_check((SELECT count(*)=4 FROM private.club_paid_lesson_corrections q WHERE q.user_id=u AND public.user_has_training_lesson_access(u,q.lesson_id)),'all four lessons resolve');
 PERFORM pg_temp.transfer_check(NOT public.user_has_training_lesson_access(u,sib),'sibling stays closed');
 PERFORM pg_temp.transfer_check(NOT public.has_month_purchase(u,t,m),'no whole-month purchase');
 PERFORM pg_temp.transfer_check((SELECT has_purchase FROM public.has_month_purchase_bulk(u,jsonb_build_array(jsonb_build_object('lesson_id',l::text||'::'||t,'tariff_id',t,'content_month',m)))),'UI exact tuple resolves');
 PERFORM pg_temp.transfer_check(NOT (SELECT has_purchase FROM public.has_month_purchase_bulk(u,jsonb_build_array(jsonb_build_object('lesson_id',sib::text||'::'||t,'tariff_id',t,'content_month',m)))),'UI sibling stays closed');
 PERFORM pg_temp.transfer_check(NOT (SELECT has_purchase FROM public.has_month_purchase_bulk(u,jsonb_build_array(jsonb_build_object('lesson_id',l::text||'::00000000-0000-0000-0000-000000000081','tariff_id',t,'content_month',m)))),'wrong tuple tariff stays closed');
 PERFORM pg_temp.transfer_check(NOT public.user_has_training_lesson_access('00000000-0000-0000-0000-000000000080',l),'other user stays closed');
 FOR cmd IN SELECT v FROM unnest(ARRAY[
 format('UPDATE public.payments_v2 SET amount=801 WHERE id=%L',hp),
 format('UPDATE public.payments_v2 SET amount=51 WHERE id=%L',ref),
 format('UPDATE public.payments_v2 SET refunded_amount=1 WHERE id=%L',hp),
 format('UPDATE public.payments_v2 SET user_id=NULL WHERE id=%L',hp),
 format('UPDATE public.payments_v2 SET status=''failed'' WHERE id=%L',cp),
 format('UPDATE public.payments_v2 SET amount=249 WHERE id=%L',cp),
 format('UPDATE public.payments_v2 SET refunded_amount=1 WHERE id=%L',cp),
 format('UPDATE public.payments_v2 SET order_id=NULL WHERE id=%L',cp),
 format('UPDATE public.payments_v2 SET paid_at=now()+interval ''1 day'' WHERE id=%L',cp),
 format('UPDATE public.payments_v2 SET is_deleted=true WHERE id=%L',cp),
 format('UPDATE public.subscriptions_v2 SET status=''expired'' WHERE id=%L',h),
 format('UPDATE public.subscriptions_v2 SET status=''superseded'' WHERE id=%L',s),
 format('UPDATE public.subscriptions_v2 SET is_trial=true WHERE id=%L',s),
 format('UPDATE public.subscriptions_v2 SET access_end_at=now()-interval ''1 second'' WHERE id=%L',s),
 format('UPDATE public.orders_v2 SET status=''canceled'' WHERE id=%L',co),
 format('UPDATE public.orders_v2 SET is_deleted=true WHERE id=%L',co),
 format('UPDATE public.orders_v2 SET final_price=251 WHERE id=%L',co),
 format('UPDATE public.training_lessons SET content_month=''1999-01'' WHERE id=%L',l),
 format('UPDATE public.training_lessons SET released=false WHERE id=%L',l),
 format('UPDATE public.training_modules SET is_active=false WHERE id=%L',par),
 format('UPDATE public.access_rules SET is_active=false WHERE id=%L',r),
 format('UPDATE public.access_rules SET conditions=''{}'' WHERE id=%L',r),
 format('UPDATE private.club_paid_lesson_corrections SET revoked_at=now() WHERE correction_key=%L',k),
 format('UPDATE private.club_paid_lesson_correction_audit SET evidence_ref=''changed'' WHERE correction_key=%L',k),
 format('UPDATE private.club_paid_credit_transfers SET revoked_at=now() WHERE correction_key=%L',k),
 format('UPDATE private.club_paid_credit_transfers SET valid_until=now()-interval ''1 second'' WHERE correction_key=%L',k)
 ]) v LOOP
 BEGIN
 EXECUTE cmd;
 IF public.user_has_training_lesson_access(u,l) THEN RAISE EXCEPTION 'mutation accepted: %',cmd;END IF;
 RAISE EXCEPTION 'rollback_test_mutation';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'rollback_test_mutation' THEN RAISE;END IF;END;
 PERFORM pg_temp.transfer_check(public.user_has_training_lesson_access(u,l),'live prerequisite fails closed and recovers');
 END LOOP;
 -- Even a freshly captured preview must not ignore the separate 50 refund.
 BEGIN
 UPDATE public.payments_v2 SET amount=51 WHERE id=ref;
 pr:=private.preview_club_paid_credit_transfer(k,s,cp,cap);
 IF (pr->>'eligible')::boolean THEN RAISE EXCEPTION 'fresh preview ignored net credit';END IF;
 RAISE EXCEPTION 'rollback_test_mutation';EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'rollback_test_mutation' THEN RAISE;END IF;END;
 PERFORM pg_temp.transfer_check(true,'fresh preview counts legacy unlinked refund on historical Club order');
 -- A new separate reversal is detected even when refunded_amount is unchanged.
 BEGIN
 INSERT INTO public.payments_v2(id,profile_id,user_id,status,amount,reference_payment_id) VALUES('00000000-0000-0000-0000-000000005030',p,u,'succeeded',1,cp);
 IF public.user_has_training_lesson_access(u,l) THEN RAISE EXCEPTION 'separate current refund accepted';END IF;
 RAISE EXCEPTION 'rollback_test_mutation';EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'rollback_test_mutation' THEN RAISE;END IF;END;
 PERFORM pg_temp.transfer_check(true,'separate current reversal refused');
 -- Pending/processing/partially-refunded reversals must close the current source.
 FOR cmd IN SELECT v FROM unnest(ARRAY['pending','processing','partially_refunded']) v LOOP
 BEGIN
 INSERT INTO public.payments_v2(id,profile_id,user_id,status,amount,reference_payment_id)
 VALUES('00000000-0000-0000-0000-000000005031',p,u,cmd,1,cp);
 IF public.user_has_training_lesson_access(u,l) THEN RAISE EXCEPTION 'noncancelled current refund accepted';END IF;
 RAISE EXCEPTION 'rollback_test_mutation';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'rollback_test_mutation' THEN RAISE;END IF;END;
 PERFORM pg_temp.transfer_check(true,'noncancelled current reversal refused: '||cmd);
 END LOOP;
 UPDATE public.subscriptions_v2 SET access_end_at=cap+interval '1 month' WHERE id=s;
 PERFORM pg_temp.transfer_check((SELECT valid_until=cap FROM private.club_paid_credit_transfers WHERE correction_key=k),'renewal never extends transfer cap');
 UPDATE public.subscriptions_v2 SET access_end_at=cap WHERE id=s;
 SELECT md5(jsonb_build_array((SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.orders_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.payments_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY id) FROM public.subscriptions_v2 q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY correction_key) FROM private.club_paid_lesson_corrections q),(SELECT jsonb_agg(to_jsonb(q) ORDER BY correction_key) FROM private.club_paid_lesson_correction_audit q))::text) INTO after;
 PERFORM pg_temp.transfer_check(before=after,'financial history original corrections and audit unchanged');
 PERFORM pg_temp.transfer_check(NOT has_function_privilege('authenticated','private.record_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz,text,text,text)','EXECUTE') AND NOT has_function_privilege('anon','private.preview_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz)','EXECUTE'),'client writer and preview denied');
 PERFORM pg_temp.transfer_check(NOT has_function_privilege('service_role','private.record_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz,text,text,text)','EXECUTE'),'managed writer not exposed to application service role');
 PERFORM pg_temp.transfer_check(NOT has_function_privilege('sandbox_exec_hdjgkjceownmmnrqqtuz','private.record_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz,text,text,text)','EXECUTE') AND NOT has_function_privilege('sandbox_exec_hdjgkjceownmmnrqqtuz','private.preview_club_paid_credit_transfer(uuid,uuid,uuid,timestamptz)','EXECUTE'),'managed default sandbox grants cannot reach private transfer writers');
 PERFORM pg_temp.transfer_check(NOT has_table_privilege('service_role','private.club_paid_credit_transfers','INSERT'),'no direct service write');
END $test$;
