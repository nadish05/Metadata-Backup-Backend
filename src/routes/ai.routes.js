const express = require('express');
const router = express.Router();

const {
    generateComparisonSummary,
    explainDiff
} = require('../controllers/ai.controller');
const { postMergeAiSummary } = require('../controllers/aiMergeSummary.controller');

router.post(
    '/comparison-summary',
    generateComparisonSummary
);

router.post(
    '/explain-diff',
    explainDiff
);

router.post('/merge-summary', postMergeAiSummary);

module.exports = router;