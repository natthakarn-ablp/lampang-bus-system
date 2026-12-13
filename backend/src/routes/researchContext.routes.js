'use strict';

const express = require('express');
const { authenticate } = require('../middleware/auth');
const { requireRole } = require('../middleware/roleGuard');
const { sendSuccess, sendError } = require('../utils/response');
const { parseFilters, getResearchContext } = require('../services/researchContext.service');

// Both guards live on this router, including when mounted independently.
module.exports = function createResearchContextRouter(db) {
  const router = express.Router();
  router.use(authenticate, requireRole('admin'));
  router.get('/', async (req, res, next) => {
    try {
      const filters = parseFilters(req.query);
      return sendSuccess(res, await getResearchContext(db, filters));
    } catch (err) {
      if (err.statusCode === 400) return sendError(res, err.message, [], 400);
      return next(err);
    }
  });
  return router;
};
