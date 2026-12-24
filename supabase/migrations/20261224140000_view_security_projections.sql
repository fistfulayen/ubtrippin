-- Preserve the view repair applied directly on 24 December 2026.
-- Source record: defense/releases/views-20261224/ubtrippin.sql
-- Source SHA-256: 281891131795ea25cc6aebd43c3570e61eedc68a4ecaf40f8915eaec580e9f6b
-- Only schema/view creation is made repeatable; filters, columns, view options
-- and grants match that repair. No underlying table privileges are added.
-- Safe to replay on an already-repaired database. Do not push unrelated pending
-- migrations to production to record this one.

-- Keep the restricted projections behind an unexposed schema. The caller
-- receives no grants on raw tables. Only the original columns are available.
create schema if not exists security_projections;
revoke all on schema security_projections from public,anon,authenticated,service_role;

create or replace view security_projections.shared_profiles with (security_barrier=true) as

select p.id,p.full_name,p.avatar_url,p.public_username
from public.profiles p
where auth.role()='service_role' or (auth.uid() is not null and (
 p.id=auth.uid() or public.is_family_member(p.id)
 or exists(select from public.trips t join public.trip_collaborators tc on tc.trip_id=t.id
           where t.user_id=p.id and tc.user_id=auth.uid() and tc.accepted_at is not null)
 or exists(select from public.feedback f where f.user_id=p.id)
));
revoke all on security_projections.shared_profiles from public,anon,authenticated,service_role;
grant select on security_projections.shared_profiles to authenticated,service_role;
create or replace view public.shared_profiles with (security_invoker=true,security_barrier=true)
 as select * from security_projections.shared_profiles;
revoke all on public.shared_profiles from public,anon,authenticated;
grant select on public.shared_profiles to authenticated,service_role;
