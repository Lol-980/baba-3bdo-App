create table baba_private.mobile_drive (
  singleton boolean primary key default true check (singleton),
  account text not null,
  credential text not null,
  generation uuid not null default gen_random_uuid(),
  uploaded_at timestamptz,
  uploaded_day date
);
create table baba_private.mobile_drive_links (
  state_hash bytea primary key,
  verifier text not null,
  expires_at timestamptz not null
);
alter table baba_private.mobile_drive enable row level security;
alter table baba_private.mobile_drive_links enable row level security;

create function public.baba_mobile_drive_prepare(device_secret text, state_code text, verifier_value text)
returns void language plpgsql security definer set search_path='' as $$
begin
  if baba_private.mobile_role(device_secret) is distinct from 'tablet' then
    raise exception using errcode='42501', message='tablet access required';
  end if;
  delete from baba_private.mobile_drive_links where expires_at <= now();
  insert into baba_private.mobile_drive_links values (extensions.digest(state_code,'sha256'),verifier_value,now()+interval '10 minutes');
end $$;

create function public.baba_mobile_drive_claim(state_code text)
returns text language sql security definer set search_path='' as $$
  delete from baba_private.mobile_drive_links
  where state_hash=extensions.digest(state_code,'sha256') and expires_at > now()
  returning verifier
$$;

create function public.baba_mobile_drive_set(account_name text, encrypted_credential text)
returns void language sql security definer set search_path='' as $$
  insert into baba_private.mobile_drive(singleton,account,credential) values(true,account_name,encrypted_credential)
  on conflict(singleton) do update set account=excluded.account,credential=excluded.credential,
    generation=excluded.generation,uploaded_at=null,uploaded_day=null
$$;

create function public.baba_mobile_drive_job(device_secret text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  row baba_private.mobile_drive%rowtype;
  current_day date := (now() at time zone 'Africa/Cairo')::date;
begin
  if baba_private.mobile_role(device_secret) is distinct from 'tablet' then
    raise exception using errcode='42501', message='tablet access required';
  end if;
  select * into row from baba_private.mobile_drive where singleton;
  if row.credential is null then return jsonb_build_object('connected',false); end if;
  return jsonb_build_object('connected',true,'account',row.account,'uploaded_at',row.uploaded_at,'day',current_day,
    'generation',row.generation,'credential',case when row.uploaded_day is distinct from current_day then row.credential else null end,
    'snapshot',case when row.uploaded_day is distinct from current_day then
      (select snapshot from baba_private.mobile_workspace where singleton) else null end);
end $$;

create function public.baba_mobile_drive_done(link_id uuid, backup_day date)
returns timestamptz language sql security definer set search_path='' as $$
  update baba_private.mobile_drive set uploaded_at=now(),uploaded_day=backup_day
  where singleton and generation=link_id returning uploaded_at
$$;

revoke all on function public.baba_mobile_drive_prepare(text,text,text),public.baba_mobile_drive_claim(text),
  public.baba_mobile_drive_set(text,text),public.baba_mobile_drive_job(text),public.baba_mobile_drive_done(uuid,date)
  from public,anon,authenticated;
grant execute on function public.baba_mobile_drive_prepare(text,text,text),public.baba_mobile_drive_claim(text),
  public.baba_mobile_drive_set(text,text),public.baba_mobile_drive_job(text),public.baba_mobile_drive_done(uuid,date)
  to service_role;
