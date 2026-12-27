-- sales-mcp-assistant, migration 1: the inventory and sales schema.
--
-- Four tables in third normal form: each fact is stored once, in the table
-- it describes. Every table carries org_id and every primary key and foreign
-- key includes it, so a row's identity is always (org_id, id) and a child
-- row must match its parent's company. The demo server serves exactly one
-- organization (demo-org, a constant in src/db/inventory.ts), so the keys
-- are ready for more organizations later without any schema change.
--
-- quantity_on_hand is a current snapshot of stock: the sample sales history
-- in migration 2 is not deducted from it (this is a read-only demo, so
-- nothing ever changes stock after seeding).

CREATE TABLE categories (
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  category_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  category_name  TEXT NOT NULL CHECK (category_name <> ''),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE products (
  org_id            TEXT NOT NULL CHECK (org_id <> ''),
  product_id        UUID NOT NULL DEFAULT gen_random_uuid(),
  sku               TEXT NOT NULL CHECK (sku <> ''),
  product_name      TEXT NOT NULL CHECK (product_name <> ''),
  -- 3NF: the category is named by key, not repeated as text.
  category_id       UUID NOT NULL,
  -- The catalog price: a fact about the product, stored once here.
  unit_price        NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  -- Stock rules: at or below reorder_level a product counts as low stock.
  reorder_level     INTEGER NOT NULL CHECK (reorder_level >= 0),
  quantity_on_hand  INTEGER NOT NULL CHECK (quantity_on_hand >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      TEXT NOT NULL CHECK (org_id <> ''),
  order_id    UUID NOT NULL DEFAULT gen_random_uuid(),
  order_no    TEXT NOT NULL CHECK (order_no <> ''),
  sale_date   DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no)
);

CREATE TABLE order_items (
  org_id      TEXT NOT NULL CHECK (org_id <> ''),
  order_id    UUID NOT NULL,
  product_id  UUID NOT NULL,
  quantity    INTEGER NOT NULL CHECK (quantity > 0),
  -- The price charged at sale time: a deliberate copy of the catalog price,
  -- so later catalog changes cannot rewrite sales history.
  unit_price  NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id)   REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- The sales summary filters and sorts orders by date for one company.
CREATE INDEX orders_org_sale_date_idx ON orders (org_id, sale_date);
