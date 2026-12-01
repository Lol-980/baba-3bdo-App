-- A one-time setup form can install OAuth credentials without exposing a dashboard login.
create table baba_private.mobile_drive_setup_codes (
  code_hash bytea primary key,
  expires_at timestamptz not null
);
alter table baba_private.mobile_drive_setup_codes enable row level security;

create function public.baba_mobile_drive_config()
returns jsonb language sql stable security definer set search_path='' as $$
  select decrypted_secret::jsonb
  from vault.decrypted_secrets
  where name = 'baba_3bdo_google_drive_config'
$$;

create function public.baba_mobile_drive_install(
  setup_secret text,
  oauth_client_id text,
  oauth_client_secret text
)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  used_code bytea;
  existing_id uuid;
  existing_config jsonb;
  config jsonb;
begin
  if setup_secret is null or setup_secret !~ '^[a-f0-9]{64}$'
    or oauth_client_id is null or oauth_client_id !~ '^[a-zA-Z0-9_-]{10,210}\.apps\.googleusercontent\.com$'
    or oauth_client_secret is null or oauth_client_secret !~ '^GOCSPX-[a-zA-Z0-9_-]{10,120}$'
  then
    raise exception using errcode='22023', message='invalid OAuth setup fields';
  end if;

  perform 1 from baba_private.mobile_workspace where singleton for update;
  if exists (select 1 from baba_private.mobile_drive where singleton) then
    raise exception using errcode='42501', message='a Drive account is already linked';
  end if;
  delete from baba_private.mobile_drive_setup_codes
    where code_hash=extensions.digest(setup_secret,'sha256') and expires_at > now()
    returning code_hash into used_code;
  if used_code is null then
    raise exception using errcode='42501', message='invalid or expired setup code';
  end if;
  select id, decrypted_secret::jsonb into existing_id, existing_config
    from vault.decrypted_secrets where name='baba_3bdo_google_drive_config';
  config := jsonb_build_object(
    'client_id', oauth_client_id,
    'client_secret', oauth_client_secret,
    'encryption_key', coalesce(existing_config->>'encryption_key', encode(extensions.gen_random_bytes(32),'base64'))
  );
  if existing_id is null then
    perform vault.create_secret(config::text, 'baba_3bdo_google_drive_config', 'OAuth configuration for BABA 3BDO Drive backups');
  else
    perform vault.update_secret(existing_id, config::text);
  end if;
  return true;
end $$;

revoke all on function public.baba_mobile_drive_config(),public.baba_mobile_drive_install(text,text,text)
  from public,anon,authenticated;
grant execute on function public.baba_mobile_drive_config(),public.baba_mobile_drive_install(text,text,text) to service_role;
