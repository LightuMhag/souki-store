create table if not exists public.store_state (
  id text primary key check (id = 'main'),
  record jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.store_state enable row level security;
revoke all on public.store_state from public, anon, authenticated;
grant all on public.store_state to service_role;
