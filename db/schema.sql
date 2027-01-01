-- Applied at every boot, so every statement must be safe to repeat.

-- A run as WE know it. The city reuses ids such as R-1, so `id` is ours and `run_id` is theirs.
create table if not exists runs (
  id uuid primary key default gen_random_uuid(),
  city_url text not null,
  run_id text not null,
  status text not null default 'JOINING',            -- JOINING | RUNNING | ENDED
  starts_at timestamptz, ends_at timestamptz,
  seconds_per_minute numeric,
  created_at timestamptz not null default now()
);
create index if not exists runs_lookup on runs (city_url, run_id, created_at desc);

create table if not exists run_banks (
  run uuid not null references runs(id) on delete cascade,
  bank text not null, token text not null, connected boolean not null default false,
  primary key (run, bank)
);

-- Saved before we answer 200. (run, n) makes a repeated event harmless.
create table if not exists events (
  run uuid not null references runs(id) on delete cascade,
  n integer not null, kind text not null, at timestamptz, payload jsonb not null,
  processed_at timestamptz, attempts integer not null default 0, last_error text,
  received_at timestamptz not null default now(),
  primary key (run, n)
);

create table if not exists cases (
  id uuid primary key default gen_random_uuid(),
  run uuid not null references runs(id) on delete cascade,
  city_case_id text,                                 -- K-1; null for a message that only got a reply
  status text not null default 'OPEN',               -- OPEN | WAITING | CLOSED | REPLIED | FAILED
  intent text, outcome text, summary text,
  customer_id text, customer_name text, home_bank text,
  claimed_amount integer, stolen_amount integer, frozen_amount integer not null default 0,
  confidence numeric,                                -- 0..1
  urgent boolean not null default false,
  unsure jsonb not null default '[]',                -- string[]: what the system was unsure about
  message_to_caller text, report_to_bank text,
  state jsonb not null default '{}',                 -- CaseState, what the engine needs to resume
  opened_at timestamptz not null default now(), updated_at timestamptz not null default now(), closed_at timestamptz
);
create index if not exists cases_run on cases (run, status);

create table if not exists case_messages (
  run uuid not null references runs(id) on delete cascade,
  message_id text not null, case_id uuid references cases(id) on delete cascade,
  customer_id text, bank text, payload jsonb not null, at timestamptz,
  primary key (run, message_id)
);

-- Which banks a case touches, and how. This is what the portal's access check reads.
create table if not exists case_banks (
  case_id uuid not null references cases(id) on delete cascade,
  bank text not null, role text not null,            -- HOME (caller's bank) | HOLDER (money passed through)
  primary key (case_id, bank, role)
);

-- The audit trail: every step in order, with its time, result and reason.
create table if not exists steps (
  id bigint generated always as identity primary key,
  case_id uuid not null references cases(id) on delete cascade,
  at timestamptz not null default now(), city_at timestamptz,
  kind text not null,                                -- UNDERSTAND|LOOKUP|TRACE|ASSESS|RULE|DECIDE|ACTION|RESULT|ERROR|CLOSE|REPLY|LINK
  title text not null, detail text,
  result text,                                       -- OK | FAILED | PENDING | REJECTED
  bank text,                                         -- bank whose data this step shows; null = no bank data
  documents jsonb not null default '[]', evidence jsonb not null default '[]',
  data jsonb not null default '{}'
);
create index if not exists steps_case on steps (case_id, id);

create table if not exists actions (
  id uuid primary key default gen_random_uuid(),     -- also the Idempotency-Key
  case_id uuid not null references cases(id) on delete cascade,
  purpose text not null,                             -- stable name; (case_id, purpose) stops a second send
  city_action_id text, type text not null, request jsonb not null,
  status text not null default 'SENDING',            -- SENDING | PENDING | DONE | FAILED
  result jsonb, ready_at timestamptz, attempts integer not null default 0,
  created_at timestamptz not null default now(), finished_at timestamptz,
  unique (case_id, purpose)
);

create table if not exists freezes (
  run uuid not null references runs(id) on delete cascade,
  freeze_id text not null, case_id uuid references cases(id) on delete cascade,
  account_id text not null, bank text not null, amount integer not null,
  kind text, status text not null, basis text, evidence jsonb not null default '[]',
  expires_at timestamptz, updated_at timestamptz not null default now(),
  primary key (run, freeze_id)
);

-- Stolen money, hop by hop.
create table if not exists case_transfers (
  case_id uuid not null references cases(id) on delete cascade,
  ref text not null, from_account text, to_account text, from_bank text, to_bank text,
  amount integer not null, stolen_part integer not null, hop integer not null, at timestamptz,
  primary key (case_id, ref)
);

create table if not exists case_links (
  a uuid not null references cases(id) on delete cascade, b uuid not null references cases(id) on delete cascade,
  account_id text not null, primary key (a, b, account_id)
);

-- Rule changes apply to one run only; the base rules live in data/policies.json.
create table if not exists run_policies (
  run uuid not null references runs(id) on delete cascade,
  document_id text not null, bank text not null, withdrawn text, body text, policy jsonb not null,
  created_at timestamptz not null default now(), primary key (run, document_id)
);

create table if not exists llm_calls (
  id bigint generated always as identity primary key,
  case_id uuid references cases(id) on delete cascade, purpose text not null, model text not null,
  input_tokens integer not null default 0, output_tokens integer not null default 0,
  cost_usd numeric(12,8) not null default 0, ms integer, ok boolean not null, error text,
  at timestamptz not null default now()
);

create table if not exists banks (
  id text primary key, name text not null
);
insert into banks (id, name) values ('BCB','Byte City Bank'),('DOEL','Doel Wallet'),('NEON','Neon Bank'),
  ('OHB','Old Harbour Bank'),('SKY','Skyline Bank') on conflict do nothing;
alter table banks add column if not exists portal_status text not null default 'APPROVED' check (portal_status in ('APPROVED','SUSPENDED'));

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique, name text not null, password_hash text not null,
  role text not null check (role in ('ADMIN','OFFICER')),
  bank text references banks(id),                    -- null only for ADMIN
  status text not null default 'PENDING' check (status in ('PENDING','APPROVED','SUSPENDED')),
  created_at timestamptz not null default now()
);
create table if not exists sessions (
  token_hash text primary key, user_id uuid not null references users(id) on delete cascade, expires_at timestamptz not null
);

create table if not exists notices (
  id uuid primary key default gen_random_uuid(),
  bank text not null references banks(id), title text not null, body text not null,
  updated_by uuid references users(id), updated_at timestamptz not null default now()
);

-- What an officer says a decision should have been, and why. Later cases at the same bank use it.
create table if not exists corrections (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  bank text not null references banks(id),           -- the bank of the account
  account_id text not null, account_type text not null,
  decided text not null check (decided in ('FREEZE','WATCH','LEAVE')),   -- what the system said on its own
  should_be text not null check (should_be in ('FREEZE','WATCH','LEAVE')),
  signals jsonb not null default '[]',               -- {name, weight}[] at that time
  reason text not null,
  created_by uuid references users(id), created_at timestamptz not null default now(),
  unique (case_id, account_id)
);

-- Supabase exposes `public` over its own REST API. RLS with no policy closes that door;
-- our server connects as the table owner and is not affected.
do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;
