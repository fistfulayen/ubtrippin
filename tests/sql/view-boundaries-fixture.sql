-- Only synthetic data in the empty database created by the Python runner.
create table public.profiles(id uuid primary key,full_name text,avatar_url text,public_username text,email text);
create table public.family_members(family_id uuid,user_id uuid,accepted_at timestamptz);
create table public.trips(id uuid primary key,user_id uuid);
create table public.trip_collaborators(trip_id uuid,user_id uuid,accepted_at timestamptz);
create table public.feedback(user_id uuid);
alter table public.profiles enable row level security;
alter table public.family_members enable row level security;
alter table public.trips enable row level security;
alter table public.trip_collaborators enable row level security;
alter table public.feedback enable row level security;
create policy profiles_own on public.profiles for select to authenticated using(id=auth.uid());
grant select on public.profiles to authenticated,service_role;
grant select on public.family_members,public.trips,public.trip_collaborators,public.feedback to service_role;
insert into public.profiles select ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'synthetic-'||n,null,'user-'||n,'synthetic-'||n||'@example.invalid' from generate_series(1,7) n;
insert into public.family_members values ('00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000001',now()),('00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000002',now()),('00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000003',null);
insert into public.trips values ('00000000-0000-4000-8000-000000000044','00000000-0000-4000-8000-000000000004'),('00000000-0000-4000-8000-000000000055','00000000-0000-4000-8000-000000000005');
insert into public.trip_collaborators values ('00000000-0000-4000-8000-000000000044','00000000-0000-4000-8000-000000000001',now()),('00000000-0000-4000-8000-000000000055','00000000-0000-4000-8000-000000000001',null);
insert into public.feedback values ('00000000-0000-4000-8000-000000000006');
