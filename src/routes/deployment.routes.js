const express =
    require('express');

const router =
    express.Router();

const deploymentController =
    require(
        '../controllers/deployment.controller'
    );

const deploymentRollbackController = require('../controllers/deploymentRollback.controller');
const deploymentSnapshotArtifactController = require('../controllers/deploymentSnapshotArtifact.controller');

const deploymentAiResolutionController = require('../controllers/deploymentAiResolution.controller');
const deploymentSupportBundleController = require('../controllers/deploymentSupportBundle.controller');
const deploymentCombinedSourceVerificationController = require('../controllers/deploymentCombinedSourceVerification.controller');

router.post(
    '/analyze',
    deploymentController.analyzeDependencies
);

router.post(
    '/combined-source-verification',
    deploymentCombinedSourceVerificationController.verifyCombinedDeploymentSource
);

// Async validation transport (start → background → poll).
// Registered before /validate for clarity; paths do not collide.
router.post(
    '/validate/start',
    deploymentController.startDeploymentValidation
);

router.get(
    '/validate/status/:validationId',
    deploymentController.getDeploymentValidationStatus
);

// Existing synchronous validation — unchanged for backward compatibility.
router.post(
    '/validate',
    deploymentController.validateDeployment
);

router.post(
    '/deploy/bound',
    deploymentController.deployBoundValidation
);

router.post(
    '/rollback',
    deploymentRollbackController.rollbackDeployment
);

// Async rollback transport (start → background → poll).
router.post(
    '/rollback/start',
    deploymentRollbackController.startRollback
);

router.get(
    '/rollback/status/:operationId',
    deploymentRollbackController.getRollbackStatus
);

router.get(
    '/snapshot-artifact',
    deploymentSnapshotArtifactController.getSnapshotArtifact
);

router.post(
    '/ai-resolution',
    deploymentAiResolutionController.resolveDeploymentWithAi
);

router.post(
    '/support-bundle',
    deploymentSupportBundleController.createSupportBundle
);

module.exports =
    router;