begin;
set local search_path = roomstep, pg_catalog;

-- BEGIN PORTABLE
create table rl_presence (
  room text not null,
  seat text not null,
  seen bigint not null,
  revision integer not null,
  discarded integer not null default 0,
  primary key(room, seat),
  foreign key(room, seat) references rl_seats(room, seat) on delete cascade
);
-- Keep negative receipts outside the simulation journal, even across checkpoints.
create table rl_paused_ops (
  room text not null,
  seat text not null,
  op text not null,
  digest text not null,
  primary key(room, seat, op),
  foreign key(room, seat) references rl_seats(room, seat) on delete cascade
);
-- END PORTABLE

alter table rl_presence enable row level security;
alter table rl_paused_ops enable row level security;
revoke all on rl_presence, rl_paused_ops from public, anon, authenticated;
commit;
