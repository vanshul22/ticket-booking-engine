-- Creates tables only. Dropping happens explicitly in resetDatabase (src/seed.ts).

CREATE TABLE events (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name             text    NOT NULL,
  base_price_cents integer NOT NULL CHECK (base_price_cents > 0)
);

-- The live inventory: one row per seat, and the row that every strategy fights over.
CREATE TABLE seats (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id        integer NOT NULL REFERENCES events (id),
  label           text    NOT NULL,
  status          text    NOT NULL DEFAULT 'available'
                    CHECK (status IN ('available', 'held', 'booked')),
  hold_id         uuid,
  hold_expires_at timestamptz,
  version         integer NOT NULL DEFAULT 0, -- optimistic locking
  UNIQUE (event_id, label),
  CHECK ((status = 'available') = (hold_id IS NULL)),
  CHECK ((status = 'held') = (hold_expires_at IS NOT NULL))
)
-- Seats are updated constantly. Free space in each page allows HOT updates,
-- which skip index maintenance and therefore write less WAL.
WITH (fillfactor = 70);

CREATE TABLE holds (
  id               uuid PRIMARY KEY,
  event_id         integer NOT NULL REFERENCES events (id),
  user_id          text    NOT NULL,
  seat_ids         integer[] NOT NULL,
  status           text    NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'confirmed', 'expired', 'released')),
  -- The price is quoted once and frozen here. Surge changes never affect an existing hold.
  unit_price_cents integer NOT NULL,
  total_cents      integer NOT NULL,
  surge_multiplier numeric(4, 2) NOT NULL,
  payment_id       text UNIQUE,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Partial index: the sweeper only ever looks at active holds.
CREATE INDEX holds_active_expiry ON holds (expires_at) WHERE status = 'active';

-- The last line of defence. Whatever the application does wrong,
-- the primary key makes it impossible to sell one seat twice.
CREATE TABLE booked_seats (
  seat_id   integer PRIMARY KEY REFERENCES seats (id),
  hold_id   uuid    NOT NULL REFERENCES holds (id),
  booked_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotency ledger for payment webhooks.
CREATE TABLE payment_events (
  provider_event_id text PRIMARY KEY,
  payment_id        text NOT NULL,
  hold_id           uuid NOT NULL,
  type              text NOT NULL,
  amount_cents      integer NOT NULL,
  outcome           text,
  received_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE refunds (
  payment_id   text PRIMARY KEY, -- one refund per payment, however many events arrive
  hold_id      uuid NOT NULL,
  amount_cents integer NOT NULL,
  reason       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
