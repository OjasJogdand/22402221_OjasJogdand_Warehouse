const express = require('express');
const healthRouter = require('./routes/health');
const inventoryRouter = require('./routes/inventory');
const streamRouter = require('./routes/stream');
const { ApiError } = require('./errors');

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(healthRouter);
app.use(inventoryRouter);
app.use(streamRouter);

app.use((req, res) => {
  res.status(404).json({
    error: 'not_found',
    message: 'The requested resource does not exist.',
  });
});

app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: err.code,
      message: err.message,
    });
  }

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: 'invalid_json',
      message: 'Request body must be valid JSON.',
    });
  }

  if (err.type === 'entity.too.large') {
    return res.status(413).json({
      error: 'payload_too_large',
      message: 'Request body is too large.',
    });
  }

  console.error('Unhandled request error:', err);
  return res.status(500).json({
    error: 'internal_server_error',
    message: 'An unexpected error occurred.',
  });
});

module.exports = app;
