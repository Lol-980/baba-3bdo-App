-- The mobile workspace is independent of the existing Windows backup.
create table baba_private.mobile_workspace (
  singleton boolean primary key default true check (singleton),
  revision bigint not null default 0,
  snapshot jsonb,
  updated_at timestamptz
);
insert into baba_private.mobile_workspace default values;

create table baba_private.mobile_devices (
  secret_hash bytea primary key,
  role text not null check (role in ('tablet', 'viewer')),
  linked_at timestamptz not null default now()
);
create unique index mobile_one_tablet on baba_private.mobile_devices(role) where role = 'tablet';

create table baba_private.mobile_codes (
  secret_hash bytea primary key,
  purpose text not null check (purpose in ('tablet', 'viewer')),
  expires_at timestamptz not null
);
alter table baba_private.mobile_workspace enable row level security;
alter table baba_private.mobile_devices enable row level security;
alter table baba_private.mobile_codes enable row level security;

create function baba_private.mobile_role(device_secret text) returns text
language sql stable set search_path = '' as $$
  select role from baba_private.mobile_devices
  where secret_hash = extensions.digest(device_secret, 'sha256')
$$;

create function public.baba_mobile_register(device_secret text, pairing_code text default null, tablet boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  wanted text := case when tablet then 'tablet' else 'viewer' end;
  existing text;
  used bytea;
begin
  if device_secret is null or device_secret !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid device';
  end if;
  -- Keep registration, acknowledgements and one-time-code redemption atomic.
  perform 1 from baba_private.mobile_workspace where singleton for update;
  existing := baba_private.mobile_role(device_secret);
  if existing = wanted then return jsonb_build_object('role', existing); end if;
  if existing is not null or (tablet and exists(select 1 from baba_private.mobile_devices where role = 'tablet')) then
    raise exception using errcode = '23505', message = 'device already linked';
  end if;

  if not (tablet and coalesce(baba_private.can_backup(), false)) then
    delete from baba_private.mobile_codes
      where secret_hash = extensions.digest(lower(replace(trim(pairing_code), '-', '')), 'sha256')
        and purpose = wanted and expires_at > statement_timestamp()
      returning secret_hash into used;
    if used is null then raise exception using errcode = '42501', message = 'invalid or expired code'; end if;
  end if;

  insert into baba_private.mobile_devices(secret_hash,role)
  values (extensions.digest(device_secret,'sha256'), wanted);
  return jsonb_build_object('role', wanted);
end $$;

create function public.baba_mobile_pair_code(device_secret text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  code text := encode(extensions.gen_random_bytes(8), 'hex');
begin
  if baba_private.mobile_role(device_secret) is distinct from 'tablet' then
    raise exception using errcode = '42501', message = 'tablet access required';
  end if;
  perform 1 from baba_private.mobile_workspace where singleton for update;
  delete from baba_private.mobile_codes where expires_at <= statement_timestamp() or purpose = 'viewer';
  insert into baba_private.mobile_codes values (extensions.digest(code,'sha256'),'viewer',now()+interval '10 minutes');
  return substr(code,1,4)||'-'||substr(code,5,4)||'-'||substr(code,9,4)||'-'||substr(code,13,4);
end $$;

create function public.baba_mobile_pull(device_secret text, known_revision bigint default -1) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  device_role text := baba_private.mobile_role(device_secret);
  row baba_private.mobile_workspace%rowtype;
begin
  if device_role is null then
    raise exception using errcode = '42501', message = 'device access required';
  end if;
  select * into strict row from baba_private.mobile_workspace where singleton;
  return jsonb_build_object('role',device_role,'revision',row.revision,'updated_at',row.updated_at,
    'data',case when row.revision <> known_revision then row.snapshot else null end);
end $$;

create function public.baba_mobile_push(device_secret text, expected_revision bigint, new_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  row baba_private.mobile_workspace%rowtype;
begin
  if baba_private.mobile_role(device_secret) is distinct from 'tablet' then
    raise exception using errcode = '42501', message = 'tablet access required';
  end if;
  if jsonb_typeof(new_data) is distinct from 'object' or octet_length(new_data::text) > 12000000 then
    raise exception using errcode = '22023', message = 'invalid backup size';
  end if;
  select * into strict row from baba_private.mobile_workspace where singleton for update;
  if row.snapshot is distinct from new_data then
    if row.revision is distinct from expected_revision then
      raise exception using errcode = '23505', message = 'revision conflict';
    end if;
    update baba_private.mobile_workspace
      set revision = revision + 1, snapshot = new_data, updated_at = clock_timestamp()
      where singleton returning * into row;
  end if;
  return jsonb_build_object('revision', row.revision, 'updated_at', row.updated_at);
end $$;

revoke all on function baba_private.mobile_role(text) from public, anon, authenticated;
revoke all on function public.baba_mobile_register(text,text,boolean), public.baba_mobile_pair_code(text),
  public.baba_mobile_pull(text,bigint), public.baba_mobile_push(text,bigint,jsonb) from public;
grant execute on function public.baba_mobile_register(text,text,boolean), public.baba_mobile_pair_code(text),
  public.baba_mobile_pull(text,bigint), public.baba_mobile_push(text,bigint,jsonb) to anon, authenticated;
