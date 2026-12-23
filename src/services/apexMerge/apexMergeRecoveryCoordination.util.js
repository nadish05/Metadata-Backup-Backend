'use strict';

/**
 * Process-local recovery scope coordination (single Node process).
 * Not distributed; does not survive restart; not a cross-instance guarantee.
 */

const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');

const activeRecoveryScopes = new Map();
const completedRecoveries = new Map();

function normalizeScopePart(value) {
    return String(value || '').trim();
}

function buildApexRecoveryScopeKey({
    comparisonId,
    deploymentPlanId,
    recoveryGeneration
}) {
    const comparison = normalizeScopePart(comparisonId);
    const plan = normalizeScopePart(deploymentPlanId);
    const generation = normalizeScopePart(recoveryGeneration);

    if (!comparison || !plan || !generation) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'comparisonId, deploymentPlanId, and recoveryGeneration are required for recovery scope.'
        );
    }

    return `APEX|${comparison}|${plan}|${generation}`;
}

function acquireRecoveryScope(scopeKey) {
    const key = normalizeScopePart(scopeKey);

    if (!key) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'Recovery scope key is required.'
        );
    }

    if (activeRecoveryScopes.get(key)) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_IN_PROGRESS,
            'Another recovery is in progress for this authorized scope.',
            { scopeKey: key }
        );
    }

    activeRecoveryScopes.set(key, true);
}

function releaseRecoveryScope(scopeKey) {
    activeRecoveryScopes.delete(normalizeScopePart(scopeKey));
}

function getCompletedRecovery(scopeKey) {
    return completedRecoveries.get(normalizeScopePart(scopeKey)) || null;
}

function recordCompletedRecovery(scopeKey, payload) {
    completedRecoveries.set(normalizeScopePart(scopeKey), {
        ...payload,
        recordedAt: new Date().toISOString()
    });
}

function clearCompletedRecovery(scopeKey) {
    completedRecoveries.delete(normalizeScopePart(scopeKey));
}

function clearRecoveryCoordinationForTests() {
    activeRecoveryScopes.clear();
    completedRecoveries.clear();
}

module.exports = {
    buildApexRecoveryScopeKey,
    acquireRecoveryScope,
    releaseRecoveryScope,
    getCompletedRecovery,
    recordCompletedRecovery,
    clearCompletedRecovery,
    clearRecoveryCoordinationForTests
};