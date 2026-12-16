const express = require('express');
const stream = require('../stream');

const router = express.Router();

router.get('/stream/inventory', (req, res) => {
  stream.addClient(res);
});

module.exports = router;
