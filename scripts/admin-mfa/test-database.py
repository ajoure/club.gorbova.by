"""Isolated PostgreSQL fixture. No network, production credentials or Auth service."""
import json, os, pathlib, shutil, subprocess, tempfile
root=pathlib.Path(__file__).resolve().parents[2]
pg=pathlib.Path(os.environ.get('PG_BIN','/opt/homebrew/opt/postgresql@17/bin'))
if not (pg/'initdb').exists():
    pg=pathlib.Path(subprocess.check_output(['pg_config','--bindir'],text=True).strip())
folder=pathlib.Path(tempfile.mkdtemp(prefix='admin-mfa-pg-'))
data=folder/'data'
def cmd(args,**kw): return subprocess.run([str(x) for x in args],check=True,capture_output=True,text=True,**kw)
def sql(text): return cmd([pg/'psql','-X','-v','ON_ERROR_STOP=1','-h',folder,'-p','5432','-d','postgres'],input=text).stdout

try:
    cmd([pg/'initdb','-D',data,'-A','trust','--no-locale'])
    cmd([pg/'pg_ctl','-D',data,'-l',folder/'server.log','-o',f"-k {folder} -c listen_addresses=''",'-w','start'])
    sql("""
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE ROLE authenticator;
CREATE SCHEMA auth; CREATE SCHEMA storage;
CREATE TABLE auth.users(id uuid PRIMARY KEY);
CREATE TABLE auth.mfa_factors(id uuid PRIMARY KEY,user_id uuid,status text,factor_type text);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid,factor_id uuid,aal text,not_after timestamptz);
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(auth.jwt()->>'sub','')::uuid$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT auth.jwt()->>'role'$$;
CREATE TYPE public.app_role AS ENUM('user','admin','superadmin','employee');
CREATE TABLE public.roles(id uuid PRIMARY KEY,code text);
CREATE TABLE public.user_roles_v2(user_id uuid,role_id uuid);
CREATE TABLE public.role_permissions(role_id uuid,permission_id uuid);
CREATE TABLE public.permissions(id uuid,code text);
CREATE FUNCTION public.get_admin_access(uuid) RETURNS TABLE(section_code text,resource_code text,access_level text) LANGUAGE sql AS $$SELECT 'contacts'::text,null::text,'manage'::text$$;
CREATE TABLE public.secret_records(value text); INSERT INTO public.secret_records VALUES('synthetic-only');
ALTER TABLE public.secret_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY baseline ON public.secret_records FOR ALL TO authenticated USING(true) WITH CHECK(true);
CREATE TABLE storage.objects(value text); ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE POLICY baseline ON storage.objects FOR ALL TO authenticated USING(true) WITH CHECK(true);
CREATE VIEW public.owner_view AS SELECT * FROM public.secret_records;
GRANT USAGE ON SCHEMA public,auth,storage TO anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public,storage TO authenticated,service_role;
CREATE FUNCTION public.test_assert(ok boolean) RETURNS void LANGUAGE plpgsql AS $$BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Assertion failed'; END IF; END$$;
""")
    sql((root/'tests/sql/fixtures/admin-mfa-helpers.sql').read_text())
    sql((root/'supabase/migrations/20261228210000_admin_mfa_boundary.sql').read_text())
    # Synthetic UUIDs only. None are identities from an actual project.
    uid='00000000-0000-0000-0000-000000000001';other='00000000-0000-0000-0000-000000000002'
    role='00000000-0000-0000-0000-000000000003';adm='00000000-0000-0000-0000-000000000004'
    factor='00000000-0000-0000-0000-000000000005';bad='00000000-0000-0000-0000-000000000006'
    session='00000000-0000-0000-0000-000000000007'
    sql(f"INSERT INTO auth.users VALUES('{uid}'),('{other}'); INSERT INTO public.roles VALUES('{role}','super_admin'),('{adm}','admin'); INSERT INTO public.user_roles_v2 VALUES('{uid}','{role}'),('{uid}','{adm}'); INSERT INTO auth.mfa_factors VALUES('{factor}','{uid}','verified','totp'),('{bad}','{uid}','unverified','totp'); INSERT INTO auth.sessions VALUES('{session}','{uid}','{factor}','aal2',null);")
    count=0
    def as_actor(aal='aal1',user=uid,role_name='authenticated',checks='SELECT public.test_assert(public.admin_mfa_allowed());',sid=session):
        global count
        claims=json.dumps({'role':role_name,'sub':user,'aal':aal,'session_id':sid})
        sql(f"BEGIN; SET LOCAL ROLE {role_name}; SET LOCAL request.jwt.claims='{claims}'; {checks.rstrip(';')}; ROLLBACK;");count+=1
    as_actor(checks="SELECT public.test_assert(public.admin_mfa_allowed()); SELECT public.test_assert(NOT (public.admin_mfa_status()->>'recovery')::boolean)")
    try: sql(f"SELECT private.admin_mfa_set_required('{uid}',true)");raise AssertionError('Enabled without trust')
    except subprocess.CalledProcessError as error:
        assert 'required' in error.stderr.lower(), error.stderr
        count+=1
    try: sql(f"SELECT private.admin_mfa_approve_factor('{uid}','{bad}')");raise AssertionError('Approved pending factor')
    except subprocess.CalledProcessError as error:
        assert 'required' in error.stderr.lower(), error.stderr
        count+=1
    sql(f"SELECT private.admin_mfa_approve_factor('{uid}','{factor}'); SELECT private.admin_mfa_set_required('{uid}',true)")
    denied=f"SELECT public.test_assert(NOT public.admin_mfa_allowed()); SELECT public.test_assert(NOT public.has_role_v2('{uid}','super_admin')); SELECT public.test_assert(NOT public.has_role_v2('{uid}','admin')); SELECT public.test_assert(NOT public.has_permission('{uid}','users.view')); SELECT public.test_assert((SELECT count(*)=0 FROM public.secret_records));"
    as_actor(checks=denied)
    for query in ["SELECT public.admin_mfa_pre_request()", "INSERT INTO public.secret_records VALUES('rejected')", "SELECT * FROM private.admin_mfa_requirement",f"SELECT private.admin_mfa_set_required('{uid}',false)",f"SELECT private.admin_mfa_approve_factor('{uid}','{bad}')"]:
        try: as_actor(checks=query);raise AssertionError('Protected operation admitted')
        except subprocess.CalledProcessError as error:
            assert any(word in error.stderr for word in ['permission denied', 'row-level security', 'Trusted second factor required']), error.stderr
            count+=1
    as_actor(aal='aal2',checks=f"SELECT public.test_assert(public.admin_mfa_allowed()); SELECT public.test_assert(public.has_role_v2('{uid}','admin')); SELECT public.test_assert((SELECT count(*)=1 FROM public.secret_records)); SELECT public.admin_mfa_pre_request(); INSERT INTO storage.objects VALUES('synthetic');")
    as_actor(user=other)
    as_actor(aal='aal2',sid='malformed',checks=denied)
    sql(f"UPDATE auth.mfa_factors SET status='verified' WHERE id='{bad}'; UPDATE auth.sessions SET factor_id='{bad}' WHERE id='{session}'")
    as_actor(aal='aal2',checks=denied)
    sql(f"UPDATE auth.sessions SET factor_id='{factor}',aal='aal1' WHERE id='{session}'")
    as_actor(aal='aal2',checks=denied)
    sql(f"UPDATE auth.sessions SET aal='aal2',not_after=now()-interval '1 minute' WHERE id='{session}'")
    as_actor(aal='aal2',checks=denied)
    sql(f"UPDATE auth.sessions SET not_after=null WHERE id='{session}'")
    as_actor(role_name='service_role',checks=f"SELECT public.test_assert(public.has_role_v2('{uid}','super_admin')); SELECT public.admin_mfa_pre_request()")
    sql(f"DELETE FROM auth.mfa_factors WHERE id='{factor}'")
    as_actor(aal='aal2',checks=denied)
    # Out-of-session rollback is independent of the blocked actor/session/factor.
    sql(f"SELECT private.admin_mfa_set_required('{uid}',false)")
    as_actor(aal='aal1',checks="SELECT public.test_assert(public.admin_mfa_allowed()); SELECT public.test_assert((SELECT count(*)=1 FROM public.secret_records)); SELECT public.test_assert((public.admin_mfa_status()->>'recovery')::boolean); SELECT public.admin_mfa_pre_request()")
    print(json.dumps({'native_pg':True,'checks':count,'passed':True,'production_calls':0}))
except subprocess.CalledProcessError as error:
    print(error.stderr)
    raise
finally:
    if (data/'postmaster.pid').exists(): cmd([pg/'pg_ctl','-D',data,'-m','fast','-w','stop'])
    shutil.rmtree(folder)
