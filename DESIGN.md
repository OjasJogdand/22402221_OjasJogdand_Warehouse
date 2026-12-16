# Design: Warehouse Material Flow Engine

## 1. Scope and guarantees

This backend records warehouse **Receive**, **Move**, and **Pick** operations and exposes current stock, audit history, and live supervisor updates. A UI, login, complete WMS, and hierarchy management are out of scope.

The invariants are: stock never goes negative; a bin never mixes Product + Batch identities; a Move is all-or-nothing; a retried or concurrent duplicate `transaction_id` applies at most once and returns the stored result; ledger history is append-only; and snapshot reads do not lock writers.

## 2. Architecture

A single Node.js service uses Express, the `pg` driver, and raw SQL. PostgreSQL is the only source of truth and runs as a locally installed service configured through environment variables. No container runtime is required.

The service is split into four small responsibilities: HTTP routes and validation; one shared inventory transaction service; database schema, constraints, and seed data; and an SSE relay. Raw SQL keeps locking and conflict rules explicit. There is no ORM, cache, queue, or second database.

## 3. Database model

- **`bins`:** `bin_id` primary key plus `plant_id`, `warehouse_id`, and `zone_id`. Bins are seeded reference data; there is no create-bin endpoint. Bin codes are globally unique because the API addresses bins by code alone.
- **`bin_stock`:** one row per bin, including empty bins. Contains nullable `product_id` and `batch_id`, `quantity`, `version`, and `updated_at`. Constraints enforce `quantity >= 0`; a zero balance has no identity; a positive balance has both identity fields. The row is the lock target for that bin.
- **`idempotency`:** keyed by `transaction_id`, storing the semantic request fingerprint, final HTTP status, exact response body, and completion time. The row is claimed inside the write transaction and finalized before commit, so provisional values are never visible. This operational table is separate from the audit ledger.
- **`ledger_sequence`:** a single counter row. Inserting a ledger entry increments it while holding its row lock until commit, so a higher sequence can never commit before a lower sequence. This makes sequence order equal commit order for the SSE watermark and audit ordering.
- **`ledger_entries`:** append-only history with a sequence number, unique `transaction_id`, operation, status (`APPLIED` or `REJECTED`), product, batch, source bin, destination bin, quantity, operator, order, client and server timestamps, error code, and `balances_after`. The last field is a JSON snapshot of affected bins immediately after a successful transaction. There are indexes on source bin and destination bin; the sequence primary key supports streaming. Triggers reject updates, deletes, and truncation.

The ledger is inserted once and never changed. `bin_stock` and the ledger are always updated in the same transaction.

## 4. API design

Write requests contain `transaction_id`, `product_id`, `batch_id`, positive integer `quantity`, and `operator_id`. `client_ts` and Pick `order_id` are optional. Receive and Pick use `bin`; Move uses `from_bin` and `to_bin`. The route determines the operation; an optional `operation` field must match it.

| Endpoint | Purpose and result |
|---|---|
| `POST /inventory/receive` | Add stock. `200` with transaction and affected balances, or recorded `409` for batch conflict |
| `POST /inventory/pick` | Remove stock. `200`, or recorded `409` for insufficient stock or identity mismatch |
| `POST /inventory/move` | Transfer stock. `200` after both balances commit, or `409` with neither changed |
| `GET /inventory/{bin}` | Current bin snapshot: metadata, identity, quantity, version. No locks |
| `GET /transactions/{bin}` | Full ledger where the bin is source or destination, ascending by sequence, including rejections |
| `GET /stream/inventory` | SSE `inventory.updated` events for committed stock changes only |

A replay returns the original HTTP status and JSON body verbatim. Business rejections use `409` with a stable code such as `INSUFFICIENT_STOCK`, `BATCH_MISMATCH`, `DESTINATION_BATCH_MISMATCH`, or `IDEMPOTENCY_KEY_REUSED`. Invalid input (including a Move whose source and destination are the same) is `422`; an unknown bin is `404`; unexpected failures are `5xx` and store no business outcome. Responses use `balances_after` as an object keyed by bin ID.

## 5. Write transaction protocol

Every mutation runs inside one `READ COMMITTED` transaction:

1. Validate the request and compute a SHA-256 fingerprint of operation, bins, product, batch, quantity, operator, and order. Exclude `client_ts`.
2. Claim the transaction ID with a primary-key insert using `ON CONFLICT DO NOTHING`. A concurrent insert of the same ID makes this statement wait.
3. If the ID is already committed, compare fingerprints. A match replays the stored outcome; a mismatch returns `409` and changes nothing.
4. If this request owns the ID, lock affected `bin_stock` rows in sorted `bin_id` order with `SELECT ... FOR UPDATE`. Roll back if a bin is unknown.
5. Apply the operation's rules to the locked rows and increment `version` for each successful change.
6. Lock the single `ledger_sequence` row, increment it, and insert one ledger row using that sequence: `APPLIED` with `balances_after`, or `REJECTED` with an error code and no snapshot. The counter lock is held until commit.
7. Finalize the idempotency row with the status and response, then commit. Any failure rolls back everything, including the claim and sequence increment.

Sorted locking prevents deadlocks between opposite-direction Moves. Database constraints are a final backstop.

## 6. How invariants hold under concurrency

- **No negative stock.** Pick and Move lock the source row, check quantity, and update while holding the lock. For simultaneous picks of 8 and 5 from a stock of 10, the first leaves 2 or 5 and the second is rejected.
- **No mixed batches.** Receive into an occupied bin, the destination of a Move, and the source named by Pick or Move must match the stored Product + Batch. When quantity reaches zero, identity is cleared. Because empty bins already have rows, two different batches racing into one empty bin serialize: one succeeds and the other is rejected.
- **Atomic Move.** Both rows are locked before either changes. Source debit, destination credit, and ledger insert commit together or not at all. Any failure before commit leaves both unchanged.
- **Concurrent duplicates.** The transaction ID is a database primary key. One request owns it; simultaneous duplicates wait on the insert and then replay the committed record. This works across processes and restarts, unlike an in-memory lookup.

## 7. Offline retries and conflicts

A queued handheld request is evaluated against current stock when it reaches the server. Device timestamps are recorded but never order writes. If an offline Pick requests stock already consumed by another operator, it is rejected and recorded for reconciliation: no negative stock, partial fulfilment, or backdating. The rejection is stored permanently, so retrying that ID after replenishment still returns the rejection; a new attempt needs a new ID.

If an infrastructure failure rolls back the transaction, no idempotency row commits, so retrying the same ID is safe and may then succeed.

## 8. Real-time updates and read performance

The SSE relay polls committed ledger entries every 250 ms for rows after its last sequence number, publishing successful rows and advancing past rejected ones. It reads only the ledger index and never touches `bin_stock`, so it cannot lock pickers. Because sequence allocation is serialized through commit, no lower sequence can appear after a higher one has been processed, so the watermark cannot skip a late commit. Events use the stored `balances_after` snapshot, so later transactions do not change an earlier event's meaning. Each client has a bounded queue; a slow client is disconnected and can reconnect and refetch snapshots. Heartbeats keep idle streams open. SSE is best-effort, not a durable event history.

Current stock is a primary-key lookup under PostgreSQL MVCC, so readers do not block writers. Ledger lookups use bin indexes. The 250 ms poll normally pushes updates well within one second without Redis or notification infrastructure. Short, indexed transactions touching one or two rows met the target in local testing at 50 concurrent clients; the serialized sequence step is a short, last lock before commit, taken after bin locks so it cannot create a lock cycle. Correctness is never traded for lower latency.
