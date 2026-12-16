const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool(config.db);

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err.message);
});

async function query(text, params) {
  return pool.query(text, params);
}

async function testConnection() {
  await pool.query('SELECT 1');
}

async function close() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  testConnection,
  close,
};
