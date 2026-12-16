const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const config = require('../src/config');
const { describeError } = require('../src/errors');

async function main() {
  const schemaPath = path.resolve(__dirname, '..', 'db', 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  const client = new Client({
    host: config.db.host,
    port: config.db.port,
    database: config.db.database,
    user: config.db.user,
    password: config.db.password,
    connectionTimeoutMillis: config.db.connectionTimeoutMillis,
  });

  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query(schemaSql);
    await client.query('COMMIT');

    const result = await client.query(`
      SELECT
        (SELECT count(*)::int FROM bins) AS bins,
        (SELECT count(*)::int FROM bin_stock) AS stock_rows,
        (SELECT count(*)::int FROM ledger_entries) AS ledger_entries
    `);
    const counts = result.rows[0];

    console.log(
      `Database schema is ready at ${config.db.host}:${config.db.port}/${config.db.database}.`
    );
    console.log(
      `Bins: ${counts.bins}; stock rows: ${counts.stock_rows}; ledger entries: ${counts.ledger_entries}.`
    );
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The connection may already be closed; the original error is more useful.
    }
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Database setup failed:', describeError(err));
  process.exit(1);
});
