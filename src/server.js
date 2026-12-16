const app = require('./app');
const config = require('./config');
const db = require('./db');
const stream = require('./stream');
const { describeError } = require('./errors');

async function start() {
  try {
    await db.testConnection();
  } catch (err) {
    console.error('Unable to connect to PostgreSQL:', describeError(err));
    await db.close().catch(() => {});
    process.exit(1);
  }

  try {
    await stream.start();
  } catch (err) {
    console.error('Unable to start inventory stream relay:', describeError(err));
    await db.close().catch(() => {});
    process.exit(1);
  }

  console.log(
    `Connected to PostgreSQL at ${config.db.host}:${config.db.port}/${config.db.database}`
  );

  const server = app.listen(config.port, () => {
    console.log(`Warehouse API listening on http://localhost:${config.port}`);
  });

  server.on('error', async (err) => {
    console.error('HTTP server error:', err.message);
    stream.stop();
    await db.close().catch(() => {});
    process.exit(1);
  });

  let shuttingDown = false;

  function shutdown(signal) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`${signal} received; shutting down.`);

    stream.stop();
    server.close(async () => {
      try {
        await db.close();
      } catch (err) {
        console.error('Error while closing PostgreSQL pool:', describeError(err));
      }
      process.exit(0);
    });

    setTimeout(() => {
      console.error('Forced shutdown after timeout.');
      process.exit(1);
    }, 10000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch((err) => {
  console.error('Failed to start server:', describeError(err));
  process.exit(1);
});
