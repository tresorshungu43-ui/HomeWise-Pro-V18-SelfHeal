-- Schéma du pont de supervision HomeWise.
-- La RLS est activée sans politique publique : toutes les opérations doivent
-- passer par un backend authentifié qui applique les autorisations par rôle.

create table if not exists public.homewise_live_bridge (
  student_key text primary key,
  student_name text,
  matricule text,
  payload jsonb not null default '{}'::jsonb,
  decision jsonb,
  directive jsonb,
  last_merit_event jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists homewise_live_bridge_updated_at_idx
  on public.homewise_live_bridge (updated_at desc);

alter table public.homewise_live_bridge enable row level security;

comment on table public.homewise_live_bridge is
  'État de supervision étudiant; accès prévu exclusivement via un backend autorisé.';