#!/usr/bin/env python3
"""Run only synthetic view contracts in a disposable, network-disabled PostgreSQL.

Usage: python3 scripts/verify-view-boundaries.py [retained-repair.sql]
Optional reference SQL is applied only inside this empty fixture database, then
compared to the new migration. Never connects to a linked or live database.
Requires Docker and an already-installed pgvector/pgvector:pg16 image.
"""
import json
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
NAME = "view-contract-" + uuid.uuid4().hex[:12]
MIGRATION = ROOT / "supabase/migrations/20261224140000_view_security_projections.sql"

def command(*args, input=None):
    return subprocess.run(args, input=input, text=True, capture_output=True, check=True).stdout.strip()

def sql(statement):
    return command("docker", "exec", "-i", NAME, "psql", "-U", "postgres",
                   "-v", "ON_ERROR_STOP=1", "-Atq", input=statement)

def query(role, statement, subject=""):
    return sql(f"set role {role}; set request.jwt.claim.role='{role}'; "
               f"set request.jwt.claim.sub='{subject}'; {statement}")

def denied(role, statement, subject=""):
    try:
        query(role, statement, subject)
    except subprocess.CalledProcessError as error:
        assert "permission denied" in error.stderr, error.stderr
    else:
        raise AssertionError(f"{role} unexpectedly permitted: {statement}")

def catalog():
    return sql("""select jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.reloptions,c.relacl,
        pg_get_viewdef(c.oid,true)) order by n.nspname,c.relname)
        from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where c.relkind='v' and n.nspname in ('public','security_projections');""")

def raw_access():
    return sql("""select jsonb_agg(jsonb_build_array(c.relname,c.relacl,c.relrowsecurity,
        a.attname,a.attacl) order by c.relname,a.attnum)
        from pg_class c join pg_namespace n on n.oid=c.relnamespace
        join pg_attribute a on a.attrelid=c.oid and a.attnum>0
        where c.relkind='r' and n.nspname='public';""")

def privileges(views):
    for role in ["anon", "authenticated"]:
        assert query(role, "select has_schema_privilege('security_projections','USAGE');") == "f"
        for view in views:
            assert query(role, f"select has_table_privilege('public.{view}',"
                "'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') or "
                f"has_any_column_privilege('public.{view}','INSERT,UPDATE');") == "f"
            if view != "station_daily_readings":
                denied(role, f"select * from security_projections.{view};")
    for view in views:
        opts = json.loads(sql(f"select to_json(reloptions) from pg_class where oid='public.{view}'::regclass;"))
        assert set(opts) == {"security_invoker=true", "security_barrier=true"}, opts

started = False
try:
    command("docker", "run", "--pull=never", "--name", NAME, "--rm", "--network", "none",
        "--memory", "256m", "--cpus", "1", "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
        "-d", "pgvector/pgvector:pg16")
    started = True
    for attempt in range(60):
        try:
            if "PostgreSQL init process complete" not in command("docker", "logs", NAME):
                raise RuntimeError("initializing")
            sql("select 1;")
            break
        except (subprocess.CalledProcessError, RuntimeError):
            time.sleep(0.1)
    else:
        raise RuntimeError("PostgreSQL did not become ready")
    sql("""create role anon; create role authenticated; create role service_role bypassrls;
        grant usage on schema public to anon,authenticated,service_role;
        create schema auth;
        create function auth.uid() returns uuid language sql stable as
          $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
        create function auth.role() returns text language sql stable as
          $$select current_setting('request.jwt.claim.role',true)$$;
        grant usage on schema auth to anon,authenticated,service_role;""")
    sql((ROOT / "tests/sql/view-boundaries-fixture.sql").read_text())
    family_sql = (ROOT / "supabase/migrations/20260304000002_rls_initplan_fix.sql").read_text()
    family = re.search(r"CREATE OR REPLACE FUNCTION public\.is_family_member\(target_user_id uuid\).*?\$\$;", family_sql, re.S)
    assert family, "Expected current family predicate in migration history"
    sql(family.group(0))
    prior = (ROOT / "supabase/migrations/20260903000000_security_boundary_hardening.sql").read_text()
    sql(prior[prior.index("DROP VIEW IF EXISTS public.shared_profiles;"):prior.index("-- Secondary senders")])
    sql("grant all on public.shared_profiles to authenticated,service_role;")
    before_raw = raw_access()
    reference = None
    if len(sys.argv) > 1:
        sql(Path(sys.argv[1]).read_text())
        reference = catalog()
    sql(MIGRATION.read_text())
    first = catalog()
    if reference is not None:
        assert first == reference, "Migration differs from retained production repair"
    sql(MIGRATION.read_text())
    assert catalog() == first, "Second application changed views or grants"
    assert raw_access() == before_raw, "Underlying table privileges or RLS changed"
    privileges(["shared_profiles"])
    viewer = "00000000-0000-4000-8000-000000000001"
    visible = "select string_agg(public_username,',' order by public_username) from public.shared_profiles;"
    assert query("authenticated", visible, viewer) == "user-1,user-2,user-4,user-6"
    assert query("service_role", "select count(*) from public.shared_profiles;") == "7"
    assert query("authenticated", "select count(*) from public.shared_profiles;") == "0"
    denied("anon", "select * from public.shared_profiles;")
    assert query("authenticated", "select count(*) from public.profiles;", viewer) == "1"
    denied("authenticated", "update public.shared_profiles set full_name='changed';", viewer)
    denied("authenticated", "delete from public.shared_profiles;", viewer)
    assert sql("select string_agg(column_name,',' order by ordinal_position) from information_schema.columns where table_schema='public' and table_name='shared_profiles';") == "id,full_name,avatar_url,public_username"
    # Family access requires both acceptances; collaboration requires acceptance.
    sql(f"update public.family_members set accepted_at=null where user_id='{viewer}';")
    assert query("authenticated", visible, viewer) == "user-1,user-4,user-6"
    sql("update public.trip_collaborators set accepted_at=null;")
    assert query("authenticated", visible, viewer) == "user-1,user-6"
    print(json.dumps({"passed": True, "referenceCompared": reference is not None,
        "idempotent": True, "rawPrivilegesUnchanged": True,
        "scope": "synthetic isolated PostgreSQL; no live database or deployment"}))
finally:
    if started:
        command("docker", "rm", "-f", NAME)
