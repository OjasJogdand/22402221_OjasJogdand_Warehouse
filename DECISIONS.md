# Decisions

Last updated: 2026-12-16

This is a living decision log. The status summary is updated as implementation and verification progress.

## What works

- All six required inventory endpoints plus `GET /health`: Receive, Pick, Move, bin snapshot, bin ledger, and SSE inventory stream.
- Write path correctness: PostgreSQL row locks in sorted bin order, non-negative stock, Product + Batch checks, atomic source/destination Move updates, and append-only ledger entries.
- Idempotency through the `transaction_id` primary key: exact stored-response replay for sequential and concurrent duplicates, `409` on same ID with changed business fields, and no double stock change.
- Offline conflict handling: stale Picks are rejected, recorded, and permanently replayed as rejections without negative stock or backdating.
- Read endpoints: unlocked primary-key bin snapshot and sequence-ordered ledger for a bin, including rejected moves where the bin was source or destination.
- SSE relay: committed successful ledger entries are pushed in sequence order roughly every 250 ms; rejected attempts emit no stock-change events; slow clients are disconnected.
- Commit-ordered ledger sequence: a lock on the single `ledger_sequence` row is held through commit, so the stream watermark cannot skip a lower sequence that commits late. The schema setup script upgrades databases created with the earlier identity column.
- Database bootstrap and health check as described in ADR-010 and ADR-011.
- Twenty PostgreSQL integration tests pass, covering happy paths, concurrent Picks (including 25 Picks competing for 10 units), concurrent duplicate receives and Picks, same ID with changed fields, batch races, failed and opposite-direction Moves, rollback and retry of a Move to an unknown destination, offline retries, validation, ledger immutability, and SSE delivery/latency/suppression plus delivery of 20 concurrent updates exactly once in sequence order.
- Short local benchmark with 50 concurrent clients across 50 bins: 2,000 Picks at p95 85.18 ms and about 766 writes/second; 500 two-bin Moves at p95 82.44 ms and about 745 writes/second; 2,000 snapshot reads at p95 14.46 ms and about 5,618 reads/second. This meets the stated p95 targets (<100 ms writes, <50 ms reads) in that run.
- Git repository, remote on GitHub, and the automatic `PROMPTS.md` commit/push watcher are working.

## What partly works

- SSE is a best-effort live feed with no replay buffer. A new connection may receive a recently committed event that the poller had not yet processed, and a disconnected client can miss events; clients must apply by `seq` and re-fetch snapshots. This is documented in README.
- The full-history endpoint (`GET /transactions/{bin}`) is unpaginated and returns every matching row. In the same local benchmark its p95 was about 43 ms at 10 concurrent readers and 82 ms at 25, but about 133 ms at 50 concurrent readers returning roughly 62 ledger rows each. It therefore meets the 100 ms target at moderate read concurrency but not at that extreme saturating read load. The database query itself was under 1 ms; the cost is serializing and transferring the full history. Balance snapshots were omitted from this response to reduce its size.
- Performance is verified by a short correctness-focused benchmark on one machine and one PostgreSQL instance, not by a long-duration soak or multi-host test. The serialized sequence lock is a single short critical section at commit; its throughput headroom should be re-measured if load grows well beyond the stated target.

## What I did not do

- No UI, authentication/login, operator verification, hierarchy CRUD, or bin-management endpoints.
- No pagination or retention policy for ledger history, and no expiry for idempotency records.
- No durable event queue/replay for SSE and no Redis or message broker.
- No long-duration soak test, multi-host benchmark, or cloud/Kubernetes deployment.
- No Dockerfile or Compose file; Docker is deliberately excluded.
- The mandatory final reflective write-up must be written personally by the candidate; it is not generated in the repository.

## ADR records

### ADR-001: Single Node.js/Express service with PostgreSQL and raw SQL

- **Status:** Accepted; containerization part superseded by ADR-009
- **Decision:** Build one Express service using Node.js, `pg`, and PostgreSQL. Use raw parameterized SQL and a small modular structure: HTTP routes, one shared inventory transaction service, database setup, and a stream relay. Run the API with Node.js against a locally installed PostgreSQL service.
- **Alternatives:** FastAPI/Python; ORM-based data access; separate services for inventory, audit, and streaming; SQLite; Redis-backed coordination.
- **Why:** PostgreSQL supplies durable ACID transactions, row locks, unique keys, and check constraints needed for the core invariants. One service and one datastore leave more of the 90 minutes for correctness and tests. Raw SQL keeps conflict handling and lock order visible. SQLite's single-writer behavior is a poor fit for concurrent writes; extra infrastructure adds failure modes without helping the required guarantees.
- **Revisit if:** The service must scale horizontally beyond what short PostgreSQL transactions and per-process SSE relays handle, or the selected runtime becomes a delivery risk during implementation.

### ADR-002: Current balance table plus append-only ledger

- **Status:** Accepted
- **Decision:** Keep `bin_stock` as a current-state table and `ledger_entries` as immutable history. Update both in the same transaction. Store each successful transaction's affected balances in the ledger as `balances_after`. Use a database trigger to reject updates/deletes on the ledger.
- **Alternatives:** Compute every snapshot by replaying the ledger; store only the ledger (full event sourcing); store balances without a ledger; use an ORM event subscriber to create history.
- **Why:** Snapshot reads must be a fast primary-key lookup and must not scan or lock history. The ledger gives the auditor a complete, immutable record and gives the stream relay an exact per-transaction event payload. A trigger makes immutability enforceable rather than relying only on application discipline.
- **Revisit if:** The ledger grows enough that `balances_after` storage or unbounded bin-history queries become a real cost; at that point add pagination/retention without changing the write protocol.

### ADR-003: Row locks in sorted bin order under Read Committed

- **Status:** Accepted
- **Decision:** Use PostgreSQL's default `READ COMMITTED` isolation. In each write transaction, lock all affected `bin_stock` rows with `SELECT ... FOR UPDATE` in ascending `bin_id` order, then validate and update them. Keep transactions short. Use `CHECK` constraints as a final backstop.
- **Alternatives:** `SERIALIZABLE` isolation with retries; optimistic version checking with retry loops; a single conditional `UPDATE ... WHERE quantity >= requested` for every rule; application-level mutexes.
- **Why:** A row lock serializes only the competing bins, and sorted locking avoids deadlocks for opposite-direction Moves. It handles the empty-destination race because every bin already has a row. Validation rules are easier to read once the rows are locked, and the database constraints catch bugs. Serializable isolation and optimistic retries add retry handling and complex failure responses without improving the result for these small locked row sets. In-memory locks fail with multiple processes and restarts.
- **Revisit if:** Contention on specific hot bins makes wait latency unacceptable at the target load. Conditional updates or finer-grained reservation designs could then be measured, but only while preserving the same invariants.

### ADR-004: Claim idempotency keys in the same transaction and store the exact response

- **Status:** Accepted
- **Decision:** Use the `idempotency` table's primary key on `transaction_id` to claim a request inside the write transaction. Insert with `ON CONFLICT DO NOTHING`; concurrent duplicates wait on that insert. Store a semantic request fingerprint and the final HTTP status/body before commit. On conflict, compare the fingerprint: replay the stored result if equal, otherwise return `409`. Exclude `client_ts` from the fingerprint.
- **Alternatives:** Look up the ID first and then process; an in-memory `Map`; a Redis `SET NX` lock; a separate idempotency service; recomputing the response from current stock on retry.
- **Why:** A separate check-then-insert is itself a race. The unique key makes PostgreSQL the arbiter for sequential, concurrent, and post-restart retries. Claiming in the same transaction means a rollback releases the claim and a commit publishes the outcome atomically with the stock change. Stored responses are essential because the current balance may differ when a retry arrives.
- **Revisit if:** Idempotency records need an expiry/retention policy or the database is replaced by a store without transactional unique constraints.

### ADR-005: Reject conflicting offline transactions and record the attempt

- **Status:** Accepted
- **Decision:** Evaluate every request against current stock at commit time. If a queued Pick requests more than remains, reject it with `409`, record a permanent `REJECTED` ledger entry, and leave inventory unchanged. Do not use `client_ts` for ordering. Retrying the rejected transaction ID continues to replay the rejection; reconciliation and any corrective movement require a new transaction.
- **Alternatives:** Allow temporary negative stock; partially fulfil the Pick; prioritize older device timestamps; keep an operator's quantity reserved while offline; silently adjust stock later.
- **Why:** The brief states that correctness must never be traded for performance and forbids negative stock. Reservations cannot be created before the server receives a request, and backdating would overwrite the meaning of the committed online Pick. A recorded rejection preserves the physical discrepancy for a supervisor without corrupting digital stock.
- **Revisit if:** The product adds an explicit reservation or offline synchronization workflow with a different business policy; it must still resolve the physical/digital conflict explicitly.

### ADR-006: SSE fed by a 250 ms ledger poller

- **Status:** Accepted; sequence-watermark details amended by ADR-015
- **Decision:** Provide `GET /stream/inventory` as Server-Sent Events. A background relay polls the ledger every 250 ms for successful entries after its last sequence number and fans each event out through bounded per-client queues. Store exact balances in each ledger row. Disconnect slow clients and rely on snapshot refetch after reconnect.
- **Alternatives:** WebSockets; PostgreSQL `LISTEN/NOTIFY`; Redis pub/sub; one database poll per connected client; direct notification from the writer while its transaction is still open.
- **Why:** Updates are one-way and the target is under one second, so SSE is simpler than WebSockets. A 250 ms indexed ledger read easily meets the target and avoids missed-notification behavior when an application process restarts. Reading committed ledger rows does not touch or lock `bin_stock`. Bounded queues ensure a slow monitor cannot delay writers. Redis and a durable outbox are unnecessary infrastructure for this slice.
- **Revisit if:** The latency target tightens, stream volume grows enough that polling is wasteful, or multiple relays need lower-latency coordination. `LISTEN/NOTIFY` or a dedicated change feed could then replace polling.

### ADR-007: Record business rejections in the ledger, not validation errors

- **Status:** Accepted
- **Decision:** Insert a `REJECTED` ledger row for valid requests that violate stock or batch rules, and store that outcome for idempotent replay. Do not create ledger rows for malformed requests, unknown bins, or unexpected infrastructure failures.
- **Alternatives:** Record every HTTP error; record only successful stock moves; keep rejections only in application logs.
- **Why:** An attempted offline Pick that is refused is operationally important and should be visible to supervisors. Malformed requests cannot reliably reference a valid bin or transaction in the warehouse history, and failed database transactions must roll back completely so clients can safely retry.
- **Revisit if:** Audit policy requires a separate security/error event log; that can be added without changing inventory history.

### ADR-008: Deliver a focused vertical slice

- **Status:** Accepted
- **Decision:** Implement only the six required endpoints, database constraints/seed data, and verification needed for the stated invariants. Seed bins such as `A-12` and `B-05`; reject unknown bins. Exclude authentication, UI, hierarchy CRUD, pagination, and operator management.
- **Alternatives:** Build login, a supervisor dashboard, bin creation APIs, or a broader WMS model first.
- **Why:** The brief explicitly excludes those features and gives a 90-minute limit. Correct concurrency, atomic moves, idempotency, and batch isolation are the highest-value risks; extra surface area would reduce time for those and for testing.
- **Revisit if:** The assessment is extended beyond 90 minutes or the brief changes to require management APIs or a UI.

### ADR-009: Run PostgreSQL locally without Docker

- **Status:** Accepted; supersedes the containerization part of ADR-001
- **Decision:** Use the PostgreSQL server installed on the development machine and start the API directly with Node.js. Configure the connection through `.env` using standard `PG*` variables. Commit `.env.example`, ignore `.env`, and provide a separate `npm run db:setup` command. Do not add a Dockerfile or Compose file.
- **Alternatives:** Docker Compose for PostgreSQL and API; a container for PostgreSQL only; an embedded database such as SQLite.
- **Why:** The user runs PostgreSQL locally and explicitly excluded Docker. The brief also makes Docker optional. Direct local processes remove image, port-mapping, and volume setup while preserving the PostgreSQL locking, constraints, and transactional behavior the design depends on.
- **Revisit if:** Reproducible isolated environments are needed across machines or the project is deployed to an environment that expects containers. The schema and application code are independent of that packaging choice.

### ADR-010: Bootstrap the schema with one idempotent SQL file

- **Status:** Accepted
- **Decision:** Keep the complete initial schema in `db/schema.sql`, executed inside a transaction by `scripts/db-setup.js`. Use `IF NOT EXISTS` for tables and indexes, recreate named triggers safely, and seed bins with `ON CONFLICT DO NOTHING`. Require the empty database itself to be created separately with `psql`.
- **Alternatives:** A migration framework such as `node-pg-migrate`; ORM-generated migrations; executing DDL automatically on every server start; numbering the initial schema as managed migration files.
- **Why:** There are only five small tables and a 90-minute time limit. One readable, re-runnable file avoids another dependency and can be inspected in one place. Running it in a transaction prevents a partially created schema on error, and the setup command was verified twice against the same database without duplicate seed rows. It also upgrades a database from the earlier identity-based ledger sequence by dropping the identity and setting the counter to at least `MAX(seq)`.
- **Revisit if:** Schema changes must be applied incrementally to databases that already hold data. At that point introduce ordered, versioned migrations and stop editing the historical schema in place.

### ADR-011: Load `.env` locally and fail fast on unusable configuration

- **Status:** Accepted
- **Decision:** Load the project-root `.env` with `dotenv`, validate `PORT` and `PGPORT` ranges, require `PGDATABASE` and `PGUSER`, and pass standard `PG*` values to both the server pool and setup script. Check the database connection before listening, and have `/health` retry `SELECT 1` for each request so an already-running server reports `503` if the database later fails.
- **Alternatives:** Hard-code local credentials; rely only on shell environment variables; let the server start even when the database is unreachable; use a third-party configuration framework.
- **Why:** Credentials stay out of Git, environment variables set by the shell or test runner override `.env`, and missing or invalid settings fail immediately with a clear message. The health check reflects current database availability instead of only process liveness.
- **Revisit if:** The service moves to a managed secret store or needs environment-specific validation beyond the local setup.

### ADR-012: Lock rows, plan the change in application code, then update in one transaction

- **Status:** Accepted
- **Decision:** For each valid write, claim the idempotency key, lock all affected `bin_stock` rows in sorted bin order with `SELECT ... FOR UPDATE`, evaluate the operation against those locked rows, and then issue the stock updates and ledger insert in the same transaction. A source that reaches zero has its Product + Batch cleared. A Move with identical source and destination bins is rejected as a `422` validation error before consuming a transaction ID.
- **Alternatives:** Conditional `UPDATE ... WHERE quantity >= requested` statements alone; serializable isolation with retries; computing balances in JavaScript without locking.
- **Why:** The row locks make the stock check and update one critical section for each bin, including empty destinations, and sorted order prevents opposite-direction Move deadlocks. The rules for clearing identity when a bin empties are easier to express once the row is locked. The check constraint remains a final backstop. Same-bin Move is structurally invalid rather than a stock-state conflict, so it is handled as validation and has no ledger representation.
- **Revisit if:** Hot-bin lock contention fails the latency target; conditional updates or reservation techniques could then be evaluated without weakening the invariants.

### ADR-013: SSE relay with 250 ms ledger polling and bounded per-client queues

- **Status:** Accepted
- **Decision:** Run a per-process relay that queries `ledger_entries` in sequence order every 250 ms, advances past rejected rows without publishing them, and publishes `inventory.updated` events for `APPLIED` rows. Include the stored `balances_after` and `seq` as the SSE event ID. Use bounded in-memory queues, disconnect slow clients, send keep-alive comments, and require reconnecting clients to refetch snapshots.
- **Alternatives:** PostgreSQL `LISTEN/NOTIFY`; WebSockets; Redis pub/sub; per-client polling; notifying clients inside the write transaction.
- **Why:** The target is under one second, and polling an indexed append-only ledger at 250 ms is simple, survives process restarts, and never locks `bin_stock`. Storing the post-transaction balances in the ledger gives the relay the exact state for each event. Bounded queues ensure a slow supervisor connection cannot delay writers or grow memory without limit. A newly connected client may see a recent committed event, which is safe when events are applied by sequence number.
- **Revisit if:** Event latency requirements tighten or polling load becomes significant; then transactional `LISTEN/NOTIFY` or a dedicated outbox change feed could replace the poller.

### ADR-014: Stable HTTP response shapes and explicit error contracts

- **Status:** Accepted
- **Decision:** Use `200` for `APPLIED` responses and stored replays, `409` for recorded business rejections, `422` for validation failures, `404` for unknown bins, and `500`/`503` for infrastructure failures. Store the exact response JSON and HTTP status in `idempotency` and return them unchanged on retry. Name the balance map `balances_after` (keyed by bin ID). `GET /inventory/{bin}` returns the snapshot object; `GET /transactions/{bin}` returns `{ bin_id, transactions }` in ascending sequence order. Optional `operation` must match the route; `order_id` and `client_ts` are optional.
- **Alternatives:** Recompute responses from current stock on retry; use `201` for first writes and `200` for replay; return only `204 No Content`; return a bare array from the transaction-history endpoint.
- **Why:** Deterministic replay is an explicit requirement, so the acknowledgment cannot depend on later stock changes. Separating stored business rejections (`409`) from malformed requests (`422`) makes retries predictable and keeps ledger history meaningful. Self-describing GET responses are easier to consume and document.
- **Revisit if:** An external API specification requires different status codes or envelopes; the stored response mechanism can accommodate it, but existing stored records would need compatibility handling.

### ADR-015: Serialize ledger sequence allocation through commit

- **Status:** Accepted
- **Decision:** Replace the identity-generated ledger sequence with a single-row `ledger_sequence` counter. Within the write transaction, after stock rows are locked and updated, increment the counter row with an `UPDATE ... RETURNING` and use that value as `ledger_entries.seq`. The counter row lock is held until commit or rollback. `db:setup` creates the counter, upgrades an old identity column with `DROP IDENTITY IF EXISTS`, and initializes the counter to at least `MAX(seq)`.
- **Alternatives:** Keep the identity sequence and poll with a lookback window and deduplication; use PostgreSQL `LISTEN/NOTIFY` or Redis pub/sub; mark rows published in a separate outbox; coordinate SSE clients without a sequence watermark.
- **Why:** PostgreSQL identity values are allocated before commit, so concurrent transactions can allocate sequence 5 and 6, let 6 commit first, and commit 5 later. A poller that advances past 6 would never see 5, silently dropping a stock-change event. A lock held through commit makes a higher sequence impossible to commit before a lower one, so `seq > last_processed` is a safe watermark and event order equals commit order. A lookback window is probabilistic rather than guaranteed. The counter lock is taken last, after bin locks, so it cannot create a lock cycle. Benchmarking with 50 concurrent clients stayed within the p95 targets.
- **Revisit if:** The serialized counter becomes a throughput bottleneck at higher scale. Then move to transactional `LISTEN/NOTIFY`, a commit-ordered outbox, or another change-feed mechanism with an explicit ordering argument.

## Where the AI was wrong and how I caught it

- **The SSE watermark could skip late-committing lower sequence numbers.** The original AI-written design used an identity-generated ledger `seq` and advanced the poller past the highest sequence it had seen. During the final review I found the concurrency flaw: sequence values are allocated before commit, so a transaction with sequence 6 could commit and be processed before a transaction with sequence 5; when 5 committed later, the `seq > 6` query would never return it and its stock-change event would be lost. The original SSE concurrency test only exercised sequential mutations, so it did not expose this. I added the `ledger_sequence` row lock (ADR-015), an upgrade path for existing databases, and a test that performs 20 concurrent receives across different bins and requires all 20 events to arrive exactly once in sequence order. I also moved the stream watermark advance after publication so a formatting/publish failure cannot skip a row.
- **New SSE connection received an older committed event.** The first AI-written SSE test assumed that opening the stream and then mutating stock would make the mutation's event the first event received. The test failed with event ID `33` instead of `35`: the 250 ms poller had not yet processed the setup Receive committed just before the connection, so it delivered that committed event to the new client. This is acceptable at-least-recent delivery because events are ordered by ledger `seq` and clients can refetch snapshots. I changed the test to open the stream before generating events, documented the behavior, and kept strict event-ID assertions.
- **Blank database error messages.** The first AI-written startup error handler printed `err.message`. When tested against a closed local port, it produced `Unable to connect to PostgreSQL:` with no reason. The `pg` driver wraps connection refusal in an `AggregateError` whose own message is empty and whose useful messages are in `err.errors`. I added `src/errors.js` (`describeError`) and used it in server startup, the health handler, and `db:setup`; retesting showed `connect ECONNREFUSED ::1:...; connect ECONNREFUSED 127.0.0.1:...`. This was caught by deliberately testing a failed database connection rather than testing only the happy path.
- **Planning assumption changed by the user.** The initial planning documents assumed Docker Compose, but the user explicitly required a locally installed PostgreSQL without Docker before implementation. This was a requirement change rather than a technical defect and is recorded in ADR-009.
