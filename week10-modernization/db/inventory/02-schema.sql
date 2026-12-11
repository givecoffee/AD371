-- The inventory service's own database. Nothing else reads or writes it directly:
-- the monolith's changes arrive as events through the sync worker.

CREATE TABLE item (
  sku         text PRIMARY KEY,
  name        text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  on_hand     integer NOT NULL CHECK (on_hand >= 0),
  -- Units the legacy checkout sold that weren't in stock (backorders). The old system let
  -- its count go negative; here the shortfall is counted, and a restock fills it first,
  -- so on_hand - oversold always equals the monolith's number.
  oversold    integer NOT NULL DEFAULT 0 CHECK (oversold >= 0),
  version     integer NOT NULL DEFAULT 1,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Stock changes made through the new API, with who asked and why.
CREATE TABLE adjustment (
  id         bigserial PRIMARY KEY,
  sku        text NOT NULL REFERENCES item (sku),
  delta      integer NOT NULL,
  reason     text NOT NULL,
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per legacy outbox event already applied, so a retry changes nothing.
CREATE TABLE applied_event (
  event_id   uuid PRIMARY KEY,
  source_id  bigint NOT NULL,
  event_type text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Where the one-time copy from the legacy database left off.
CREATE TABLE sync_state (
  id                boolean PRIMARY KEY DEFAULT true CHECK (id),
  backfilled_at     timestamptz,
  legacy_high_water bigint NOT NULL DEFAULT 0
);
INSERT INTO sync_state DEFAULT VALUES;

GRANT SELECT, UPDATE (on_hand, version, updated_at) ON item TO inventory_app;
GRANT INSERT ON adjustment TO inventory_app;
GRANT USAGE ON SEQUENCE adjustment_id_seq TO inventory_app;

GRANT SELECT, INSERT, UPDATE (on_hand, oversold, version, updated_at) ON item TO inventory_sync;
GRANT SELECT, INSERT ON applied_event TO inventory_sync;
GRANT SELECT, UPDATE ON sync_state TO inventory_sync;
