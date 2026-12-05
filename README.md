# High-concurrency ticket booking engine

A BookMyShow-style booking system built around one problem: **thousands of people want the same seats at the same moment, and no seat may be sold twice.**

Node.js, TypeScript, Fastify, PostgreSQL and Redis. The band, venue and payments are all made up.

**Try it live: https://ticket-booking-engine-e3nd.onrender.com**
It runs on free hosting, so the first visit after a quiet spell can take about a minute to wake up. Demo bookings go back on sale after 15 minutes.

![Seat map with a held ticket: open, picked, held and sold seats, and a two minute countdown](docs/images/seat-map.png)

## What it does

| Problem | How it is handled |
|---|---|
| Two buyers claim one seat | `SELECT ... FOR UPDATE NOWAIT`, a version check, or Redlock with a database guard, switchable by setting |
| A buyer walks away mid-checkout | The hold has a time limit. Lapsed seats are claimable at once, and a sweeper tidies up |
| The payment notice arrives five times | The event id and the booking commit in one transaction, so the effect happens once |
| Payment arrives after the hold expired | Honoured only if the charge was in time and the seats are still free, otherwise refunded |
| Demand spikes | Per-user rate limit, `503` load shedding, and losers rejected without queueing |
| Prices should follow demand | Surge tiers, with the price frozen on the held ticket |
| Events must not be lost | Booking events are written into the PostgreSQL write-ahead log in the same transaction |

## How it fits together

```mermaid
flowchart LR
  B[Browser] -->|hold seats| A[API]
  P[Payment provider] -->|signed webhook| A
  A -->|rate limit, demand, locks| R[(Redis)]
  A -->|seats, holds, bookings| D[(PostgreSQL)]
  S[Expiry sweeper] --> D
  D -->|write-ahead log| C[Change data capture]
```

PostgreSQL is the source of truth. Redis makes things faster and protects the database, but correctness never depends on it. A primary key on booked seats is the last line of defence.

## Proof

The same stampede (2000 buyers, 200 seats, 100 at once, 4 server processes) against each strategy:

| | naive (broken on purpose) | pessimistic | optimistic | redlock |
|---|---|---|---|---|
| Seats promised to two buyers | **74** | 0 | 0 | 0 |
| Paid, then refunded | 77 | 0 | 0 | 0 |

One run on a busy four-core laptop, November 2026. Reproduce it with `npm run compare`. The `naive` column shows the test really can catch a double booking.

![Twenty buyers race for one seat: one wins and nineteen are turned away](docs/images/race.png)

## Guided demo

Add `?guide=1` to the address, or press **Start the guided demo**. A presenter bar walks through nine steps: hold seats, a rival buyer, a payment notice that arrives three times, a race of twenty buyers, surge prices, expiry and a late payment. Each step has a line to say, a button that does the action, and what to point at.

![The guided demo bar above the seat map and ticket](docs/images/guide.png)

For interviews, see the [demo script](docs/DEMO-SCRIPT.md) with timings and likely questions.

## Read more

- [Demo script for an interview](docs/DEMO-SCRIPT.md)
- [Run it step by step](docs/RUNBOOK.md)
- [Put it online for free](docs/DEPLOY.md)
- [Design decisions and interview talking points](docs/INTERVIEW.md)
- [Write-ahead logging, explained with this project](docs/WAL.md)

## Quick start

Needs Node 22+ and Docker.

```bash
npm install
npm run infra:up     # Postgres on 55432, three Redis nodes on 16379-16381
npm run db:reset     # one event, 200 seats
npm run dev          # http://127.0.0.1:4100
npm run build        # compile to dist/ (the hosted app runs this output)
```

Pick a strategy with the `STRATEGY` environment variable (default `pessimistic`).

PowerShell: `$env:STRATEGY = 'redlock'; npm run dev` · Bash: `STRATEGY=redlock npm run dev`

## Try it

PowerShell, in a second terminal:

```powershell
$hold = Invoke-RestMethod -Method Post http://127.0.0.1:4100/events/1/holds `
  -ContentType 'application/json' -Body '{"userId":"alice","seatIds":[1,2]}'
npm run pay -- $hold.id --times 5   # five copies of one webhook: booked once
```

Holds last two minutes (`HOLD_TTL_MS`).

## Demos

| Command | Shows |
|---|---|
| `npm run compare` | The same stampede against all four strategies, side by side |
| `npm run wal:tail` | Booking events read from the write-ahead log |
| `npm run wal:crash` | What survives killing Postgres, with `synchronous_commit` on and off |
| `npm test` | Concurrency, expiry, webhook and Redlock tests |

## API

| Method and path | Purpose |
|---|---|
| `GET /events/:eventId` | Seat map and current price |
| `POST /events/:eventId/holds` | `{ userId, seatIds }`, 1 to 6 seats. `201`, `409`, `429` or `503` |
| `GET /holds/:holdId` | Hold status |
| `DELETE /holds/:holdId?userId=` | Release a hold |
| `POST /webhooks/payment` | Signed payment events |
| `GET /health` | Liveness and active strategy |
| `GET /` | The seat map page |
| `GET /api/info` | Settings the page needs |
| `POST /demo/pay` | Simulated payment provider, only in demo mode |
| `POST /demo/expire` `/demo/fill` `/demo/reset` | Presenter shortcuts, only in demo mode |

## Layout

```
src/holds/strategies/   the four locking strategies
src/locks/redlock.ts    Redlock implementation
src/payments/           signature check and idempotent processing
src/domain/             surge pricing and late payment policies
src/pricing/            demand tracking and quotes
src/traffic/            rate limiting
db/schema.sql           tables and constraints
scripts/                load comparison, payment simulator, WAL demos
public/                 the seat map page (plain HTML, CSS and JavaScript)
src/demo/               simulated payments and recycling for the public demo
test/                   integration tests
```

## Business policies

**Surge pricing** ([surge.ts](src/domain/surge.ts)), applied to the base price:

| Venue taken | Multiplier | With a rush |
|---|---|---|
| under 50% | 1.0 | 1.0 |
| 50% to 74% | 1.25 | 1.5 |
| 75% to 89% | 1.5 | 1.75 |
| 90% and over | 2.0 | 2.25 |

A rush means at least 5 hold attempts per remaining seat in the last minute.

**Late payments** ([latePayment.ts](src/domain/latePayment.ts)): honoured only if the seats are still free, the user did not release the hold, the charge happened before expiry, and the webhook arrives within 15 minutes of it. Everything else is refunded.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `STRATEGY` | `pessimistic` | Locking strategy |
| `PORT` | `4100` | API port |
| `WORKERS` | `1` | Server processes |
| `HOLD_TTL_MS` | `120000` | Hold lifetime |
| `LOCK_TTL_MS` | `3000` | Redlock lifetime |
| `POOL_SIZE` | `20` | Database connections per process |
| `MAX_DB_QUEUE` | `500` | Queue length that triggers `503` |
| `MAX_WRITES_PER_SECOND` | `0` (off) | Server-wide cap on writes |
| `REDIS_KEY_PREFIX` | empty | Namespace for sharing one Redis between apps |
| `PUBLIC_URL` | local address | Canonical address and sharing preview |
| `EMBED_ORIGINS` | none | Comma-separated sites allowed to show the page in a frame, such as a portfolio |
| `DEMO_MODE` | on locally, off in production | Simulated payments |
| `DEMO_RECYCLE_MS` | `0` (off) | Age at which demo bookings go back on sale |
| `WEBHOOK_SECRET` | local default | Required in production |

This is a simulator: there is no authentication and no real money.
