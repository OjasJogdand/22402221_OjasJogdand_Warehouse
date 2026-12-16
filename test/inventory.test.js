const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');
const db = require('../src/db');
const stream = require('../src/stream');

let server;
let baseUrl;
let sequence = 0;

function nextId(prefix) {
  sequence += 1;
  return `${prefix}-${Date.now()}-${sequence}`;
}

function receiveBody(overrides = {}) {
  return {
    transaction_id: nextId('RCV'),
    product_id: 'CAP-100',
    batch_id: 'BATCH-001',
    bin: 'A-12',
    quantity: 10,
    operator_id: 'OP-23',
    client_ts: '2026-11-10T09:00:00+05:30',
    ...overrides,
  };
}

function pickBody(overrides = {}) {
  return {
    transaction_id: nextId('PCK'),
    product_id: 'CAP-100',
    batch_id: 'BATCH-001',
    bin: 'A-12',
    quantity: 1,
    order_id: 'SO-10045',
    operator_id: 'OP-11',
    client_ts: '2026-11-10T09:10:00+05:30',
    ...overrides,
  };
}

function moveBody(overrides = {}) {
  return {
    transaction_id: nextId('MOV'),
    product_id: 'CAP-100',
    batch_id: 'BATCH-001',
    from_bin: 'A-12',
    to_bin: 'B-05',
    quantity: 1,
    operator_id: 'OP-23',
    client_ts: '2026-11-10T09:05:00+05:30',
    ...overrides,
  };
}

async function post(path, body) {
  const response = await fetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function get(path) {
  const response = await fetch(baseUrl + path);
  return { status: response.status, body: await response.json() };
}

async function resetDatabase() {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
    await client.query('TRUNCATE TABLE ledger_entries, idempotency, bin_stock, bins CASCADE');
    await client.query('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
    await client.query(
      `INSERT INTO bins (bin_id, plant_id, warehouse_id, zone_id)
       VALUES
         ('A-12', 'PLANT-01', 'WH-01', 'ZONE-A'),
         ('B-05', 'PLANT-01', 'WH-01', 'ZONE-B')`
    );
    await client.query(`INSERT INTO bin_stock (bin_id) VALUES ('A-12'), ('B-05')`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function countRows(table) {
  const result = await db.query(`SELECT count(*)::int AS count FROM ${table}`);
  return result.rows[0].count;
}

async function addBins(binIds) {
  await db.query(
    `INSERT INTO bins (bin_id, plant_id, warehouse_id, zone_id)
     SELECT bin_id, 'PLANT-01', 'WH-01', 'ZONE-T'
     FROM unnest($1::text[]) AS new_bins(bin_id)`,
    [binIds]
  );
  await db.query(
    `INSERT INTO bin_stock (bin_id)
     SELECT bin_id FROM unnest($1::text[]) AS new_bins(bin_id)`,
    [binIds]
  );
}

function waitForRead(reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE data.')), timeoutMs);
    timer.unref();
    reader.read().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function openSse(url) {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  async function nextEvent(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        if (block.startsWith(':')) {
          continue;
        }

        const event = {};
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) event.id = line.slice(4);
          if (line.startsWith('event: ')) event.event = line.slice(7);
          if (line.startsWith('data: ')) event.data = line.slice(6);
        }
        if (event.data) {
          return event;
        }
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('Timed out waiting for SSE event.');
      }

      const chunk = await waitForRead(reader, remaining);
      if (chunk.done) {
        throw new Error('SSE stream ended unexpectedly.');
      }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }

  return {
    nextEvent,
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

before(async () => {
  await db.testConnection();
  await stream.start();
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  stream.stop();
  await new Promise((resolve) => server.close(resolve));
  await db.close();
});

beforeEach(async () => {
  await resetDatabase();
});

test('health endpoint reports database connectivity', async () => {
  const response = await get('/health');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'ok');
  assert.equal(response.body.database, 'connected');
});

test('receive, pick, snapshot, and ledger happy path', async () => {
  const received = await post('/inventory/receive', receiveBody({ quantity: 100 }));
  assert.equal(received.status, 200);
  assert.equal(received.body.status, 'APPLIED');
  assert.equal(received.body.from_bin, null);
  assert.equal(received.body.to_bin, 'A-12');
  assert.equal(received.body.balances_after['A-12'].quantity, 100);
  assert.equal(received.body.balances_after['A-12'].version, 1);

  let snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.quantity, 100);
  assert.equal(snapshot.body.product_id, 'CAP-100');
  assert.equal(snapshot.body.batch_id, 'BATCH-001');

  const picked = await post(
    '/inventory/pick',
    pickBody({ quantity: 70, order_id: 'SO-10045' })
  );
  assert.equal(picked.status, 200);
  assert.equal(picked.body.status, 'APPLIED');
  assert.equal(picked.body.from_bin, 'A-12');
  assert.equal(picked.body.to_bin, null);
  assert.equal(picked.body.balances_after['A-12'].quantity, 30);
  assert.equal(picked.body.balances_after['A-12'].version, 2);

  snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 30);

  const history = await get('/transactions/A-12');
  assert.equal(history.status, 200);
  assert.equal(history.body.transactions.length, 2);
  assert.deepEqual(
    history.body.transactions.map((entry) => entry.seq),
    [received.body.seq, picked.body.seq]
  );
  assert.equal(history.body.transactions[1].order_id, 'SO-10045');
});

test('sequential duplicate replays the stored response and changes stock once', async () => {
  const body = receiveBody({ quantity: 12 });
  const first = await post('/inventory/receive', body);
  assert.equal(first.status, 200);

  const laterPick = await post('/inventory/pick', pickBody({ quantity: 2 }));
  assert.equal(laterPick.status, 200);

  const duplicate = await post('/inventory/receive', {
    ...body,
    client_ts: '2026-11-10T09:00:04+05:30',
    operation: 'RECEIVE',
  });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, first.body);

  const snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 10);
  assert.equal(await countRows('ledger_entries'), 2);
});

test('same transaction id with different business fields is rejected', async () => {
  const body = receiveBody({ quantity: 10 });
  assert.equal((await post('/inventory/receive', body)).status, 200);

  const conflict = await post('/inventory/receive', { ...body, quantity: 11 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'idempotency_key_reused');

  const snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 10);
  assert.equal(await countRows('ledger_entries'), 1);
});

test('concurrent duplicates apply once and all receive the same acknowledgment', async () => {
  const body = receiveBody({ quantity: 5 });
  const results = await Promise.all(
    Array.from({ length: 10 }, () => post('/inventory/receive', body))
  );

  for (const result of results) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, results[0].body);
  }

  const snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 5);
  assert.equal(await countRows('ledger_entries'), 1);
  assert.equal(await countRows('idempotency'), 1);
});

test('concurrent duplicate picks deduct stock once and return one acknowledgment', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 10 }))).status,
    200
  );

  const body = pickBody({ quantity: 3, order_id: 'SO-10050' });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => post('/inventory/pick', body))
  );

  for (const result of results) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, results[0].body);
  }

  const snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 7);
  const history = await get('/transactions/A-12');
  assert.equal(history.body.transactions.length, 2);
  assert.equal(await countRows('idempotency'), 2);
});

test('concurrent picks 8 and 5 from 10 allow exactly one success', async () => {
  const setup = await post('/inventory/receive', receiveBody({ quantity: 10 }));
  assert.equal(setup.status, 200);

  const pickEight = pickBody({ quantity: 8, order_id: 'SO-10046' });
  const pickFive = pickBody({ quantity: 5, order_id: 'SO-10047' });
  const [one, two] = await Promise.all([
    post('/inventory/pick', pickEight),
    post('/inventory/pick', pickFive),
  ]);

  const successes = [one, two].filter((result) => result.status === 200);
  const rejections = [one, two].filter((result) => result.status === 409);
  assert.equal(successes.length, 1);
  assert.equal(rejections.length, 1);
  assert.equal(rejections[0].body.status, 'REJECTED');
  assert.equal(rejections[0].body.error_code, 'INSUFFICIENT_STOCK');

  const snapshot = await get('/inventory/A-12');
  const winningQuantity = successes[0].body.quantity;
  const expectedRemaining = winningQuantity === 8 ? 2 : 5;
  assert.equal(snapshot.body.quantity, expectedRemaining);
  assert.ok(snapshot.body.quantity >= 0);

  const history = await get('/transactions/A-12');
  assert.equal(history.body.transactions.length, 3);
  assert.equal(
    history.body.transactions.filter((entry) => entry.status === 'APPLIED').length,
    2
  );
  assert.equal(
    history.body.transactions.filter((entry) => entry.status === 'REJECTED').length,
    1
  );
});

test('many simultaneous picks never oversell the bin', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 10 }))).status,
    200
  );

  const requests = Array.from({ length: 25 }, () =>
    post('/inventory/pick', pickBody({ quantity: 1 }))
  );
  const results = await Promise.all(requests);

  const successes = results.filter((result) => result.status === 200);
  const rejections = results.filter((result) => result.status === 409);
  assert.equal(successes.length, 10);
  assert.equal(rejections.length, 15);
  for (const rejection of rejections) {
    assert.equal(rejection.body.error_code, 'INSUFFICIENT_STOCK');
  }

  const snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 0);
  assert.equal(snapshot.body.product_id, null);
  assert.equal(snapshot.body.batch_id, null);

  const history = await get('/transactions/A-12');
  assert.equal(history.body.transactions.length, 26);
  assert.equal(
    history.body.transactions.filter((entry) => entry.status === 'APPLIED').length,
    11
  );
  assert.equal(
    history.body.transactions.filter((entry) => entry.status === 'REJECTED').length,
    15
  );
});

test('offline stale pick is rejected permanently and does not block a new attempt', async () => {
  assert.equal((await post('/inventory/receive', receiveBody({ quantity: 2 }))).status, 200);

  const stale = pickBody({ quantity: 20 });
  const rejected = await post('/inventory/pick', stale);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error_code, 'INSUFFICIENT_STOCK');
  assert.equal((await get('/inventory/A-12')).body.quantity, 2);

  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 100 }))).status,
    200
  );
  assert.equal((await get('/inventory/A-12')).body.quantity, 102);

  const retried = await post('/inventory/pick', stale);
  assert.equal(retried.status, 409);
  assert.deepEqual(retried.body, rejected.body);
  assert.equal((await get('/inventory/A-12')).body.quantity, 102);

  const fresh = await post('/inventory/pick', pickBody({ quantity: 20 }));
  assert.equal(fresh.status, 200);
  assert.equal((await get('/inventory/A-12')).body.quantity, 82);
});

test('batch isolation blocks mixing and an emptied bin accepts a new batch', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 10 }))).status,
    200
  );

  const differentBatch = await post(
    '/inventory/receive',
    receiveBody({ batch_id: 'BATCH-002', quantity: 5 })
  );
  assert.equal(differentBatch.status, 409);
  assert.equal(differentBatch.body.error_code, 'BATCH_MISMATCH');

  const wrongPick = await post(
    '/inventory/pick',
    pickBody({ batch_id: 'BATCH-002', quantity: 1 })
  );
  assert.equal(wrongPick.status, 409);
  assert.equal(wrongPick.body.error_code, 'BATCH_MISMATCH');

  let snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 10);
  assert.equal(snapshot.body.batch_id, 'BATCH-001');

  assert.equal((await post('/inventory/pick', pickBody({ quantity: 10 }))).status, 200);
  snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 0);
  assert.equal(snapshot.body.product_id, null);
  assert.equal(snapshot.body.batch_id, null);

  const newBatch = await post(
    '/inventory/receive',
    receiveBody({ batch_id: 'BATCH-002', quantity: 7 })
  );
  assert.equal(newBatch.status, 200);
  snapshot = await get('/inventory/A-12');
  assert.equal(snapshot.body.quantity, 7);
  assert.equal(snapshot.body.batch_id, 'BATCH-002');
});

test('concurrent receives of different batches into an empty bin allow only one identity', async () => {
  const first = receiveBody({ batch_id: 'BATCH-001', quantity: 5 });
  const second = receiveBody({ batch_id: 'BATCH-002', quantity: 7 });
  const results = await Promise.all([
    post('/inventory/receive', first),
    post('/inventory/receive', second),
  ]);

  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const successIndex = results.findIndex((result) => result.status === 200);
  const rejection = results.find((result) => result.status === 409);
  assert.equal(rejection.body.error_code, 'BATCH_MISMATCH');

  const snapshot = await get('/inventory/A-12');
  const expectedBatch = successIndex === 0 ? 'BATCH-001' : 'BATCH-002';
  const expectedQuantity = successIndex === 0 ? 5 : 7;
  assert.equal(snapshot.body.batch_id, expectedBatch);
  assert.equal(snapshot.body.quantity, expectedQuantity);
});

test('move updates both bins atomically and appears in both audit histories', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 25 }))).status,
    200
  );

  const moved = await post('/inventory/move', moveBody({ quantity: 10 }));
  assert.equal(moved.status, 200);
  assert.equal(moved.body.from_bin, 'A-12');
  assert.equal(moved.body.to_bin, 'B-05');
  assert.equal(moved.body.balances_after['A-12'].quantity, 15);
  assert.equal(moved.body.balances_after['B-05'].quantity, 10);
  assert.equal(moved.body.balances_after['B-05'].product_id, 'CAP-100');
  assert.equal(moved.body.balances_after['B-05'].batch_id, 'BATCH-001');

  assert.equal((await get('/inventory/A-12')).body.quantity, 15);
  assert.equal((await get('/inventory/B-05')).body.quantity, 10);

  const sourceHistory = await get('/transactions/A-12');
  const destinationHistory = await get('/transactions/B-05');
  assert.equal(sourceHistory.body.transactions.length, 2);
  assert.equal(destinationHistory.body.transactions.length, 1);
  assert.equal(destinationHistory.body.transactions[0].transaction_id, moved.body.transaction_id);
  assert.equal(destinationHistory.body.transactions[0].operation, 'MOVE');

  assert.equal(
    (await post('/inventory/move', moveBody({ quantity: 15 }))).status,
    200
  );
  const emptySource = await get('/inventory/A-12');
  assert.equal(emptySource.body.quantity, 0);
  assert.equal(emptySource.body.product_id, null);
  assert.equal(emptySource.body.batch_id, null);
  assert.equal((await get('/inventory/B-05')).body.quantity, 25);
});

test('failed moves leave both source and destination unchanged', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 5 }))).status,
    200
  );

  const insufficient = await post('/inventory/move', moveBody({ quantity: 10 }));
  assert.equal(insufficient.status, 409);
  assert.equal(insufficient.body.error_code, 'INSUFFICIENT_STOCK');
  assert.equal((await get('/inventory/A-12')).body.quantity, 5);
  assert.equal((await get('/inventory/B-05')).body.quantity, 0);

  assert.equal(
    (
      await post(
        '/inventory/receive',
        receiveBody({
          bin: 'B-05',
          product_id: 'BOLT-200',
          batch_id: 'BATCH-009',
          quantity: 3,
        })
      )
    ).status,
    200
  );

  const incompatible = await post('/inventory/move', moveBody({ quantity: 2 }));
  assert.equal(incompatible.status, 409);
  assert.equal(incompatible.body.error_code, 'DESTINATION_BATCH_MISMATCH');

  const source = await get('/inventory/A-12');
  const destination = await get('/inventory/B-05');
  assert.equal(source.body.quantity, 5);
  assert.equal(source.body.batch_id, 'BATCH-001');
  assert.equal(destination.body.quantity, 3);
  assert.equal(destination.body.product_id, 'BOLT-200');
  assert.equal(destination.body.batch_id, 'BATCH-009');
});

test('a move to an unknown destination rolls back the claim and can be retried', async () => {
  assert.equal(
    (await post('/inventory/receive', receiveBody({ quantity: 10 }))).status,
    200
  );

  const body = moveBody({ to_bin: 'C-99', quantity: 4 });
  const failed = await post('/inventory/move', body);
  assert.equal(failed.status, 404);
  assert.equal(failed.body.error, 'bin_not_found');

  assert.equal((await get('/inventory/A-12')).body.quantity, 10);
  assert.equal((await get('/inventory/B-05')).body.quantity, 0);
  assert.equal(await countRows('idempotency'), 1);
  assert.equal(await countRows('ledger_entries'), 1);
  assert.equal((await get('/transactions/A-12')).body.transactions.length, 1);

  await addBins(['C-99']);
  const retried = await post('/inventory/move', body);
  assert.equal(retried.status, 200);
  assert.equal((await get('/inventory/A-12')).body.quantity, 6);
  assert.equal((await get('/inventory/C-99')).body.quantity, 4);
  assert.equal(await countRows('idempotency'), 2);
  assert.equal(await countRows('ledger_entries'), 2);
});

test('opposite-direction moves run concurrently without deadlock or partial updates', async () => {
  assert.equal((await post('/inventory/receive', receiveBody({ quantity: 10 }))).status, 200);
  assert.equal(
    (
      await post(
        '/inventory/receive',
        receiveBody({ bin: 'B-05', quantity: 10 })
      )
    ).status,
    200
  );

  const [forward, backward] = await Promise.all([
    post('/inventory/move', moveBody({ quantity: 3 })),
    post(
      '/inventory/move',
      moveBody({ from_bin: 'B-05', to_bin: 'A-12', quantity: 2 })
    ),
  ]);

  assert.equal(forward.status, 200);
  assert.equal(backward.status, 200);

  const source = await get('/inventory/A-12');
  const destination = await get('/inventory/B-05');
  assert.equal(source.body.quantity, 9);
  assert.equal(destination.body.quantity, 11);
  assert.equal(source.body.version, 3);
  assert.equal(destination.body.version, 3);
});

test('validation errors do not consume transaction ids or create ledger entries', async () => {
  const cases = [
    ['/inventory/receive', receiveBody({ quantity: 0 })],
    ['/inventory/receive', receiveBody({ quantity: -5 })],
    ['/inventory/receive', receiveBody({ quantity: 1.5 })],
    ['/inventory/pick', pickBody({ transaction_id: '' })],
    ['/inventory/pick', pickBody({ product_id: ' CAP-100' })],
    ['/inventory/receive', receiveBody({ operation: 'PICK' })],
    ['/inventory/receive', receiveBody({ client_ts: 'not-a-date' })],
    ['/inventory/move', moveBody({ from_bin: 'A-12', to_bin: 'A-12' })],
  ];

  for (const [path, body] of cases) {
    const result = await post(path, body);
    assert.equal(result.status, 422, `${path} should reject invalid input`);
    assert.equal(result.body.error, 'validation_error');
  }

  assert.equal(await countRows('ledger_entries'), 0);
  assert.equal(await countRows('idempotency'), 0);
});

test('ledger rejects updates, deletes, and truncation at the database level', async () => {
  const received = await post('/inventory/receive', receiveBody({ quantity: 5 }));
  assert.equal(received.status, 200);

  await assert.rejects(
    db.query('UPDATE ledger_entries SET quantity = 99 WHERE seq = $1', [received.body.seq]),
    /append-only/
  );
  await assert.rejects(
    db.query('DELETE FROM ledger_entries WHERE seq = $1', [received.body.seq]),
    /append-only/
  );
  await assert.rejects(db.query('TRUNCATE TABLE ledger_entries'), /append-only/);

  assert.equal((await get('/inventory/A-12')).body.quantity, 5);
  assert.equal(await countRows('ledger_entries'), 1);
});

test('unknown bins return 404 without creating a transaction', async () => {
  const known = await post('/inventory/receive', receiveBody());
  assert.equal(known.status, 200);

  const unknown = await post('/inventory/receive', receiveBody({ bin: 'NO-SUCH-BIN' }));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, 'bin_not_found');

  assert.equal((await get('/inventory/NO-SUCH-BIN')).status, 404);
  assert.equal((await get('/transactions/NO-SUCH-BIN')).status, 404);
  assert.equal(await countRows('ledger_entries'), 1);
  assert.equal(await countRows('idempotency'), 1);
});

test('SSE publishes committed stock changes and skips rejected attempts', async () => {
  const sse = await openSse(`${baseUrl}/stream/inventory`);
  try {
    const setup = await post('/inventory/receive', receiveBody({ quantity: 5 }));
    assert.equal(setup.status, 200);

    const setupEvent = await sse.nextEvent(2000);
    assert.equal(setupEvent.id, String(setup.body.seq));

    const rejected = await post(
      '/inventory/receive',
      receiveBody({ batch_id: 'BATCH-002', quantity: 1 })
    );
    assert.equal(rejected.status, 409);

    const startedAt = Date.now();
    const applied = await post('/inventory/receive', receiveBody({ quantity: 7 }));
    assert.equal(applied.status, 200);

    const event = await sse.nextEvent(2000);
    const elapsed = Date.now() - startedAt;

    assert.equal(event.event, 'inventory.updated');
    assert.equal(event.id, String(applied.body.seq));

    const data = JSON.parse(event.data);
    assert.equal(data.transaction_id, applied.body.transaction_id);
    assert.equal(data.operation, 'RECEIVE');
    assert.equal(data.balances_after['A-12'].quantity, 12);
    assert.ok(elapsed < 1000, `SSE update took ${elapsed} ms, expected under 1000 ms`);
  } finally {
    await sse.close();
  }
});

test('SSE delivers every concurrent update exactly once in sequence order', async () => {
  const binIds = Array.from(
    { length: 20 },
    (_, index) => `T-${String(index + 1).padStart(2, '0')}`
  );
  await addBins(binIds);

  const sse = await openSse(`${baseUrl}/stream/inventory`);
  try {
    const results = await Promise.all(
      binIds.map((binId, index) =>
        post(
          '/inventory/receive',
          receiveBody({ bin: binId, quantity: index + 1, transaction_id: nextId('SSE') })
        )
      )
    );
    for (const result of results) {
      assert.equal(result.status, 200);
    }
    const allCommittedAt = Date.now();

    const events = [];
    for (let index = 0; index < binIds.length; index += 1) {
      events.push(await sse.nextEvent(3000));
    }
    const receivedAllAt = Date.now();

    const eventIds = events.map((event) => Number(event.id));
    const expectedIds = results.map((result) => result.body.seq).sort((a, b) => a - b);
    assert.deepEqual(eventIds, expectedIds);
    assert.equal(new Set(eventIds).size, binIds.length);

    for (const event of events) {
      const data = JSON.parse(event.data);
      assert.equal(event.event, 'inventory.updated');
      assert.equal(Number(event.id), data.seq);
    }

    assert.ok(
      receivedAllAt - allCommittedAt < 1000,
      `Concurrent SSE updates took ${receivedAllAt - allCommittedAt} ms after the last commit.`
    );
  } finally {
    await sse.close();
  }
});
