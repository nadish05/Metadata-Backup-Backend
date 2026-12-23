'use strict';

const { ApexMergeError } = require('../services/apexMerge/apexMerge.errors');
const mergeSessionService = require('../services/apexMerge/mergeSession.service');
const apexMergeSessionRecovery = require('../services/apexMerge/apexMergeSessionRecovery.service');

function mapMergeError(error) {
    if (error instanceof ApexMergeError) {
        const statusByCode = {
            SESSION_NOT_FOUND: 404,
            SESSION_EXPIRED: 410,
            STALE_GIT_PINS: 409,
            CORRELATION_MISMATCH: 409,
            DESTINATION_DRIFT_DETECTED: 409,
            UNRESOLVED_CONFLICT: 422,
            CONFLICT_MARKERS: 422,
            HASH_MISMATCH: 400,
            INVALID_MANIFEST: 400,
            INVALID_REQUEST: 400,
            DUPLICATE_CLASS_IDENTITY: 400,
            MALFORMED_CLASS_SELECTION: 400,
            MISSING_THREE_WAY_ARTIFACTS: 422,
            INVALID_RESOLUTION_STRATEGY: 400,
            SESSION_SEALED: 409,
            SESSION_NOT_SEALED: 409,
            ARTIFACT_NOT_FOUND: 404,
            ARTIFACT_HANDOFF_NOT_AUTHORIZED: 403,
            ORG_IDENTITY_MISMATCH: 403,
            DESTINATION_AUTH_FAILED: 401,
            PARSE_FAILED: 400,
            METHOD_STRUCTURAL_CONFLICT: 422,
            METHOD_UNRESOLVED_CONFLICT: 422,
            METHOD_COMPOSE_FAILED: 422,
            METHOD_DUPLICATE_IDENTITY: 400,
            UNKNOWN_METHOD_KEY: 400,
            UNKNOWN_DECLARATION_CONFLICT_KEY: 400,
            DECLARATION_UNRESOLVED_CONFLICT: 422,
            PUBLISH_NOT_ELIGIBLE: 422,
            PUBLISH_SOURCE_BRANCH_CHANGED: 409,
            PUBLISH_DESTINATION_BRANCH_CHANGED: 409,
            PUBLISH_PUSH_REJECTED: 409,
            PUBLISH_ALREADY_SATISFIED: 200,
            PUBLISH_ALREADY_COMPLETED: 409,
            SESSION_REVERTED: 409,
            REVERT_NOT_ELIGIBLE: 422,
            REVERT_SOURCE_FILE_DRIFT: 409,
            REVERT_HISTORY_DIVERGED: 409,
            REVERT_PUSH_REJECTED: 409,
            REVERT_PUSH_UNCONFIRMED: 409,
            REVERT_IN_PROGRESS: 409,
            RECOVERY_IDENTITY_MISMATCH: 409,
            RECOVERY_OPERATION_NOT_FOUND: 404,
            RECOVERY_VERIFICATION_NOT_ELIGIBLE: 409,
            RECOVERY_IN_PROGRESS: 409,
            RECOVERY_SESSION_ALREADY_ACTIVE: 409,
            RECOVERY_CHECKPOINT_INVALID: 400,
            RECOVERY_CHECKPOINT_MISMATCH: 409,
            RECOVERY_MATERIAL_MISMATCH: 409,
            RECOVERY_PUBLICATION_UNCERTAIN: 409,
            RECOVERY_PIN_LINEAGE_MISMATCH: 409,
            RECOVERY_FAILED: 500,
            SALESFORCE_INTENT_CONFLICT: 409,
            INVALID_SALESFORCE_INTENT_ID: 400,
            INSPECTION_NOT_AVAILABLE: 409,
            APEX_ORDERING_CONFLICT: 409
        };

        return {
            httpStatus: statusByCode[error.code] || 400,
            body: {
                success: false,
                code: error.code,
                error: error.message,
                details: error.details || null
            }
        };
    }

    return {
        httpStatus: 500,
        body: {
            success: false,
            code: 'MERGE_INTERNAL_ERROR',
            error: error.message || 'Merge operation failed.'
        }
    };
}

exports.createMergeSession = async (req, res) => {
    try {
        const result = await mergeSessionService.createMergeSession(req.body || {});
        return res.status(201).json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.previewMergeSession = async (req, res) => {
    try {
        const result = await mergeSessionService.previewMergeSession(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.resolveMergeSession = async (req, res) => {
    try {
        const result = mergeSessionService.resolveMergeSession(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.publishMergeSession = async (req, res) => {
    try {
        const result = await mergeSessionService.publishMergeSession(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.revertPublishedMerge = async (req, res) => {
    try {
        const result = await mergeSessionService.revertPublishedMerge(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.sealMergeSession = async (req, res) => {
    try {
        const result = mergeSessionService.sealMergeSession(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.getMergeSession = async (req, res) => {
    try {
        const result = mergeSessionService.getMergeSession(req.params.id);
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.readMergeSession = async (req, res) => {
    try {
        const result = await mergeSessionService.readAuthorizedMergeSession(
            req.params.sessionId || req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.authorizeArtifactHandoff = async (req, res) => {
    try {
        const result = await mergeSessionService.authorizeArtifactHandoff(
            req.params.id,
            req.body || {}
        );
        return res.json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.recoverApexMergeSession = async (req, res) => {
    try {
        const result = await apexMergeSessionRecovery.recoverApexMergeSession(
            req.body || {}
        );
        return res.status(200).json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.verifyApexPublicationEvidence = async (req, res) => {
    try {
        const result = await apexMergeSessionRecovery.verifyApexPublicationEvidence(
            req.body || {}
        );
        return res.status(200).json(result);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.mapMergeError = mapMergeError;

exports.getMergeSessionArtifact = async (req, res) => {
    try {
        const bytes = mergeSessionService.retrieveSealedMergeArtifact({
            mergeSessionId: req.params.id,
            artifactId: req.params.artifactId,
            comparisonId: req.query.comparisonId,
            deploymentPlanId: req.query.deploymentPlanId,
            mergeManifestId: req.query.mergeManifestId
        });

        res.set('Content-Type', 'application/octet-stream');
        res.set('Cache-Control', 'no-store');
        res.set('Content-Length', String(bytes.length));
        return res.status(200).send(bytes);
    } catch (error) {
        const mapped = mapMergeError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
};
