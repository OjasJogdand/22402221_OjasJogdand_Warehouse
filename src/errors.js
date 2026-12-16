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

module.exports = { describeError };
