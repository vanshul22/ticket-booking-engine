# Start and test, step by step (Windows PowerShell)

Images: `postgres:19` and `redis:8.2-alpine`. To put the app online, see [DEPLOY.md](DEPLOY.md).

## 0. Before you start

Start Docker Desktop and keep the laptop awake. Stop other Docker stacks if you can.

```powershell
cd ticket-booking-simulator   # the folder you cloned
docker version
```

If PowerShell says `docker` is not recognized, run this in the same window:

```powershell
$env:PATH = "$env:LOCALAPPDATA\Programs\DockerDesktop\resources\bin;$env:PATH"
```

First time only:

```powershell
npm install
```

## 1. Start the databases and the server (terminal 1)

```powershell
npm run infra:up     # Postgres on 55432, Redis on 16379-16381
npm run db:reset     # one event, 200 seats
npm run dev          # http://127.0.0.1:4100
```

Leave it running. Ctrl+C stops the server. Open http://127.0.0.1:4100 in a browser for the seat
map, or follow the commands below.

## 2. Book and pay (terminal 2, in the project folder)

```powershell
$api = 'http://127.0.0.1:4100'
Invoke-RestMethod "$api/health"

$hold = Invoke-RestMethod -Method Post "$api/events/1/holds" -ContentType 'application/json' -Body '{"userId":"alice","seatIds":[1,2]}'
$hold
```

Bob wants a taken seat. Expect a `409` error, shown in red:

```powershell
Invoke-RestMethod -Method Post "$api/events/1/holds" -ContentType 'application/json' -Body '{"userId":"bob","seatIds":[1]}'
```

Pay within two minutes. The same webhook arrives 5 times, and exactly one row says `duplicate = false`:

```powershell
npm run pay -- $hold.id --times 5
```

A second charge for the same booking. Expect `refunded`:

```powershell
npm run pay -- $hold.id --times 1
```

## 3. Surge pricing (terminal 2)

```powershell
npm run db:reset -- 8
Invoke-RestMethod -Method Post "$api/events/1/holds" -ContentType 'application/json' -Body '{"userId":"carol","seatIds":[1,2,3,4]}'
Start-Sleep 2
(Invoke-RestMethod "$api/events/1").quote
```

Carol pays 1.0x. The new quote shows `multiplier : 1.25` because half the seats are taken.

## 4. Watch the write-ahead log (terminal 3, in the project folder)

```powershell
npm run wal:tail
```

Back in terminal 2, make a booking and watch `booking.confirmed` appear in terminal 3:

```powershell
npm run db:reset
$hold = Invoke-RestMethod -Method Post "$api/events/1/holds" -ContentType 'application/json' -Body '{"userId":"dave","seatIds":[5]}'
npm run pay -- $hold.id --times 1
```

Stop with Ctrl+C, then remove the replication slot so Postgres stops keeping WAL for it:

```powershell
npm run wal:tail -- --drop
```

## 5. Automated tests and demos

Stop the server in terminal 1 first.

```powershell
npm test            # all tests should pass
npm run compare     # four strategies side by side; resets the demo database
npm run wal:crash   # kills and restarts this project's Postgres
```

What to look for:

- `compare`: `DOUBLE-PROMISED seats` is above 0 for `naive` and 0 for the other three.
- `wal:crash`: 0 commits lost with `synchronous_commit = on`. Some are usually lost with `off`.

## 6. Try another strategy

```powershell
$env:STRATEGY = 'redlock'    # or naive, pessimistic, optimistic
npm run dev
Remove-Item Env:STRATEGY     # back to the default (pessimistic)
```

## 7. Stop

```powershell
npm run infra:down           # removes the containers, keeps the data
```

`docker compose down -v` also **permanently deletes** this project's database.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `docker` is not recognized | Run the `PATH` line in step 0 |
| Port 4100 already in use | `netstat -ano \| findstr :4100`, then stop that process |
| `503 overloaded` | The machine is busy. Stop other containers and retry |
| `compare` says the run outlasted the hold TTL | The laptop slept. Run it again |
| A container is unhealthy | `docker compose logs --tail 50 postgres` |
