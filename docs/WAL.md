# Write-Ahead Logging (WAL) in this project

## The one rule

> The log record describing a change reaches durable storage **before** the changed data page does, and a commit is reported **only after** its commit record is durable.

Postgres changes data pages in memory and writes them to the table files later. What makes a commit safe is the WAL.

| Without a WAL | With a WAL |
|---|---|
| Every commit must flush many scattered 8 KB pages | Every commit flushes one sequential log |
| A crash mid-write leaves tables half updated | Recovery replays the log and repairs them |
| Each transaction pays for its own disk sync | One sync can cover many commits (*group commit*) |

## What happens when a hold is created

1. The transaction locks or updates seat rows **in shared memory** (the buffer pool).
2. Each change appends a WAL record to the WAL buffer. Every record has an **LSN** (log sequence number), its byte position in the log.
3. `COMMIT` appends a commit record and flushes the WAL up to that LSN (`fsync`).
4. Only now does the API answer `201`.
5. Later, the background writer or a **checkpoint** writes the dirty pages to the table files.

If the server dies between steps 4 and 5, recovery replays the WAL from the last checkpoint and the hold is there.

## Checkpoints and recovery

- A **checkpoint** flushes all dirty pages and records a *redo point*. Recovery starts there, and older WAL segments (16 MB files) can be recycled.
- Frequent checkpoints mean fast recovery but more write traffic.
- **Full-page writes:** the first change to a page after a checkpoint logs the whole page. This protects against a torn page (half old, half new). It is why WAL volume jumps right after a checkpoint, and why `npm run compare` runs `CHECKPOINT` before every strategy.
- Postgres recovery is **redo only**. It has no undo log. Rows written by an unfinished transaction are simply never visible (MVCC), and vacuum removes them later. MySQL InnoDB, by contrast, keeps both a redo log and an undo log.

## Locks are not free

`SELECT ... FOR UPDATE` records the lock in the row's header. That modifies the page, so it **writes WAL** even though no column changed. A failed optimistic attempt also leaves WAL and dead row versions behind. A request rejected by Redis writes nothing to Postgres.

`npm run compare` prints a `WAL KB` row. Read it next to `holds granted`, since a strategy that grants more holds does more real work. Treat a single run with caution: autovacuum and full-page writes add noise, and in trial runs the ranking of the three safe strategies changed from run to run. To attribute WAL to individual statements, use the `wal_bytes` column of `pg_stat_statements`.

The `seats` table uses `fillfactor = 70` and indexes none of the columns that change. That allows **HOT updates**, which skip index maintenance and log less.

## Durability is a dial: `synchronous_commit`

| Setting | `COMMIT` returns after | Risk |
|---|---|---|
| `off` | WAL is in memory | A crash loses the most recent commits (up to about 3 × `wal_writer_delay`). No corruption. |
| `local` | WAL flushed on this server | A lost disk loses data |
| `on` (default) | Flushed locally, and on synchronous standbys if configured | Slower commits |
| `remote_apply` | Standby has also replayed it | Slowest; reads on the standby are up to date |

It can be set per transaction, so a booking can be fully durable while a page-view counter is not:

```sql
SET LOCAL synchronous_commit = off;
```

`fsync = off` is a different and far more dangerous setting: it can corrupt the whole database.

### See it yourself

```bash
npm run wal:crash
```

It runs a burst of inserts, kills Postgres with `SIGKILL`, restarts it, and counts acknowledged commits that disappeared. With `on` the count must be zero. With `off` you will usually see losses.

Limit of this demo: killing a process is not pulling the power cord. The operating system survives, so data already handed to it is safe even before `fsync`.

## Change data capture: reading the WAL

With `wal_level = logical`, Postgres can decode the WAL back into row changes. Debezium and logical replication work this way.

```bash
npm run wal:tail            # booking messages only
npm run wal:tail -- --all   # every row change
npm run wal:tail -- --drop  # remove the replication slot
```

### The dual-write problem

After a booking we may want to email a ticket. Both obvious approaches fail:

- Commit, then publish: a crash in between means the event is **lost**.
- Publish, then commit: a rollback means we announced a booking that **never happened**.

This project calls `pg_logical_emit_message(true, 'booking', ...)` inside the booking transaction. The message is written into the WAL and is delivered **only if that transaction commits**. It is a transactional outbox with no outbox table.

Trade-off against a real outbox table: you cannot query past messages with SQL, and a consumer only receives what was written after its slot was created.

### Replication slots

- A slot is the consumer's durable bookmark. Postgres keeps WAL until the consumer confirms it.
- `wal:tail` peeks, handles, then advances. A crash in between redelivers the batch, so delivery is **at-least-once** and consumers must be idempotent.
- A forgotten slot keeps WAL forever and can fill the disk. `docker-compose.yml` caps this with `max_slot_wal_keep_size`; past the cap the slot is invalidated.

## The same log, used elsewhere

- **Streaming replication:** a standby receives the WAL and replays it. Read replicas can serve the seat map, but they lag, so availability checks stay on the primary.
- **Point-in-time recovery:** a base backup plus archived WAL restores the database to any moment.

## Redis has a related idea, with a catch

Redis can persist writes to an **append-only file** (AOF). Unlike a WAL, Redis executes the command first and logs it afterwards, and `appendfsync everysec` can lose about a second of writes.

That matters for Redlock: if a node crashes, forgets a lock and restarts, a second client can reach a majority. Remedies are `appendfsync always` (slower) or keeping a crashed node offline longer than the longest lock TTL. This is one more reason the database write re-checks the seat.

## Interview questions

**Why is a WAL faster than writing tables directly?** Sequential appends and shared syncs, with random page writes deferred and batched.

**The server crashed right after returning 201. Is the booking safe?** Yes with `synchronous_commit = on` and storage that honours `fsync`.

**What is lost if that disk is destroyed?** Everything on it, unless the WAL was replicated or archived elsewhere.

**How do you publish events reliably?** Write them in the same transaction (outbox table or logical message), then read them from the WAL. Consumers deduplicate.
