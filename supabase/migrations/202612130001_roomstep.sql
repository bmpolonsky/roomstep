-- The relay keeps room data in a dedicated schema.
-- Only the Edge Function's database role may read this schema.
begin;
create schema if not exists roomstep;
revoke all on schema roomstep from public, anon, authenticated;
set local search_path = roomstep, pg_catalog;

-- BEGIN PORTABLE
create table rl_rooms (
  id text primary key,
  game text not null,
  owner text not null,
  creator text not null,
  creation_hash text not null,
  mode text not null check (mode in ('fixed','migrate')),
  clock integer not null check (clock in (0,1)),
  leader text not null,
  instance text not null,
  epoch integer not null,
  lease_until bigint not null,
  expires bigint not null,
  head integer not null,
  tick integer not null,
  base_seq integer not null,
  base_tick integer not null,
  digest text not null
);
create index rl_expiry on rl_rooms(expires);
create table rl_seats (
  room text not null references rl_rooms(id) on delete cascade,
  seat text not null,
  subject text,
  ticket_hash text,
  primary key(room, seat),
  unique(room, subject),
  check ((subject is null) <> (ticket_hash is null))
);
create table rl_frames (
  room text primary key references rl_rooms(id) on delete cascade,
  payload text not null
);
create table rl_events (
  room text not null references rl_rooms(id) on delete cascade,
  seq integer not null,
  tick integer not null,
  seat text not null,
  op text not null,
  digest text not null,
  payload text,
  primary key(room, seq),
  unique(room, seat, op)
);
-- END PORTABLE

alter table rl_rooms enable row level security;
alter table rl_seats enable row level security;
alter table rl_frames enable row level security;
alter table rl_events enable row level security;
revoke all on all tables in schema roomstep from public, anon, authenticated;
commit;
