-- Warehouse Material Flow Engine schema.
-- This file is safe to re-run: tables, indexes, triggers, and seed rows are idempotent.

CREATE TABLE IF NOT EXISTS bins (
  bin_id text PRIMARY KEY,
  plant_id text NOT NULL,
  warehouse_id text NOT NULL,
  zone_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bins_bin_id_not_blank CHECK (btrim(bin_id) <> ''),
  CONSTRAINT bins_plant_id_not_blank CHECK (btrim(plant_id) <> ''),
  CONSTRAINT bins_warehouse_id_not_blank CHECK (btrim(warehouse_id) <> ''),
  CONSTRAINT bins_zone_id_not_blank CHECK (btrim(zone_id) <> '')
);

CREATE TABLE IF NOT EXISTS bin_stock (
  bin_id text PRIMARY KEY REFERENCES bins (bin_id) ON DELETE RESTRICT,
  product_id text,
  batch_id text,
  quantity bigint NOT NULL DEFAULT 0,
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bin_stock_quantity_nonnegative CHECK (quantity >= 0),
  CONSTRAINT bin_stock_version_nonnegative CHECK (version >= 0),
  CONSTRAINT bin_stock_identity_consistent CHECK (
    (quantity = 0 AND product_id IS NULL AND batch_id IS NULL)
    OR (quantity > 0 AND product_id IS NOT NULL AND batch_id IS NOT NULL)
  ),
  CONSTRAINT bin_stock_product_id_not_blank CHECK (
    product_id IS NULL OR btrim(product_id) <> ''
  ),
  CONSTRAINT bin_stock_batch_id_not_blank CHECK (
    batch_id IS NULL OR btrim(batch_id) <> ''
  )
);

CREATE TABLE IF NOT EXISTS idempotency (
  transaction_id text PRIMARY KEY,
  request_fingerprint text NOT NULL,
  http_status smallint,
  response_body jsonb,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT idempotency_transaction_id_not_blank CHECK (btrim(transaction_id) <> ''),
  CONSTRAINT idempotency_fingerprint_sha256 CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_completion_fields CHECK (
    (
      http_status IS NULL
      AND response_body IS NULL
      AND completed_at IS NULL
    )
    OR (
      http_status BETWEEN 200 AND 599
      AND response_body IS NOT NULL
      AND completed_at IS NOT NULL
    )
  )
);

-- The single counter row is updated while holding its row lock until commit.
-- This makes ledger sequence order equal commit order, so the stream can safely
-- advance a "last processed sequence" watermark without missing late commits.
CREATE TABLE IF NOT EXISTS ledger_sequence (
  id smallint PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  CONSTRAINT ledger_sequence_single_row CHECK (id = 1),
  CONSTRAINT ledger_sequence_nonnegative CHECK (last_seq >= 0)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  seq bigint PRIMARY KEY,
  transaction_id text NOT NULL UNIQUE REFERENCES idempotency (transaction_id),
  operation text NOT NULL,
  status text NOT NULL,
  product_id text NOT NULL,
  batch_id text NOT NULL,
  from_bin text REFERENCES bins (bin_id),
  to_bin text REFERENCES bins (bin_id),
  quantity bigint NOT NULL,
  operator_id text NOT NULL,
  order_id text,
  client_ts timestamptz,
  server_ts timestamptz NOT NULL DEFAULT clock_timestamp(),
  error_code text,
  balances_after jsonb,
  CONSTRAINT ledger_operation_valid CHECK (operation IN ('RECEIVE', 'MOVE', 'PICK')),
  CONSTRAINT ledger_status_valid CHECK (status IN ('APPLIED', 'REJECTED')),
  CONSTRAINT ledger_quantity_positive CHECK (quantity > 0),
  CONSTRAINT ledger_product_id_not_blank CHECK (btrim(product_id) <> ''),
  CONSTRAINT ledger_batch_id_not_blank CHECK (btrim(batch_id) <> ''),
  CONSTRAINT ledger_operator_id_not_blank CHECK (btrim(operator_id) <> ''),
  CONSTRAINT ledger_order_id_not_blank CHECK (order_id IS NULL OR btrim(order_id) <> ''),
  CONSTRAINT ledger_error_code_format CHECK (
    error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]*$'
  ),
  CONSTRAINT ledger_operation_bin_shape CHECK (
    (operation = 'RECEIVE' AND from_bin IS NULL AND to_bin IS NOT NULL)
    OR (operation = 'PICK' AND from_bin IS NOT NULL AND to_bin IS NULL)
    OR (
      operation = 'MOVE'
      AND from_bin IS NOT NULL
      AND to_bin IS NOT NULL
      AND from_bin <> to_bin
    )
  ),
  CONSTRAINT ledger_outcome_shape CHECK (
    (
      status = 'APPLIED'
      AND error_code IS NULL
      AND balances_after IS NOT NULL
    )
    OR (
      status = 'REJECTED'
      AND error_code IS NOT NULL
      AND balances_after IS NULL
    )
  )
);

-- Upgrade databases created before sequence allocation was serialized.
ALTER TABLE ledger_entries ALTER COLUMN seq DROP IDENTITY IF EXISTS;

INSERT INTO ledger_sequence (id, last_seq)
VALUES (1, 0)
ON CONFLICT (id) DO NOTHING;

UPDATE ledger_sequence
SET last_seq = GREATEST(
  last_seq,
  COALESCE((SELECT MAX(seq) FROM ledger_entries), 0)
)
WHERE id = 1;

CREATE INDEX IF NOT EXISTS ledger_entries_from_bin_seq_idx
  ON ledger_entries (from_bin, seq);

CREATE INDEX IF NOT EXISTS ledger_entries_to_bin_seq_idx
  ON ledger_entries (to_bin, seq);

CREATE OR REPLACE FUNCTION reject_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only' USING ERRCODE = '23001';
END;
$$;

DROP TRIGGER IF EXISTS ledger_entries_no_update_delete ON ledger_entries;
CREATE TRIGGER ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION reject_ledger_mutation();

DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT
  EXECUTE FUNCTION reject_ledger_mutation();

-- Seed bins and ensure every bin has a stock row, even when empty.
INSERT INTO bins (bin_id, plant_id, warehouse_id, zone_id)
VALUES
  ('A-12', 'PLANT-01', 'WH-01', 'ZONE-A'),
  ('B-05', 'PLANT-01', 'WH-01', 'ZONE-B')
ON CONFLICT (bin_id) DO NOTHING;

INSERT INTO bin_stock (bin_id)
SELECT bin_id FROM bins
ON CONFLICT (bin_id) DO NOTHING;
