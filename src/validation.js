const { ApiError } = require('./errors');

const MAX_ID_LENGTH = 128;

function invalid(message) {
  return new ApiError(422, 'validation_error', message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateId(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw invalid(
      `${field} must be a non-empty string of at most ${MAX_ID_LENGTH} characters.`
    );
  }
  if (value !== value.trim()) {
    throw invalid(`${field} must not have leading or trailing whitespace.`);
  }
  return value;
}

function validateOptionalId(value, field) {
  if (value === undefined || value === null) {
    return null;
  }
  return validateId(value, field);
}

function validateQuantity(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid('quantity must be a positive whole number.');
  }
  return value;
}

function validateOptionalTimestamp(value, field) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`${field} must be a valid timestamp string.`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw invalid(`${field} must be a valid timestamp string.`);
  }
  return parsed.toISOString();
}

function validateCommon(body, expectedOperation) {
  if (!isPlainObject(body)) {
    throw invalid('Request body must be a JSON object.');
  }
  if (body.operation !== undefined && body.operation !== expectedOperation) {
    throw invalid(`operation must be "${expectedOperation}" for this endpoint.`);
  }

  return {
    operation: expectedOperation,
    transactionId: validateId(body.transaction_id, 'transaction_id'),
    productId: validateId(body.product_id, 'product_id'),
    batchId: validateId(body.batch_id, 'batch_id'),
    quantity: validateQuantity(body.quantity),
    operatorId: validateId(body.operator_id, 'operator_id'),
    orderId: validateOptionalId(body.order_id, 'order_id'),
    clientTs: validateOptionalTimestamp(body.client_ts, 'client_ts'),
  };
}

function validateReceive(body) {
  const input = validateCommon(body, 'RECEIVE');
  input.bin = validateId(body.bin, 'bin');
  return input;
}

function validatePick(body) {
  const input = validateCommon(body, 'PICK');
  input.bin = validateId(body.bin, 'bin');
  return input;
}

function validateMove(body) {
  const input = validateCommon(body, 'MOVE');
  input.fromBin = validateId(body.from_bin, 'from_bin');
  input.toBin = validateId(body.to_bin, 'to_bin');
  if (input.fromBin === input.toBin) {
    throw invalid('from_bin and to_bin must be different.');
  }
  return input;
}

function validateBinId(value, field = 'bin') {
  return validateId(value, field);
}

module.exports = {
  validateReceive,
  validatePick,
  validateMove,
  validateBinId,
};
