# Assumptions

The brief intentionally leaves several details open. These are the assumptions used for this implementation. Each is written so it can be revisited if a stakeholder decides differently.

## Domain and data

1. **Bin codes are globally unique.** The required API identifies a bin only as `{bin}` (and as `bin`, `from_bin`, or `to_bin` in bodies), with no plant or warehouse in the URL. Therefore `A-12` refers to one bin across the service. Plant, warehouse, and zone identifiers are stored on each bin for hierarchy context, but duplicate bin codes in different warehouses are not supported in this slice.

2. **The hierarchy is reference metadata, not a CRUD feature.** Plant, warehouse, zone, and bin records are created by seed data or migrations. The API rejects an unknown bin with `404`; it does not implicitly create a bin, because doing so would bypass the warehouse hierarchy.

3. **Quantities are positive whole units.** Requests may not contain zero, negative, fractional, or non-numeric quantities. A single unit of measure is assumed; unit conversion is out of scope.

4. **Packets are aggregated.** A bin may physically hold several packets, but the API tracks their total quantity and a single Product + Batch identity. Individual packet or serial-number tracking is not required by the required endpoints.

5. **An empty bin has no active identity.** Empty means quantity zero and both `product_id` and `batch_id` are null. When a Pick or Move reduces a bin to zero, its old identity is cleared and the bin may later accept any Product + Batch. Ledger history retains what was previously stored there.

6. **The requested identity must match the stored identity.** A Pick or Move source must name the Product + Batch actually present in the source bin. The service does not silently pick or move whatever happens to be in the bin. Receive into an occupied bin and Move into an occupied destination require the same Product + Batch as the request.

7. **Identifier strings are case-sensitive exact keys.** `A-12` and `a-12` are different identifiers. Leading and trailing whitespace is rejected rather than silently normalized. Identifiers, including `operator_id` and `order_id`, are non-empty strings with reasonable length limits.

## API and transaction outcomes

8. **The route determines the operation.** `POST /inventory/receive`, `/pick`, and `/move` imply the operation. If a client includes an `operation` field, it must match the route; it is not required.

9. **`order_id` is optional on Pick.** When supplied it is stored in the ledger and included in the idempotency fingerprint. Omitting it still produces a valid Pick, since the brief's required fields list an order only in the Pick example.

10. **`client_ts` is optional untrusted metadata.** If supplied it must be a valid timestamp and is stored, but it never determines stock order or priority. The server/database transaction timestamp is authoritative. This also allows the two `TXN-103` retries, whose `client_ts` values differ, to be treated as the same request.

11. **Idempotency is permanent within this slice.** A transaction ID is never reused or expired. The semantic fingerprint includes operation, bins, product, batch, quantity, operator, and order ID, and excludes `client_ts`. The same ID with different semantic fields is a `409` conflict and leaves the original outcome untouched.

12. **Replays return the original answer.** The first completed outcome (success or business rejection) is stored and replayed with the same HTTP status and body. Later stock changes do not alter an old acknowledgment.

13. **Business rejections are ledger events.** A valid request that fails a stock or batch rule is recorded once as `REJECTED` and permanently consumes that transaction ID. Rejected attempts do not change balances and do not emit stock-change events. A later retry with the same ID still returns the rejection; a new attempt requires a new ID.

14. **Malformed attempts and unknown bins are not ledger entries.** Requests with invalid/missing fields (`422`) or unknown bin identifiers (`404`) cannot be tied to a valid warehouse transaction and are not stored in the ledger. Infrastructure failures (`5xx`) roll back and are not stored either, so a retry may succeed.

15. **A Move to the same bin is invalid.** `from_bin` and `to_bin` must differ; the request is rejected as a `422` validation error without consuming a transaction ID or creating a ledger entry, rather than treated as a no-op.

## Offline behavior

16. **The server is online-only; handhelds queue requests.** This service does not implement a mobile queue. It assumes a device may deliver an old request later. Every queued request is evaluated against current stock at commit time, never by trusting the time it was recorded on the device.

17. **Physical and digital discrepancies are reconciled outside normal movement.** If an offline Pick conflicts with stock already consumed, correctness wins: the Pick is rejected, recorded, and left for supervisor reconciliation. The system does not allow negative stock, partial fulfilment, or a special override. Any correcting adjustment must be a separate, deliberate transaction after investigation.

## Reads, streaming, and operations

18. **Snapshots are single-bin snapshots.** `GET /inventory/{bin}` reflects committed state when its query executes. The balance information in a transaction response and stream event reflects the state immediately after that transaction, not current state at read time.

19. **The audit query is a complete, unpaginated list for this slice.** `GET /transactions/{bin}` returns all ledger entries where the bin is source or destination, oldest first by sequence. Pagination and retention policies are out of scope for the 90-minute slice.

20. **SSE is best-effort.** Events are pushed after commit, normally within 250 ms plus network time. A disconnected client may miss events; it must fetch current snapshots after reconnecting. SSE is not an audit log or guaranteed-delivery queue. No UI is built, so browser-specific UI behavior is not assumed.

21. **Each API process may run a relay.** The stream relay polls the shared ledger, so running more than one API process does not require Redis. Each process broadcasts to its own SSE clients. Ledger sequence numbers are allocated from a single counter row whose lock is held through commit, so sequence order equals commit order. Sequence numbers consumed by rejected transactions are skipped by the stream, while rolled-back transactions also roll back their sequence increment.

22. **Authentication is out of scope.** As stated in the brief, there is no login. `operator_id` is recorded as supplied; the service does not verify identity or permissions.

23. **The deployment target is local and persistent.** PostgreSQL runs as a locally installed service on the developer's machine, and the API is started with Node.js; Docker is not required. No cloud deployment, high-availability failover, Kubernetes, or horizontal scaling configuration is required. Timestamps are stored with timezone in UTC and serialized as ISO 8601.
