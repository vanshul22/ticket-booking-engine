# Demo script for an interview

About 8 minutes. The live site has a built-in guide that follows this script, so you never have
to remember the order.

**Live demo:** https://ticket-booking-engine-e3nd.onrender.com/?guide=1

The `?guide=1` at the end opens the guide at once. You can also press **Start the guided demo**.

## Before the call (5 minutes)

1. **Wake the server.** It sleeps after 15 quiet minutes and takes about a minute to wake. Open the
   link now, not when the interviewer is watching.
2. **Reset the hall.** In the guide, go to step 9 and press **Reset the hall**. This clears
   bookings left by earlier visitors.
3. **Check one flow.** Press through steps 1 and 2 once, then **Reset the hall** again.
4. **Open two more tabs:** the [GitHub repo](https://github.com/vanshul22/ticket-booking-engine) and its
   [Proof table](https://github.com/vanshul22/ticket-booking-engine#proof).
5. Turn off notifications and close what you don't need. A shared screen shows everything.

## The walkthrough

Press the large yellow button in the guide bar at each step. Each step also tells you what to say.

| Time | Step | What to say, in your own words | What the audience sees |
|---|---|---|---|
| 0:00 | Intro | "I built a ticket booking engine around one hard problem: thousands of people want the same seats, and a seat can never be sold twice." | The page, the plan, the ticket |
| 0:30 | 1 The problem | "Everything here is live. The seats, prices and timers come from a real PostgreSQL database." | Three seats picked |
| 1:00 | 2 Hold the seats | "A hold locks those seats for two minutes using a row lock. The price is frozen at the moment of the hold." | Countdown starts |
| 1:45 | 3 A rival | "Another buyer asks for my seat. They are refused immediately, not queued, so one hot seat can't tie up the system." | A 409 in the log |
| 2:30 | 4 Pay | "Payment providers retry, so the confirmation can arrive several times. I store the event id in the same transaction as the booking, so it counts once." | "Arrived 3 times, booked once" |
| 3:30 | 5 Race | "Twenty buyers, one seat, same instant. Exactly one wins." | One gold figure among twenty |
| 4:30 | 6 Prices | "From half full, prices step up. A rush of attempts adds a premium, and the price is frozen when you hold." | A High demand line |
| 5:30 | 7 Time runs out | "If someone never pays, the seats must come back. A real hold lasts two minutes, so I'll skip the wait." | An Expired stamp |
| 6:15 | 8 Late payment | "If the money arrives after expiry but the buyer paid in time, we honour it. If they paid too late, we refund." | Booked, then Refunded |
| 7:15 | 9 Under the hood | "Behind this are row locks, an idempotency table, events written into the write-ahead log, and four locking strategies I benchmarked." | Links to the code and results |

## Three strong moments

- **The race (step 5).** It's visual and proves the main claim.
- **Three notices, one booking (step 4).** It shows you understand real payment systems.
- **The late payment pair (step 8).** It shows you thought about money, not only seats.

## If you have more time

These run on your own computer, so rehearse them first. See [RUNBOOK.md](RUNBOOK.md).

| Command | Shows |
|---|---|
| `npm run compare` | The same stampede against all four strategies. The broken `naive` one double-books |
| `npm run wal:crash` | Postgres killed mid-write: no committed data lost with `synchronous_commit on` |
| `npm run wal:tail` | Booking events read from the write-ahead log |

## Questions to expect

Longer answers are in [INTERVIEW.md](INTERVIEW.md) and [WAL.md](WAL.md).

| Question | Short answer |
|---|---|
| Why not just use a Redis lock? | A lock with a timeout can expire while its holder is paused. So the database re-checks the seat on every write, and Redis is only an optimisation |
| What if two servers run at once? | Correctness lives in PostgreSQL, which both share. The race test ran across four server processes |
| What happens if the server crashes after payment? | The booking commits in the same transaction as its event id. After a crash, the provider retries and the retry is recognised |
| Why does a lost seat fail immediately? | `NOWAIT` means a contested seat is refused at once, so a stampede can't use up every database connection |
| How would you handle a real on-sale? | Add a virtual waiting room that admits buyers at a safe rate, cache the seat map, and partition by event |
| What isn't finished? | There's no sign-in, the demo has one Redis node, and refunds are recorded but not paid out |

## Be honest about

- **The live site is on free hosting.** It uses the `pessimistic` strategy and one Redis node, so
  Redlock is not demonstrated live. Say this before they ask.
- **The speed numbers come from a busy laptop.** Quote the double-booking result (naive double-books,
  the others don't), not the requests per second.
- **The band, venue and payments are made up.** The page says so.

## If something goes wrong

| Problem | What to do |
|---|---|
| Page says "Opening the box office" | The server is waking. Wait up to a minute, then reload |
| A step says no seats are free | Go to step 9 and **Reset the hall** |
| The race says the server was limiting traffic | Wait ten seconds and run it again |
| The guide is hidden | Add `?guide=1` to the address, or press **Start the guided demo** |
| Everything is broken | Show the screenshots in the README and walk through the code instead |
