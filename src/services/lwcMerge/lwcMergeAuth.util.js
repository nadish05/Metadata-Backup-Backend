'use strict';

const { OrgLockIdentityError } = require('../deploymentOrgLock/deploymentOrgLock.errors');
const {
    resolveVerifiedDestinationOrgId,
    orgIdsMatch,
    normalizeOrgId
} = require('../deploymentOrgLock/destinationOrgIdentity.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

let resolveOrgIdentity = resolveVerifiedDestinationOrgId;

function setResolveOrgIdentityForTests(fn) {
    if (typeof fn === 'function') {
        resolveOrgIdentity = fn;
    }
}

function resetResolveOrgIdentityForTests() {
    resolveOrgIdentity = resolveVerifiedDestinationOrgId;
}

function normalizeValue(value) {
    if (value === undefined || value === null) {
        return null;
    }

    const trimmed = String(value).trim();
    return trimmed || null;
}

function requireMandatoryCorrelation(input = {}) {
    const comparisonId = normalizeValue(input.comparisonId);
    const deploymentPlanId = normalizeValue(input.deploymentPlanId);

    if (!comparisonId || !deploymentPlanId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'comparisonId and deploymentPlanId are required.'
        );
    }

    return { comparisonId, deploymentPlanId };
}

function requireOAuthCredentials(body = {}) {
    const refreshToken = normalizeValue(body.refreshToken);
    const instanceUrl = normalizeValue(body.instanceUrl);
    const orgId = normalizeValue(body.orgId);

    if (!refreshToken || !instanceUrl || !orgId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED,
            'refreshToken, instanceUrl, and orgId are required in the request body.'
        );
    }

    return { refreshToken, instanceUrl, orgId };
}

function mapIdentityFailure(error) {
    if (!(error instanceof OrgLockIdentityError)) {
        return new LwcMergeSessionError(
            LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED,
            'Salesforce organization identity verification failed.'
        );
    }

    const message = String(error.message || '');

    if (message.includes('does not match authenticated org')) {
        return new LwcMergeSessionError(
            LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH,
            'Supplied orgId does not match the authenticated Salesforce organization.',
            { reason: message }
        );
    }

    return new LwcMergeSessionError(
        LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED,
        'Salesforce organization identity verification failed.',
        { reason: message }
    );
}

async function verifyAuthenticatedOwner(body = {}) {
    requireMandatoryCorrelation(body);
    const credentials = requireOAuthCredentials(body);

    try {
        const verifiedOrgId = await resolveOrgIdentity({
            refreshToken: credentials.refreshToken,
            instanceUrl: credentials.instanceUrl,
            requestedOrgId: credentials.orgId
        });

        const normalizedVerified = normalizeOrgId(verifiedOrgId);

        if (!normalizedVerified) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED,
                'Salesforce organization identity verification failed.'
            );
        }

        if (!orgIdsMatch(credentials.orgId, normalizedVerified)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH,
                'Supplied orgId does not match the authenticated Salesforce organization.',
                {
                    requestedOrgId: credentials.orgId,
                    verifiedOrgId: normalizedVerified
                }
            );
        }

        return {
            verifiedOwnerOrgId: normalizedVerified,
            comparisonId: normalizeValue(body.comparisonId),
            deploymentPlanId: normalizeValue(body.deploymentPlanId)
        };
    } catch (error) {
        if (error instanceof LwcMergeSessionError) {
            throw error;
        }

        throw mapIdentityFailure(error);
    }
}

function assertSessionOwnerBinding(session, verifiedOwnerOrgId) {
    if (!session?.ownerVerifiedOrgId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED,
            'Session owner binding is missing.'
        );
    }

    if (
        String(session.ownerVerifiedOrgId).toUpperCase() !==
        String(verifiedOwnerOrgId).toUpperCase()
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH,
            'Authenticated organization does not match the session owner.'
        );
    }
}

function assertCorrelationBinding(session, correlation) {
    if (session.comparisonId !== correlation.comparisonId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.CORRELATION_MISMATCH,
            'comparisonId does not match session.'
        );
    }

    if (session.deploymentPlanId !== correlation.deploymentPlanId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.CORRELATION_MISMATCH,
            'deploymentPlanId does not match session.'
        );
    }
}

async function assertAuthorizedLwcSessionAccess(session, body = {}) {
    const verified = await verifyAuthenticatedOwner(body);
    assertSessionOwnerBinding(session, verified.verifiedOwnerOrgId);
    assertCorrelationBinding(session, verified);
    return verified;
}

module.exports = {
    verifyAuthenticatedOwner,
    requireMandatoryCorrelation,
    requireOAuthCredentials,
    assertAuthorizedLwcSessionAccess,
    assertSessionOwnerBinding,
    assertCorrelationBinding,
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
};