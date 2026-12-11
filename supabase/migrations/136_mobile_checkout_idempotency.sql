-- Android app: makes POST /api/v1/checkout safe to retry (same Idempotency-Key -> same order and payment page).
-- Only the server (service role) touches this table.
begin;

create table if not exists public.mobile_checkout_requests (
  idempotency_key text primary key,
  buyer_id        text not null references public.profiles(id) on delete cascade,
  order_id        uuid not null references public.orders(id) on delete cascade,
  payment_url     text not null,
  total           integer not null,
  created_at      timestamptz not null default now()
);

create index if not exists idx_mobile_checkout_requests_buyer on public.mobile_checkout_requests(buyer_id, created_at desc);

alter table public.mobile_checkout_requests enable row level security;
revoke all on public.mobile_checkout_requests from anon, authenticated;

commit;
