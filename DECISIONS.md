# Decisions

Last updated: 2026-12-16

This is a living decision log. The status summary is updated as implementation and verification progress.

## What works

- Git repository, remote on GitHub, and the automatic `PROMPTS.md` commit/push watcher are working.
- Prompt history is appended chronologically and pushed automatically.
- The planning baseline is defined in `DESIGN.md` and `ASSUMPTIONS.md`.

## What partly works

- Nothing application-related yet. The schema, API, and stream described in `DESIGN.md` are designed but not implemented at this commit.

## What I did not do

- No application code, database migrations, tests, concurrency harness, or latency measurements have been added yet.
- Deliberately out of scope: production UI, authentication/login, hierarchy CRUD, complete WMS features, cloud/Kubernetes deployment, and durable stream delivery.

## ADR records

### ADR-001: Single Node.js/Express service with PostgreSQL and raw SQL

- **Status:** Accepted
- **Decision:** Build one Express service using Node.js, `pg`, and PostgreSQL. Use raw parameterized SQL and a small modular structure: HTTP routes, one shared inventory transaction service, database setup, and a stream relay. Run the API and database with Docker Compose and a persistent database volume.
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

## Where the AI was wrong and how I caught it

No corrections recorded yet. This section will be updated with real examples only when an AI suggestion is caught conflicting with the brief, the schema constraints, or observed test behaviour.
