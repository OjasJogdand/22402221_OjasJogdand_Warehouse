const express = require('express');
const service = require('../inventory-service');
const {
  validateReceive,
  validatePick,
  validateMove,
  validateBinId,
} = require('../validation');

const router = express.Router();

router.post('/inventory/receive', async (req, res) => {
  const input = validateReceive(req.body);
  const result = await service.receive(input);
  res.status(result.status).json(result.body);
});

router.post('/inventory/pick', async (req, res) => {
  const input = validatePick(req.body);
  const result = await service.pick(input);
  res.status(result.status).json(result.body);
});

router.post('/inventory/move', async (req, res) => {
  const input = validateMove(req.body);
  const result = await service.move(input);
  res.status(result.status).json(result.body);
});

router.get('/inventory/:bin', async (req, res) => {
  const binId = validateBinId(req.params.bin);
  const inventory = await service.getBinInventory(binId);
  res.status(200).json(inventory);
});

router.get('/transactions/:bin', async (req, res) => {
  const binId = validateBinId(req.params.bin);
  const transactions = await service.getBinTransactions(binId);
  res.status(200).json(transactions);
});

module.exports = router;
