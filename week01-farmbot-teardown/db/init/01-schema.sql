-- rootzone schema. Runs once, as the Postgres superuser, on an empty volume.
-- Physical limits here mirror src/shared/readings.ts; the database is the last
-- line of defense if a bug ever lets a bad value past the worker.

CREATE TABLE devices (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  ph_min      numeric(4,2) NOT NULL CHECK (ph_min BETWEEN 0 AND 14),
  ph_max      numeric(4,2) NOT NULL CHECK (ph_max BETWEEN 0 AND 14),
  ec_min      numeric(4,2) NOT NULL CHECK (ec_min BETWEEN 0 AND 10),
  ec_max      numeric(4,2) NOT NULL CHECK (ec_max BETWEEN 0 AND 10),
  temp_min    numeric(4,1) NOT NULL CHECK (temp_min BETWEEN -5 AND 50),
  temp_max    numeric(4,1) NOT NULL CHECK (temp_max BETWEEN -5 AND 50),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ph_min < ph_max),
  CHECK (ec_min < ec_max),
  CHECK (temp_min < temp_max)
);

-- reading_id is the sensor-generated message id. It is the idempotency key:
-- a redelivered message hits ON CONFLICT DO NOTHING instead of a second row.
CREATE TABLE readings (
  reading_id   uuid PRIMARY KEY,
  device_id    text NOT NULL REFERENCES devices(id),
  measured_at  timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  ph           numeric(4,2) NOT NULL CHECK (ph BETWEEN 0 AND 14),
  ec           numeric(4,2) NOT NULL CHECK (ec BETWEEN 0 AND 10),
  temp_c       numeric(4,1) NOT NULL CHECK (temp_c BETWEEN -5 AND 50)
);
CREATE INDEX readings_device_time ON readings (device_id, measured_at DESC);

-- Malformed or spoofed messages are kept (truncated) so a failing probe is
-- visible on the dashboard instead of silently dropped.
CREATE TABLE rejected_readings (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id    text,
  reason       text NOT NULL CHECK (length(reason) <= 64),
  raw_excerpt  text NOT NULL CHECK (length(raw_excerpt) <= 200),
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rejected_time ON rejected_readings (received_at DESC);

-- The three simulated tanks at the farm. Defaults suit leafy greens:
-- pH 5.5–6.5, EC 1.2–2.0 mS/cm, water 18–24 °C.
INSERT INTO devices (id, name, ph_min, ph_max, ec_min, ec_max, temp_min, temp_max) VALUES
  ('tank-a', 'Greenhouse lettuce',   5.5, 6.5, 1.2, 2.0, 18, 24),
  ('tank-b', 'Greenhouse herbs',     5.5, 6.5, 1.0, 1.8, 18, 24),
  ('tank-c', 'Pepper nursery',       5.8, 6.8, 1.8, 2.6, 20, 27);

-- Nobody gets anything by default.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
