# Warehouse Material Flow Engine

Backend service for recording warehouse Receive, Move, and Pick transactions without negative stock, duplicate effects, or mixed batches in a bin. It uses Node.js, Express, and a locally installed PostgreSQL database. Docker is not required.

## Current status

All required APIs are implemented:

- `POST /inventory/receive`
- `POST /inventory/pick`
- `POST /inventory/move`
- `GET /inventory/{bin}`
- `GET /transactions/{bin}`
- `GET /stream/inventory` (Server-Sent Events)
- `GET /health`

The implementation includes row-locked stock updates, concurrent idempotency claiming, batch isolation, atomic Moves, permanent rejected-attempt history, and an SSE relay that polls committed ledger changes. There is no UI, login/authentication, hierarchy management, or cloud deployment.

## Prerequisites

- Node.js 20 or newer (developed with Node.js 24)
- npm
- A running, locally installed PostgreSQL server (developed with PostgreSQL 18)
- `psql` available on `PATH` for database creation commands

No Docker or Docker Compose is used.

## Project structure

```text
.
|-- db/
|   `-- schema.sql              Tables, constraints, indexes, triggers, seed bins
|-- scripts/
|   `-- db-setup.js             Applies schema.sql in a transaction
|-- src/
|   |-- app.js                  Express app, middleware, route wiring
|   |-- config.js               Loads .env and validates environment variables
|   |-- db.js                   PostgreSQL pool and helpers
|   |-- errors.js               ApiError and readable error descriptions
|   |-- inventory-service.js    Transaction protocol, stock rules, queries
|   |-- validation.js           Request validation and normalization
|   |-- server.js               Startup, stream relay, listener, shutdown
|   |-- stream.js               SSE relay and ledger poller
|   `-- routes/
|       |-- health.js           GET /health
|       |-- inventory.js        Inventory and transaction endpoints
|       `-- stream.js           GET /stream/inventory
|-- test/
|   `-- inventory.test.js       Integration and concurrency tests
|-- .env.example                Local environment template
|-- package.json
`-- README.md
```

## Run locally without Docker

### 1. Install dependencies

```powershell
npm install
```

### 2. Make sure PostgreSQL is running

Your local PostgreSQL service must accept connections on `localhost:5432` (or the host and port you configure). Create an empty database:

```powershell
psql -h localhost -p 5432 -U postgres -c "CREATE DATABASE warehouse;"
```

If `warehouse` already exists, skip this command. You may use another database name or role if it matches `.env`.

### 3. Configure the environment

```powershell
Copy-Item .env.example .env
```

Edit `.env` and set your local PostgreSQL username and password:

```dotenv
PORT=3000
NODE_ENV=development
PGHOST=localhost
PGPORT=5432
PGDATABASE=warehouse
PGUSER=postgres
PGPASSWORD=your_local_postgres_password
```

`.env` is ignored by Git. Do not commit real credentials. Variables already set in the shell take precedence over `.env`, which is useful for selecting a test database.

### 4. Create the tables and seed bins

```powershell
npm run db:setup
```

This runs `db/schema.sql` inside a transaction and is safe to run again. It creates the five tables, constraints, indexes, and append-only ledger triggers, and seeds bins `A-12` and `B-05` with empty stock rows. Re-running it also upgrades databases created before ledger sequence allocation was serialized. It does not create the database itself.

### 5. Start the API

```powershell
npm start
```

For automatic restarts during development, use `npm run dev`. Expected output:

```text
Connected to PostgreSQL at localhost:5432/warehouse
Warehouse API listening on http://localhost:3000
```

If PostgreSQL cannot be reached, or the ledger schema is missing, the server exits with a clear error instead of listening with a broken setup.

### 6. Check health

```powershell
Invoke-RestMethod http://localhost:3000/health
```

Expected response (`200 OK`):

```json
{
  "status": "ok",
  "database": "connected",
  "timestamp": "2026-12-16T08:53:19.981Z"
}
```

`GET /health` executes `SELECT 1`. If PostgreSQL later becomes unavailable, it returns `503` with `"status": "unavailable"` and `"database": "disconnected"`.

## Database tables

- **`bins`** — bin ID plus Plant/Warehouse/Zone metadata.
- **`bin_stock`** — current quantity, Product + Batch identity, and version for every bin, including empty bins. Constraints prevent negative quantity and inconsistent batch identity.
- **`idempotency`** — transaction ID, request fingerprint, and stored final response for duplicate-request handling.
- **`ledger_sequence`** — a single counter row locked while a ledger entry is inserted. The lock is held until commit, so ledger sequence order equals commit order and the stream cannot skip a late commit.
- **`ledger_entries`** — append-only transaction history with indexes for bin lookups and the live stream. A trigger blocks updates, deletes, and truncation.

## API reference

All request bodies are JSON and must be objects. Identifiers are case-sensitive strings of 1–128 characters without leading or trailing whitespace. `quantity` must be a positive whole number.

### Common write fields

| Field | Required | Notes |
|---|---|---|
| `transaction_id` | Yes | Client-generated idempotency key, unique across all operations |
| `product_id`, `batch_id` | Yes | Stock identity that must match the bin's contents |
| `quantity` | Yes | Positive integer |
| `operator_id` | Yes | Recorded in the ledger; not authenticated |
| `order_id` | No | Stored when supplied and included in the idempotency fingerprint |
| `client_ts` | No | Valid timestamp string; stored but never used for ordering |
| `operation` | No | Optional; if supplied it must match the endpoint (`RECEIVE`, `PICK`, `MOVE`) |

Operation-specific fields:

- **Receive:** `bin`
- **Pick:** `bin`
- **Move:** `from_bin` and `to_bin` (must be different)

Validation failures return `422` with `{ "error": "validation_error", "message": "..." }`.

### `POST /inventory/receive`

Adds stock to a bin. An empty bin adopts the supplied Product + Batch. An occupied bin must already have that same Product + Batch.

```powershell
$body = @{
  transaction_id = 'TXN-101'
  operation      = 'RECEIVE'
  bin            = 'A-12'
  product_id     = 'CAP-100'
  batch_id       = 'BATCH-001'
  quantity       = 100
  operator_id    = 'OP-23'
  client_ts      = '2026-11-10T09:00:00+05:30'
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri http://localhost:3000/inventory/receive `
  -ContentType 'application/json' -Body $body
```

Successful response (`200`):

```json
{
  "seq": 1,
  "transaction_id": "TXN-101",
  "operation": "RECEIVE",
  "status": "APPLIED",
  "product_id": "CAP-100",
  "batch_id": "BATCH-001",
  "from_bin": null,
  "to_bin": "A-12",
  "quantity": 100,
  "operator_id": "OP-23",
  "order_id": null,
  "client_ts": "2026-11-10T03:30:00.000Z",
  "server_ts": "2026-12-16T09:00:00.000Z",
  "balances_after": {
    "A-12": {
      "product_id": "CAP-100",
      "batch_id": "BATCH-001",
      "quantity": 100,
      "version": 1
    }
  }
}
```

### `POST /inventory/pick`

Removes stock from a bin for production or dispatch. The bin must contain the requested Product + Batch and enough quantity. A Pick that empties a bin clears its Product + Batch identity.

```powershell
$body = @{
  transaction_id = 'TXN-103'
  operation      = 'PICK'
  bin            = 'A-12'
  product_id     = 'CAP-100'
  batch_id       = 'BATCH-001'
  quantity       = 70
  order_id       = 'SO-10045'
  operator_id    = 'OP-11'
  client_ts      = '2026-11-10T09:10:00+05:30'
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri http://localhost:3000/inventory/pick `
  -ContentType 'application/json' -Body $body
```

A Pick never makes stock negative. Simultaneous Picks of 8 and 5 from 10 units produce exactly one `200` and one recorded `409`.

### `POST /inventory/move`

Transfers stock between bins. The source must have the requested Product + Batch and enough quantity; the destination must be empty or hold the same Product + Batch. Source debit, destination credit, and ledger insert happen in one transaction.

```powershell
$body = @{
  transaction_id = 'TXN-102'
  operation      = 'MOVE'
  from_bin       = 'A-12'
  to_bin         = 'B-05'
  product_id     = 'CAP-100'
  batch_id       = 'BATCH-001'
  quantity       = 20
  operator_id    = 'OP-23'
  client_ts      = '2026-11-10T09:05:00+05:30'
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri http://localhost:3000/inventory/move `
  -ContentType 'application/json' -Body $body
```

If the source is short, or the destination has another batch, the whole Move is rejected and neither balance changes.

### `GET /inventory/{bin}`

Returns the current snapshot using a single-row primary-key read and no locks.

```powershell
Invoke-RestMethod http://localhost:3000/inventory/A-12
```

```json
{
  "bin_id": "A-12",
  "plant_id": "PLANT-01",
  "warehouse_id": "WH-01",
  "zone_id": "ZONE-A",
  "product_id": null,
  "batch_id": null,
  "quantity": 0,
  "version": 0,
  "updated_at": "2026-12-16T08:50:00.000Z"
}
```

### `GET /transactions/{bin}`

Returns the complete ledger involving the bin as source or destination, oldest first by sequence, including rejected attempts.

```powershell
Invoke-RestMethod http://localhost:3000/transactions/A-12
```

The response is `{ "bin_id": "A-12", "transactions": [...] }`. Each entry has `seq`, `transaction_id`, `operation`, `status`, `product_id`, `batch_id`, `from_bin`, `to_bin`, `quantity`, `operator_id`, `order_id`, `client_ts`, `server_ts`, and `error_code` (`null` for successful transactions). Per-transaction balance snapshots remain stored in the ledger for transaction responses and SSE, but are omitted from this history response to keep it compact.

### `GET /stream/inventory`

Opens a Server-Sent Events stream. The relay polls the committed ledger every 250 ms and emits only `APPLIED` transactions, in sequence order. Ledger sequence allocation is serialized through commit, so events cannot be skipped because a lower sequence commits late. Rejected attempts do not emit stock-change events.

```powershell
curl.exe -N http://localhost:3000/stream/inventory
```

Example event:

```text
id: 5
event: inventory.updated
data: {"seq":5,"transaction_id":"TXN-104","operation":"RECEIVE","product_id":"CAP-100","batch_id":"BATCH-001","from_bin":null,"to_bin":"A-12","quantity":7,"operator_id":"OP-23","order_id":null,"server_ts":"2026-12-16T09:00:01.250Z","balances_after":{"A-12":{"product_id":"CAP-100","batch_id":"BATCH-001","quantity":12,"version":3}}}
```

The stream sends `: keep-alive` comments periodically. It is best-effort: a disconnected client can miss events and should re-fetch `GET /inventory/{bin}`. A newly connected client may receive a recently committed event that the poller had not yet processed, so consumers should apply events idempotently by `seq`. Each client has a bounded queue; a slow client is disconnected instead of delaying writers.

## Outcomes, errors, and retries

- **Success:** `200` with `status: "APPLIED"` and `balances_after`.
- **Business rejection:** `409` with `status: "REJECTED"`, a stable `error_code`, a message, and `balances_after: null`. The rejection is appended to the ledger.
- **Unknown bin:** `404` with `error: "bin_not_found"`; no transaction or ledger row is stored.
- **Validation failure:** `422`; no transaction or ledger row is consumed.
- **Transaction ID reuse with different business fields:** `409` with `error: "idempotency_key_reused"`; the original result is unchanged.
- **Infrastructure failure:** `500`/`503`; the database transaction rolls back, so the same transaction ID can be retried.

Business rejection codes: `INSUFFICIENT_STOCK`, `BATCH_MISMATCH`, `DESTINATION_BATCH_MISMATCH`, and `QUANTITY_LIMIT_EXCEEDED`.

Idempotency is stored in PostgreSQL. Repeating the same `transaction_id` with the same semantic fields returns the exact stored status and body and changes stock once, including when duplicates arrive concurrently. `client_ts` is excluded from the fingerprint, so the sample `TXN-103` retry with a different timestamp is a duplicate.

**Offline retry example:** if a queued Pick asks for 20 from a bin that now has 2, it receives `409 INSUFFICIENT_STOCK` and a `REJECTED` ledger entry. The 2 units remain unchanged. Retrying that transaction ID later still returns the rejection, even if more stock arrives; a new physical attempt must use a new transaction ID. There is no negative-stock override or backdating.

## Testing

The integration tests need a real PostgreSQL database and **truncate its tables before every test**. Use a dedicated test database, never your development data.

```powershell
psql -h localhost -p 5432 -U postgres -c "CREATE DATABASE warehouse_test;"

$env:PGDATABASE = 'warehouse_test'
npm run db:setup
npm test
```

The shell variable overrides `PGDATABASE` from `.env`. Open a new terminal (or remove the variable) before running the development server again.

Run the development server:

```powershell
npm start
```

The suite has 20 passing tests and covers:

- Health check, Receive, Pick, snapshot, and ledger happy paths
- Sequential and concurrent duplicate transaction IDs, including concurrent duplicate Picks
- Same transaction ID with changed business fields
- Simultaneous Picks 8 + 5 from 10, and 25 simultaneous single-unit Picks competing for 10 units
- Offline stale Pick rejection and permanent replay
- Batch isolation and reusing an emptied bin
- Concurrent different batches racing into one empty bin
- Successful Moves, failed Moves leaving both bins unchanged, a Move to an unknown destination rolling back its claim, and opposite-direction concurrent Moves
- Validation, unknown-bin, and database-level ledger immutability checks
- SSE event delivery, latency, rejected-event suppression, and delivery of every concurrent update exactly once in sequence order

A local benchmark with 50 concurrent clients on one machine produced write p95 under 100 ms, snapshot-read p95 under 50 ms, and throughput above the 100–200 writes/second target. See `DECISIONS.md` for the recorded figures.

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the API server |
| `npm run dev` | Start with Node's file-watch mode |
| `npm run db:setup` | Create/verify the schema and seed bins |
| `npm test` | Run the PostgreSQL integration/concurrency tests |

## Known limitations

- No UI, authentication, operator verification, or hierarchy CRUD; these are outside the brief.
- No pagination on transaction history and no retention/expiry for idempotency records. Full histories stay under the 100 ms target at moderate read concurrency, but very large histories returned to many concurrent readers can exceed it.
- SSE has no replay buffer; reconnect and re-fetch snapshots.
- The recorded latency benchmark is a short single-machine run, not a long-duration soak or multi-host test.
- `.env` is not created by the repository; set your local PostgreSQL password before running.
