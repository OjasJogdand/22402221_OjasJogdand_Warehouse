function describeError(err) {
  if (err && err.message) {
    return err.message;
  }
  if (err && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors
      .map((inner) => inner.message || inner.code || String(inner))
      .join('; ');
  }
  if (err && err.code) {
    return err.code;
  }
  return String(err);
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

module.exports = { describeError, ApiError };
