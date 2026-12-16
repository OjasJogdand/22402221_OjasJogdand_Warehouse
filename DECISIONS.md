# Decisions

Last updated: 2026-12-16

This is a living decision log. The status summary is updated as implementation and verification progress.

## What works

- Local backend foundation: Express app, JSON parsing/errors, PostgreSQL connection pool, startup database check, and graceful shutdown.
- Database bootstrap through `npm run db:setup`: four tables, check constraints, indexes, append-only ledger triggers, and seeded bins `A-12` and `B-05`. Re-running the script is safe and does not duplicate data.
- `GET /health` returns `200` when `SELECT 1` succeeds and `503` when PostgreSQL is unavailable. Recovery to `200` after PostgreSQL restarts was verified.
- Git repository, remote on GitHub, and the automatic `PROMPTS.md` commit/push watcher are working.
- Planning and setup documentation: `DESIGN.md`, `ASSUMPTIONS.md`, and `README.md`.

## What partly works

- The backend foundation is working, but inventory operations are not implemented yet. The schema is ready for them; the inventory endpoints and stream described in `DESIGN.md` remain design only.

## What I did not do

- No inventory APIs (`receive`, `pick`, `move`, bin snapshot, transaction history) or SSE stream yet.
- No inventory concurrency harness, idempotency integration tests, or latency measurements yet.
- No Dockerfile or Compose file; Docker is deliberately excluded.
- Deliberately out of scope: production UI, authentication/login, hierarchy CRUD, complete WMS features, cloud/Kubernetes deployment, and durable stream delivery.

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

- **Status:** Accepted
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
- **Why:** There are only four stable tables and a 90-minute time limit. One readable, re-runnable file avoids another dependency and can be inspected in one place. Running it in a transaction prevents a partially created schema on error, and the setup command was verified twice against the same database without duplicate seed rows.
- **Revisit if:** Schema changes must be applied incrementally to databases that already hold data. At that point introduce ordered, versioned migrations and stop editing the historical schema in place.

### ADR-011: Load `.env` locally and fail fast on unusable configuration

- **Status:** Accepted
- **Decision:** Load the project-root `.env` with `dotenv`, validate `PORT` and `PGPORT` ranges, require `PGDATABASE` and `PGUSER`, and pass standard `PG*` values to both the server pool and setup script. Check the database connection before listening, and have `/health` retry `SELECT 1` for each request so an already-running server reports `503` if the database later fails.
- **Alternatives:** Hard-code local credentials; rely only on shell environment variables; let the server start even when the database is unreachable; use a third-party configuration framework.
- **Why:** Credentials stay out of Git, environment variables set by the shell or test runner override `.env`, and missing or invalid settings fail immediately with a clear message. The health check reflects current database availability instead of only process liveness.
- **Revisit if:** The service moves to a managed secret store or needs environment-specific validation beyond the local setup.

## Where the AI was wrong and how I caught it

- **Blank database error messages.** The first AI-written startup error handler printed `err.message`. When tested against a closed local port, it produced `Unable to connect to PostgreSQL:` with no reason. The `pg` driver wraps connection refusal in an `AggregateError` whose own message is empty and whose useful messages are in `err.errors`. I added `src/errors.js` (`describeError`) and used it in server startup, the health handler, and `db:setup`; retesting showed `connect ECONNREFUSED ::1:...; connect ECONNREFUSED 127.0.0.1:...`. This was caught by deliberately testing a failed database connection rather than testing only the happy path.
- **Planning assumption changed by the user.** The initial planning documents assumed Docker Compose, but the user explicitly required a locally installed PostgreSQL without Docker before implementation. This was a requirement change rather than a technical defect and is recorded in ADR-009.
