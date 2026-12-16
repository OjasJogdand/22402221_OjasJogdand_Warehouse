const db = require('./db');
const { describeError } = require('./errors');

const POLL_INTERVAL_MS = 250;
const POLL_PAGE_SIZE = 500;
const HEARTBEAT_INTERVAL_MS = 15000;
const MAX_PENDING_WRITES = 100;

const clients = new Set();
let pollTimer = null;
let heartbeatTimer = null;
let lastSeq = null;
let polling = false;
let lastPollError = null;

function closeClient(client) {
  if (client.closed) {
    return;
  }
  client.closed = true;
  clients.delete(client);
  try {
    if (!client.res.writableEnded) {
      client.res.end();
    }
  } catch {
    // The socket may already be gone.
  }
}

function flushClient(client) {
  if (client.closed || client.writing) {
    return;
  }

  while (client.queue.length > 0) {
    const chunk = client.queue.shift();
    let canContinue;
    try {
      canContinue = client.res.write(chunk);
    } catch {
      closeClient(client);
      return;
    }

    if (!canContinue) {
      client.writing = true;
      client.res.once('drain', () => {
        client.writing = false;
        flushClient(client);
      });
      return;
    }
  }
}

function enqueue(client, chunk) {
  if (client.closed) {
    return;
  }
  if (client.queue.length >= MAX_PENDING_WRITES) {
    closeClient(client);
    return;
  }
  client.queue.push(chunk);
  flushClient(client);
}

function addClient(res) {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write(': connected\n\n');

  const client = {
    res,
    queue: [],
    writing: false,
    closed: false,
  };

  clients.add(client);

  const cleanup = () => {
    client.closed = true;
    clients.delete(client);
  };

  res.on('close', cleanup);
  res.on('error', cleanup);
}

function formatEvent(entry) {
  const data = {
    seq: Number(entry.seq),
    transaction_id: entry.transaction_id,
    operation: entry.operation,
    product_id: entry.product_id,
    batch_id: entry.batch_id,
    from_bin: entry.from_bin,
    to_bin: entry.to_bin,
    quantity: Number(entry.quantity),
    operator_id: entry.operator_id,
    order_id: entry.order_id,
    server_ts:
      entry.server_ts instanceof Date
        ? entry.server_ts.toISOString()
        : new Date(entry.server_ts).toISOString(),
    balances_after: entry.balances_after,
  };

  return `id: ${data.seq}\nevent: inventory.updated\ndata: ${JSON.stringify(data)}\n\n`;
}

function publish(chunk) {
  for (const client of [...clients]) {
    enqueue(client, chunk);
  }
}

async function pollOnce() {
  if (polling || lastSeq === null) {
    return;
  }

  polling = true;
  try {
    let rows;
    do {
      const result = await db.query(
        `SELECT seq, transaction_id, operation, status, product_id, batch_id,
                from_bin, to_bin, quantity, operator_id, order_id, server_ts,
                balances_after
         FROM ledger_entries
         WHERE seq > $1
         ORDER BY seq ASC
         LIMIT $2`,
        [lastSeq, POLL_PAGE_SIZE]
      );
      rows = result.rows;

      for (const entry of rows) {
        lastSeq = Number(entry.seq);
        if (entry.status === 'APPLIED') {
          publish(formatEvent(entry));
        }
      }
    } while (rows.length === POLL_PAGE_SIZE);

    lastPollError = null;
  } finally {
    polling = false;
  }
}

function pollSafely() {
  if (polling) {
    return;
  }

  pollOnce().catch((err) => {
    const message = describeError(err);
    if (message !== lastPollError) {
      console.error('Inventory stream poll failed:', message);
      lastPollError = message;
    }
  });
}

async function start() {
  if (pollTimer) {
    return;
  }

  const result = await db.query(
    'SELECT COALESCE(MAX(seq), 0)::text AS max_seq FROM ledger_entries'
  );
  const maxSeq = Number(result.rows[0].max_seq);
  if (!Number.isSafeInteger(maxSeq)) {
    throw new Error('Ledger sequence is outside the safe JavaScript range.');
  }
  lastSeq = maxSeq;

  pollTimer = setInterval(pollSafely, POLL_INTERVAL_MS);
  heartbeatTimer = setInterval(() => {
    for (const client of [...clients]) {
      enqueue(client, ': keep-alive\n\n');
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function stop() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const client of [...clients]) {
    closeClient(client);
  }
  lastSeq = null;
  lastPollError = null;
}

module.exports = {
  addClient,
  start,
  stop,
};
