create table if not exists premium_entitlements (
  user_id     text primary key,
  plan        text not null,
  source      text not null default 'web',
  starts_at   timestamptz not null default now(),
  expires_at  timestamptz,
  updated_at  timestamptz not null default now()
);

create table if not exists payment_intents (
  id            uuid primary key default gen_random_uuid(),
  user_id       text not null,
  plan          text not null,
  currency      text not null check (currency in ('SOL','LTC')),
  amount_inr    integer not null,
  amount_crypto numeric(20,8) not null,
  address       text not null,
  status        text not null default 'pending'
                check (status in ('pending','approved','expired','rejected')),
  tx_id         text,
  last_sig      text,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null,
  settled_at    timestamptz
);

create index if not exists payment_intents_user_idx
  on payment_intents (user_id, created_at desc);

create table if not exists payment_ledger (
  tx_id         text primary key,
  currency      text not null,
  intent_id     uuid references payment_intents(id) on delete set null,
  amount_crypto numeric(20,8),
  seen_at       timestamptz not null default now()
);