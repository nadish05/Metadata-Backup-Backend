'use strict';

const express = require('express');

const router = express.Router();

const mergeController = require('../controllers/merge.controller');
const lwcMergeController = require('../controllers/lwcMerge.controller');

router.post('/apex/sessions/recover', mergeController.recoverApexMergeSession);
router.post(
    '/apex/publication-evidence/verify',
    mergeController.verifyApexPublicationEvidence
);
router.post('/apex/sessions', mergeController.createMergeSession);
router.get('/apex/sessions/:id', mergeController.getMergeSession);
router.post('/apex/sessions/:sessionId/read', mergeController.readMergeSession);
router.post('/apex/sessions/:id/preview', mergeController.previewMergeSession);
router.post('/apex/sessions/:id/resolve', mergeController.resolveMergeSession);
router.post('/apex/sessions/:id/seal', mergeController.sealMergeSession);
router.post('/apex/sessions/:id/publish', mergeController.publishMergeSession);
router.post(
    '/apex/sessions/:id/revert-publish',
    mergeController.revertPublishedMerge
);
router.post(
    '/apex/sessions/:id/artifact-handoff/authorize',
    mergeController.authorizeArtifactHandoff
);
router.get(
    '/apex/sessions/:id/artifacts/:artifactId',
    mergeController.getMergeSessionArtifact
);

router.post('/lwc/sessions', lwcMergeController.createLwcMergeSession);
router.get('/lwc/sessions/:sessionId', lwcMergeController.getLwcMergeSession);
router.post(
    '/lwc/sessions/:sessionId/preview',
    lwcMergeController.previewLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/resolve',
    lwcMergeController.resolveLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/approve',
    lwcMergeController.approveLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/seal',
    lwcMergeController.sealLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/publish',
    lwcMergeController.publishLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/revert-publish',
    lwcMergeController.revertLwcMergePublication
);
router.post(
    '/lwc/sessions/:sessionId/read',
    lwcMergeController.readLwcMergeSession
);
router.post(
    '/lwc/sessions/:sessionId/manifest/read',
    lwcMergeController.readLwcMergeManifest
);
router.post(
    '/lwc/sessions/:sessionId/artifacts/:artifactId/read',
    lwcMergeController.readLwcMergeArtifact
);
router.get(
    '/lwc/sessions/:sessionId/manifest',
    lwcMergeController.getLwcMergeManifest
);
router.get(
    '/lwc/sessions/:sessionId/artifacts/:artifactId',
    lwcMergeController.getLwcMergeArtifact
);

module.exports = router;
