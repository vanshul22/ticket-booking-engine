# Interview talking points

## 30-second summary

"Thousands of users compete for the same seats. Postgres is the source of truth. A hold is a row with an expiry time, claimed atomically. I implemented pessimistic, optimistic and Redlock strategies behind one interface, plus a deliberately broken one so the load test proves it can detect double booking. Payments arrive by signed webhooks that are safe to deliver any number of times."

## The race

```
A: read seat 12 -> free
B: read seat 12 -> free
A: write held by A
B: write held by B      <- both told "it's yours"
```

A transaction alone does not fix this under `READ COMMITTED`, because the decision was based on an unlocked read.

## Strategies

| | Pessimistic | Optimistic | Redlock |
|---|---|---|---|
| Mechanism | `SELECT ... FOR UPDATE NOWAIT` | `UPDATE ... WHERE version = ?` | Majority lock on 3 Redis nodes, then a guarded `UPDATE` |
| Loser finds out | At the lock | At the write (or the read) | Before touching Postgres |
| Holds a DB lock while deciding | Yes | No | No |
| Best when | Conflicts are common and the work is short | Conflicts are rare | The database needs shielding from a stampede |
| Cost | Connection held for the whole decision | Wasted work on conflict | Extra infrastructure and round trips |

**`NOWAIT` vs waiting vs `SKIP LOCKED`:** `NOWAIT` fails at once, which is right for "I want seat 12". Plain waiting lets one hot seat occupy the whole connection pool. `SKIP LOCKED` suits "give me any 2 seats", and the expiry sweeper uses it so several instances never fight over a row.

**Deadlocks:** two users each want seats 1 and 2 and lock them in opposite order. Every path here locks in one global order: hold first, then seats by ascending id.

**Why not `SERIALIZABLE`?** It also works, but conflicts surface as errors to retry, and hot rows cause many retries.

## Redlock: say the weakness before they ask

- The lock expires on a timer. A process paused by garbage collection can wake up believing it still owns it.
- The test `without a database guard, an expired lock double-books` reproduces this.
- Fix: the resource must check. Here the `UPDATE` re-checks that the seat is claimable, doing the job of a *fencing token*.
- Safety also depends on clocks and persistence (see [WAL.md](WAL.md)). Martin Kleppmann's "How to do distributed locking" and Salvatore Sanfilippo's reply cover both sides.
- So in this design Redlock is a **performance** tool, and correctness comes from Postgres.

## Holds and expiry

- The **hold** lasts minutes and lives in Postgres. The **lock** lasts milliseconds and lives in Redis. Do not confuse them.
- Expiry works two ways: *lazy* (a lapsed seat is claimable at once) and a *sweeper* (tidies state). Correctness never depends on the sweeper running.
- All time comparisons use the database clock.
- Redis key-expiry notifications were avoided: delivery is not guaranteed.

## Idempotent webhooks

1. Verify the HMAC over the raw body, including a timestamp to stop replays.
2. In **one transaction**: insert the event id (`ON CONFLICT DO NOTHING`), apply the effect, store the outcome.
3. A concurrent duplicate blocks on the unique index until the first finishes.
4. If processing fails, the id rolls back too, so the retry is processed normally.

Providers deliver *at least once*; this makes the *effect* happen once. It also handles two event ids for one payment, a second charge, a wrong amount, out-of-order events and late payments.

## Surge pricing

- **Steps by occupancy** (1.0, 1.25, 1.5, 2.0): easy to explain. The cost is price cliffs, where one sale moves the price. A smooth curve removes cliffs but is harder to justify to a buyer.
- **Rush premium** of 0.25 only above 50% occupancy. Attempt counts react fast but bots can inflate them, so their influence is gated and capped.
- Quoted once and frozen on the hold, so the price never changes during checkout.
- Occupancy is cached for one second. Stale is acceptable for price, never for inventory.
- The result is clamped, so a bug in the policy cannot produce an absurd price.
- Weakness: someone can hold many seats without paying to push occupancy up. The TTL and rate limit slow this down; a per-user cap on active holds would help more.

## Late payments

"The money arrived after the hold expired. What now?" Honour it only if the buyer paid in time, did not release the hold, the seats are still free, and the delay is under 15 minutes. Otherwise refund.

- Checking the seats and booking them happen under row locks in one transaction.
- "Paid in time" trusts the provider's timestamp, which is covered by the signature. Provider and database clocks can differ slightly at the boundary.

## Traffic spikes

| Layer | Behaviour when overloaded |
|---|---|
| Token bucket per user (Redis) | `429`; fails open if Redis is down |
| Queue limit on the DB pool | `503` with `Retry-After`, instead of slow timeouts |
| `NOWAIT` / Redis lock | Losers leave immediately |
| Cluster workers | Shows coordination works across processes |

## "How would you scale further?"

- A **virtual waiting room** that admits users at the rate the system can serve.
- Cache the seat map and push updates, since reads far outnumber writes.
- Partition by event id: events never share seats.
- Connection pooling (PgBouncer) in front of Postgres.
- A worker that performs the refunds recorded in `refunds`.

## Known gaps (be honest)

- No authentication: the user id comes from the request.
- Creating a hold has no idempotency key; a client that retries after a lost response sees its own seats as taken until the TTL ends.
- One Postgres instance, no standby.
- The per-user rate limit does not stop a bot that invents user ids.
