'use strict';

const {
    LwcMergeSessionError,
    LWC_MERGE_ERROR
} = require('../services/lwcMerge/lwcMergeSession.errors');
const lwcMergeSessionService = require('../services/lwcMerge/lwcMergeSession.service');

function mapLwcMergeError(error) {
    if (error instanceof LwcMergeSessionError) {
        const statusByCode = {
            LWC_SESSION_NOT_FOUND: 404,
            LWC_SESSION_EXPIRED: 410,
            LWC_STALE_GIT_PINS: 409,
            LWC_STALE_REVISION: 409,
            LWC_CORRELATION_MISMATCH: 409,
            LWC_UNRESOLVED_CONFLICT: 422,
            LWC_SCOPE_APPROVAL_REQUIRED: 422,
            LWC_DELETION_APPROVAL_REQUIRED: 422,
            LWC_BUNDLE_REMOVAL_REVIEW_REQUIRED: 422,
            LWC_INVALID_MANIFEST: 400,
            LWC_INVALID_REQUEST: 400,
            LWC_INVALID_BUNDLE: 400,
            LWC_INVALID_RESOLUTION: 400,
            LWC_DUPLICATE_BUNDLE: 400,
            LWC_UNKNOWN_BUNDLE: 404,
            LWC_UNKNOWN_FILE: 404,
            LWC_SESSION_SEALED: 409,
            LWC_ARTIFACT_NOT_FOUND: 404,
            LWC_SESSION_LIMIT_EXCEEDED: 429,
            LWC_ORDERING_CONFLICT: 422,
            LWC_STRUCTURAL_BLOCKER: 422,
            LWC_NO_COMMON_ANCESTOR: 422,
            LWC_DESTINATION_AUTH_FAILED: 401,
            LWC_ORG_IDENTITY_MISMATCH: 403,
            LWC_MUTATION_IN_PROGRESS: 409,
            LWC_PUBLISH_NOT_AUTHORIZED: 403,
            LWC_PUBLISH_NOT_ELIGIBLE: 409,
            LWC_PUBLISH_STALE_GIT_PINS: 409,
            LWC_PUBLISH_ALREADY_PUBLISHED: 409,
            LWC_PUBLISH_IN_PROGRESS: 409,
            LWC_PUBLISH_OUTCOME_UNKNOWN: 502,
            LWC_REVERT_NOT_ELIGIBLE: 409,
            LWC_REVERT_DRIFT_DETECTED: 409,
            LWC_REVERT_HISTORY_DIVERGED: 409,
            LWC_REVERT_IN_PROGRESS: 409,
            LWC_REVERT_OUTCOME_UNKNOWN: 502,
            LWC_PUBLISH_BUNDLE_INTEGRITY_FAILED: 422,
            LWC_PUBLISH_UNSUPPORTED_GIT_MODE: 422,
            LWC_PUBLISH_DESTINATION_DRIFT_AFTER_SUCCESS: 409,
            LWC_REVERT_MODE_DRIFT_DETECTED: 409,
            LWC_RECOVERY_IDENTITY_MISMATCH: 409,
            LWC_RECOVERY_OPERATION_NOT_FOUND: 404,
            LWC_RECOVERY_VERIFICATION_NOT_ELIGIBLE: 409,
            LWC_RECOVERY_SNAPSHOT_REJECTED: 409,
            LWC_SALESFORCE_INTENT_CONFLICT: 409,
            LWC_INVALID_SALESFORCE_INTENT_ID: 400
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
            code: 'LWC_MERGE_INTERNAL_ERROR',
            error: error.message || 'LWC merge operation failed.'
        }
    };
}

function buildLwcRequestContext(req) {
    const source = { ...(req.body || {}) };

    if (!source.comparisonId && req.query?.comparisonId) {
        source.comparisonId = req.query.comparisonId;
    }

    if (!source.deploymentPlanId && req.query?.deploymentPlanId) {
        source.deploymentPlanId = req.query.deploymentPlanId;
    }

    if (
        req.query?.refreshToken ||
        req.query?.instanceUrl ||
        req.query?.orgId
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'OAuth credentials must be supplied in the request body, not query parameters.'
        );
    }

    return source;
}

exports.createLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.createLwcMergeSession(
            buildLwcRequestContext(req)
        );
        res.status(201).json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.getLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.getLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.previewLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.previewLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.resolveLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.resolveLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.approveLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.approveLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.sealLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.sealLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.getLwcMergeManifest = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.getLwcMergeManifest(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.getLwcMergeArtifact = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.getLwcMergeArtifact(
            req.params.sessionId,
            req.params.artifactId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.publishLwcMergeSession = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.publishLwcMergeSession(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.revertLwcMergePublication = async (req, res) => {
    try {
        const result = await lwcMergeSessionService.revertLwcMergePublication(
            req.params.sessionId,
            buildLwcRequestContext(req)
        );
        res.json(result);
    } catch (error) {
        const mapped = mapLwcMergeError(error);
        res.status(mapped.httpStatus).json(mapped.body);
    }
};

exports.readLwcMergeSession = async (req, res) => {
    return exports.getLwcMergeSession(req, res);
};

exports.readLwcMergeManifest = async (req, res) => {
    return exports.getLwcMergeManifest(req, res);
};

exports.readLwcMergeArtifact = async (req, res) => {
    return exports.getLwcMergeArtifact(req, res);
};

exports.mapLwcMergeError = mapLwcMergeError;