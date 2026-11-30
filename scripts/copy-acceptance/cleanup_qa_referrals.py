"""Remove only trigger-created fixtures belonging to one reserved native QA identity."""
import re,uuid

def cleanup_sql(user_id,email,nonce,created_at):
    uid=str(uuid.UUID(user_id))
    if not re.fullmatch('[0-9a-f]{32}',nonce) or not re.fullmatch('copy-http-qa-'+nonce+'-[12]@example\\.invalid',email):
        raise ValueError('reserved_qa_identity_required')
    after=float(created_at)-5
    return f"""DO $qa_cleanup$
DECLARE v_profile uuid; v_partner uuid; v_fk record; v_refs bigint;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM auth.users WHERE id='{uid}'::uuid AND email='{email}'
    AND raw_app_meta_data->>'copy_qa_run'='{nonce}') THEN
  RAISE EXCEPTION 'qa_cleanup_owner_guard'; END IF;
 SELECT id INTO v_profile FROM public.profiles WHERE user_id='{uid}'::uuid AND email='{email}'
   AND created_at>=to_timestamp({after}) FOR UPDATE;
 IF v_profile IS NULL THEN
  IF EXISTS(SELECT 1 FROM public.profiles WHERE user_id='{uid}'::uuid) THEN
   RAISE EXCEPTION 'qa_cleanup_profile_owner_guard'; END IF;
  RETURN;
 END IF;
 SELECT id INTO v_partner FROM public.referral_partners WHERE profile_id=v_profile
   AND created_by='{uid}'::uuid AND created_at>=to_timestamp({after}) FOR UPDATE;
 IF v_partner IS NULL THEN
  IF EXISTS(SELECT 1 FROM public.referral_partners WHERE profile_id=v_profile) THEN
   RAISE EXCEPTION 'qa_cleanup_partner_owner_guard'; END IF;
  RETURN;
 END IF;
 FOR v_fk IN SELECT co.conrelid,co.conkey,a.attname FROM pg_constraint co
  JOIN pg_attribute a ON a.attrelid=co.conrelid AND a.attnum=co.conkey[1]
  WHERE co.contype='f' AND co.confrelid='public.referral_partners'::regclass
    AND co.conrelid<>'public.referral_program_links'::regclass LOOP
  IF cardinality(v_fk.conkey)<>1 THEN RAISE EXCEPTION 'qa_cleanup_unknown_fk'; END IF;
  EXECUTE format('SELECT count(*) FROM %s WHERE %I=$1',v_fk.conrelid::regclass,v_fk.attname)
   INTO v_refs USING v_partner;
  IF v_refs<>0 THEN RAISE EXCEPTION 'qa_cleanup_business_dependency'; END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE contype='f' AND confrelid='public.referral_program_links'::regclass)
 OR (SELECT count(*) FROM public.referral_program_links WHERE partner_id=v_partner)>1
 OR EXISTS(SELECT 1 FROM public.referral_program_links WHERE partner_id=v_partner AND created_at<to_timestamp({after}))
 THEN RAISE EXCEPTION 'qa_cleanup_link_dependency'; END IF;
 DELETE FROM public.referral_program_links WHERE partner_id=v_partner AND created_at>=to_timestamp({after});
 DELETE FROM public.referral_partners WHERE id=v_partner AND created_by='{uid}'::uuid;
END $qa_cleanup$;"""
