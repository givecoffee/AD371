-- The farm stand's original database: one schema shared by users, the product catalog,
-- stock and orders. Column names and types are kept as the old system had them.

CREATE TABLE app_user (
  user_id    serial PRIMARY KEY,
  user_name  text NOT NULL,
  email      text NOT NULL UNIQUE,
  created_dt timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE product (
  sku        text PRIMARY KEY,
  prod_name  text NOT NULL,
  unit_price numeric(8, 2) NOT NULL CHECK (unit_price >= 0)
);

-- The old checkout never checked stock, so qty_on_hand can go below zero (a backorder).
CREATE TABLE inventory (
  sku         text PRIMARY KEY REFERENCES product (sku),
  qty_on_hand integer NOT NULL,
  updated_dt  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  order_id  serial PRIMARY KEY,
  user_id   integer NOT NULL REFERENCES app_user (user_id),
  order_dt  timestamptz NOT NULL DEFAULT now(),
  status_cd char(1) NOT NULL DEFAULT 'P'
);

CREATE TABLE order_line (
  order_id   integer NOT NULL REFERENCES orders (order_id),
  line_no    integer NOT NULL,
  sku        text NOT NULL REFERENCES product (sku),
  qty        integer NOT NULL CHECK (qty > 0),
  unit_price numeric(8, 2) NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

-- The seam added for the migration: every stock change the monolith makes also writes an
-- event here, in the same transaction, so nothing can change stock without a record.
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  event_id     uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  event_type   text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

GRANT SELECT, INSERT, UPDATE ON app_user, product, inventory, orders, order_line TO legacy_app;
GRANT INSERT ON outbox TO legacy_app;
GRANT USAGE ON SEQUENCE app_user_user_id_seq, orders_order_id_seq, outbox_id_seq TO legacy_app;

GRANT SELECT ON product, inventory TO legacy_cdc;
GRANT SELECT ON outbox TO legacy_cdc;
GRANT UPDATE (published_at) ON outbox TO legacy_cdc;

INSERT INTO app_user (user_name, email) VALUES
  ('Ana Ortiz', 'ana@example.com'),
  ('Ben Kowalski', 'ben@example.com'),
  ('Chloe Nguyen', 'chloe@example.com');

INSERT INTO product (sku, prod_name, unit_price) VALUES
  ('SEED-HAB-4', 'Habanero seedling, 4 inch pot', 4.50),
  ('SEED-GHO-4', 'Ghost pepper seedling, 4 inch pot', 5.50),
  ('SEED-SCO-4', 'Scotch bonnet seedling, 4 inch pot', 5.00),
  ('SAUCE-SMK-5', 'Smoked habanero hot sauce, 5 oz', 9.00),
  ('FLAKE-GHO-1', 'Ghost pepper flakes, 1 oz', 7.50),
  ('PLOT-SOIL-20', 'Raised bed soil mix, 20 qt', 12.00);

INSERT INTO inventory (sku, qty_on_hand) VALUES
  ('SEED-HAB-4', 48), ('SEED-GHO-4', 24), ('SEED-SCO-4', 30),
  ('SAUCE-SMK-5', 60), ('FLAKE-GHO-1', 40), ('PLOT-SOIL-20', 15);

INSERT INTO orders (user_id, status_cd) VALUES (1, 'S'), (2, 'S'), (3, 'P');
INSERT INTO order_line (order_id, line_no, sku, qty, unit_price) VALUES
  (1, 1, 'SEED-HAB-4', 2, 4.50), (1, 2, 'SAUCE-SMK-5', 1, 9.00),
  (2, 1, 'SEED-GHO-4', 1, 5.50),
  (3, 1, 'PLOT-SOIL-20', 2, 12.00), (3, 2, 'FLAKE-GHO-1', 1, 7.50);
