const crypto = require('node:crypto');
const db = require('./db');
const { ApiError } = require('./errors');

function dbInteger(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error(`Database integer is outside the safe JavaScript range: ${value}`);
  }
  return number;
}

function toIso(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function buildFingerprint(input) {
  const canonical = {
    operation: input.operation,
    product_id: input.productId,
    batch_id: input.batchId,
    quantity: input.quantity,
    operator_id: input.operatorId,
    order_id: input.orderId,
  };

  if (input.operation === 'MOVE') {
    canonical.from_bin = input.fromBin;
    canonical.to_bin = input.toBin;
  } else {
    canonical.bin = input.bin;
  }

  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function getAffectedBins(input) {
  if (input.operation === 'MOVE') {
    return [input.fromBin, input.toBin];
  }
  return [input.bin];
}

function getLedgerBins(input) {
  if (input.operation === 'RECEIVE') {
    return { fromBin: null, toBin: input.bin };
  }
  if (input.operation === 'PICK') {
    return { fromBin: input.bin, toBin: null };
  }
  return { fromBin: input.fromBin, toBin: input.toBin };
}

function rejection(errorCode, message) {
  return { applied: false, errorCode, message };
}

function checkSource(row, input) {
  if (row.quantity === 0) {
    return rejection('INSUFFICIENT_STOCK', `Bin ${row.binId} is empty.`);
  }
  if (row.productId !== input.productId || row.batchId !== input.batchId) {
    return rejection(
      'BATCH_MISMATCH',
      `Bin ${row.binId} contains ${row.productId} / ${row.batchId}, not ${input.productId} / ${input.batchId}.`
    );
  }
  if (row.quantity < input.quantity) {
    return rejection(
      'INSUFFICIENT_STOCK',
      `Bin ${row.binId} has only ${row.quantity} available; ${input.quantity} requested.`
    );
  }
  return null;
}

function planOperation(input, rowsByBin) {
  if (input.operation === 'RECEIVE') {
    const row = rowsByBin.get(input.bin);
    if (
      row.quantity > 0 &&
      (row.productId !== input.productId || row.batchId !== input.batchId)
    ) {
      return rejection(
        'BATCH_MISMATCH',
        `Bin ${row.binId} already contains ${row.productId} / ${row.batchId}.`
      );
    }

    const nextQuantity = row.quantity + input.quantity;
    if (!Number.isSafeInteger(nextQuantity)) {
      return rejection('QUANTITY_LIMIT_EXCEEDED', 'The resulting quantity is too large.');
    }

    return {
      applied: true,
      updates: [
        {
          binId: row.binId,
          productId: input.productId,
          batchId: input.batchId,
          quantity: nextQuantity,
        },
      ],
    };
  }

  if (input.operation === 'PICK') {
    const row = rowsByBin.get(input.bin);
    const sourceError = checkSource(row, input);
    if (sourceError) {
      return sourceError;
    }

    const remaining = row.quantity - input.quantity;
    return {
      applied: true,
      updates: [
        {
          binId: row.binId,
          productId: remaining === 0 ? null : input.productId,
          batchId: remaining === 0 ? null : input.batchId,
          quantity: remaining,
        },
      ],
    };
  }

  if (input.operation === 'MOVE') {
    const source = rowsByBin.get(input.fromBin);
    const sourceError = checkSource(source, input);
    if (sourceError) {
      return sourceError;
    }

    const destination = rowsByBin.get(input.toBin);
    if (
      destination.quantity > 0 &&
      (destination.productId !== input.productId || destination.batchId !== input.batchId)
    ) {
      return rejection(
        'DESTINATION_BATCH_MISMATCH',
        `Destination bin ${destination.binId} contains ${destination.productId} / ${destination.batchId}.`
      );
    }

    const destinationQuantity = destination.quantity + input.quantity;
    if (!Number.isSafeInteger(destinationQuantity)) {
      return rejection('QUANTITY_LIMIT_EXCEEDED', 'The resulting quantity is too large.');
    }

    const sourceQuantity = source.quantity - input.quantity;
    return {
      applied: true,
      updates: [
        {
          binId: source.binId,
          productId: sourceQuantity === 0 ? null : input.productId,
          batchId: sourceQuantity === 0 ? null : input.batchId,
          quantity: sourceQuantity,
        },
        {
          binId: destination.binId,
          productId: input.productId,
          batchId: input.batchId,
          quantity: destinationQuantity,
        },
      ],
    };
  }

  throw new Error(`Unsupported operation: ${input.operation}`);
}

async function insertLedgerEntry(client, input, entry) {
  // This row lock is held until commit, so a higher sequence can never commit
  // before a lower sequence. The SSE relay relies on that commit-order guarantee.
  const sequenceResult = await client.query(
    `UPDATE ledger_sequence
     SET last_seq = last_seq + 1
     WHERE id = 1
     RETURNING last_seq`
  );
  if (sequenceResult.rowCount !== 1) {
    throw new Error('Ledger sequence counter is missing; run npm run db:setup.');
  }
  const seq = sequenceResult.rows[0].last_seq;

  const result = await client.query(
    `INSERT INTO ledger_entries (
       seq, transaction_id, operation, status, product_id, batch_id,
       from_bin, to_bin, quantity, operator_id, order_id, client_ts,
       error_code, balances_after
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
     RETURNING server_ts`,
    [
      seq,
      input.transactionId,
      input.operation,
      entry.status,
      input.productId,
      input.batchId,
      entry.fromBin,
      entry.toBin,
      input.quantity,
      input.operatorId,
      input.orderId,
      input.clientTs,
      entry.errorCode,
      entry.balancesAfter === null ? null : JSON.stringify(entry.balancesAfter),
    ]
  );
  return {
    seq,
    server_ts: result.rows[0].server_ts,
  };
}

async function completeIdempotency(client, transactionId, status, body) {
  const result = await client.query(
    `UPDATE idempotency
     SET http_status = $2,
         response_body = $3::jsonb,
         completed_at = clock_timestamp()
     WHERE transaction_id = $1`,
    [transactionId, status, JSON.stringify(body)]
  );
  if (result.rowCount !== 1) {
    throw new Error(`Idempotency claim for ${transactionId} was not found.`);
  }
}

function baseResponse(input, ledgerRow, status) {
  const { fromBin, toBin } = getLedgerBins(input);
  return {
    seq: dbInteger(ledgerRow.seq),
    transaction_id: input.transactionId,
    operation: input.operation,
    status,
    product_id: input.productId,
    batch_id: input.batchId,
    from_bin: fromBin,
    to_bin: toBin,
    quantity: input.quantity,
    operator_id: input.operatorId,
    order_id: input.orderId,
    client_ts: input.clientTs,
    server_ts: toIso(ledgerRow.server_ts),
  };
}

async function processMovement(input) {
  const fingerprint = buildFingerprint(input);
  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');

    const claim = await client.query(
      `INSERT INTO idempotency (transaction_id, request_fingerprint)
       VALUES ($1, $2)
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING transaction_id`,
      [input.transactionId, fingerprint]
    );

    if (claim.rowCount === 0) {
      const existingResult = await client.query(
        `SELECT request_fingerprint, http_status, response_body
         FROM idempotency
         WHERE transaction_id = $1`,
        [input.transactionId]
      );
      const existing = existingResult.rows[0];

      if (!existing) {
        throw new Error(`Idempotency record for ${input.transactionId} disappeared.`);
      }

      await client.query('ROLLBACK');

      if (existing.request_fingerprint !== fingerprint) {
        return {
          status: 409,
          body: {
            error: 'idempotency_key_reused',
            message: 'transaction_id was already used with a different request.',
          },
        };
      }

      if (existing.http_status === null || existing.response_body === null) {
        throw new Error(`Idempotency record for ${input.transactionId} is incomplete.`);
      }

      return {
        status: existing.http_status,
        body: existing.response_body,
      };
    }

    const binIds = [...new Set(getAffectedBins(input))].sort();
    const rowsByBin = new Map();

    for (const binId of binIds) {
      const result = await client.query(
        `SELECT bin_id, product_id, batch_id, quantity, version
         FROM bin_stock
         WHERE bin_id = $1
         FOR UPDATE`,
        [binId]
      );

      if (result.rowCount === 0) {
        throw new ApiError(404, 'bin_not_found', `Bin ${binId} was not found.`);
      }

      const row = result.rows[0];
      rowsByBin.set(binId, {
        binId: row.bin_id,
        productId: row.product_id,
        batchId: row.batch_id,
        quantity: dbInteger(row.quantity),
        version: dbInteger(row.version),
      });
    }

    const plan = planOperation(input, rowsByBin);
    const { fromBin, toBin } = getLedgerBins(input);

    if (!plan.applied) {
      const ledgerRow = await insertLedgerEntry(client, input, {
        status: 'REJECTED',
        fromBin,
        toBin,
        errorCode: plan.errorCode,
        balancesAfter: null,
      });

      const response = {
        ...baseResponse(input, ledgerRow, 'REJECTED'),
        error_code: plan.errorCode,
        message: plan.message,
        balances_after: null,
      };

      await completeIdempotency(client, input.transactionId, 409, response);
      await client.query('COMMIT');
      return { status: 409, body: response };
    }

    const updates = [...plan.updates].sort((left, right) =>
      left.binId.localeCompare(right.binId)
    );
    const balancesAfter = {};

    for (const update of updates) {
      const updated = await client.query(
        `UPDATE bin_stock
         SET product_id = $2,
             batch_id = $3,
             quantity = $4,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE bin_id = $1
         RETURNING version`,
        [update.binId, update.productId, update.batchId, update.quantity]
      );

      balancesAfter[update.binId] = {
        product_id: update.productId,
        batch_id: update.batchId,
        quantity: update.quantity,
        version: dbInteger(updated.rows[0].version),
      };
    }

    const ledgerRow = await insertLedgerEntry(client, input, {
      status: 'APPLIED',
      fromBin,
      toBin,
      errorCode: null,
      balancesAfter,
    });

    const response = {
      ...baseResponse(input, ledgerRow, 'APPLIED'),
      balances_after: balancesAfter,
    };

    await completeIdempotency(client, input.transactionId, 200, response);
    await client.query('COMMIT');
    return { status: 200, body: response };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function mapLedgerRow(row) {
  return {
    seq: dbInteger(row.seq),
    transaction_id: row.transaction_id,
    operation: row.operation,
    status: row.status,
    product_id: row.product_id,
    batch_id: row.batch_id,
    from_bin: row.from_bin,
    to_bin: row.to_bin,
    quantity: dbInteger(row.quantity),
    operator_id: row.operator_id,
    order_id: row.order_id,
    client_ts: toIso(row.client_ts),
    server_ts: toIso(row.server_ts),
    error_code: row.error_code,
  };
}

async function receive(input) {
  return processMovement(input);
}

async function pick(input) {
  return processMovement(input);
}

async function move(input) {
  return processMovement(input);
}

async function getBinInventory(binId) {
  const result = await db.query(
    `SELECT b.bin_id, b.plant_id, b.warehouse_id, b.zone_id,
            s.product_id, s.batch_id, s.quantity, s.version, s.updated_at
     FROM bins b
     JOIN bin_stock s ON s.bin_id = b.bin_id
     WHERE b.bin_id = $1`,
    [binId]
  );

  if (result.rowCount === 0) {
    throw new ApiError(404, 'bin_not_found', `Bin ${binId} was not found.`);
  }

  const row = result.rows[0];
  return {
    bin_id: row.bin_id,
    plant_id: row.plant_id,
    warehouse_id: row.warehouse_id,
    zone_id: row.zone_id,
    product_id: row.product_id,
    batch_id: row.batch_id,
    quantity: dbInteger(row.quantity),
    version: dbInteger(row.version),
    updated_at: toIso(row.updated_at),
  };
}

async function getBinTransactions(binId) {
  const binResult = await db.query('SELECT 1 FROM bins WHERE bin_id = $1', [binId]);
  if (binResult.rowCount === 0) {
    throw new ApiError(404, 'bin_not_found', `Bin ${binId} was not found.`);
  }

  const result = await db.query(
    `SELECT seq, transaction_id, operation, status, product_id, batch_id,
            from_bin, to_bin, quantity, operator_id, order_id, client_ts,
            server_ts, error_code
     FROM ledger_entries
     WHERE from_bin = $1 OR to_bin = $1
     ORDER BY seq ASC`,
    [binId]
  );

  return {
    bin_id: binId,
    transactions: result.rows.map(mapLedgerRow),
  };
}

module.exports = {
  receive,
  pick,
  move,
  getBinInventory,
  getBinTransactions,
};
