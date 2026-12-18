-- One door for new app features: POST /api/v1/rpc/{function}.
-- The server only calls functions listed here, always puts the signed-in user's id into `user_param`
-- (the app cannot choose it), and only passes the parameters listed in `allowed_params`.
-- To give the app a new ability: write the SQL function, then add ONE row here. No website deploy needed.
--
-- RULE for every allowed function: it must take the user's id (`user_param`) and only read or change that
-- user's own data. The server uses the service role, so the function itself is the security check.
begin;

create table if not exists public.mobile_rpc_allowlist (
  function_name  text primary key check (function_name ~ '^[a-z_][a-z0-9_]{2,63}$'),
  user_param     text check (user_param is null or user_param ~ '^[a-z_][a-z0-9_]{0,63}$'),
  allowed_params text[] not null default '{}',
  enabled        boolean not null default true,
  note           text not null default '',
  created_at     timestamptz not null default now()
);

alter table public.mobile_rpc_allowlist enable row level security;
revoke all on public.mobile_rpc_allowlist from anon, authenticated;

-- Examples that already exist on the website (they filter by the user's id themselves).
insert into public.mobile_rpc_allowlist (function_name, user_param, allowed_params, note) values
  ('get_my_notifications', 'p_user_id', array['p_limit'], 'Notification list')
on conflict (function_name) do nothing;

commit;
