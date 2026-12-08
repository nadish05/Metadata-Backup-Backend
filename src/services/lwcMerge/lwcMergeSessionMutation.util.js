'use strict';

const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

const mutationGuards = new Map();

function acquireSessionMutationGuard(lwcMergeSessionId) {
    const id = String(lwcMergeSessionId || '').trim();

    if (!id) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'lwcMergeSessionId is required.'
        );
    }

    if (mutationGuards.get(id)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.MUTATION_IN_PROGRESS,
            'Another mutation is in progress for this LWC merge session.'
        );
    }

    mutationGuards.set(id, true);
}

function releaseSessionMutationGuard(lwcMergeSessionId) {
    mutationGuards.delete(String(lwcMergeSessionId || '').trim());
}

function isSessionMutationGuardActive(lwcMergeSessionId) {
    return mutationGuards.get(String(lwcMergeSessionId || '').trim()) === true;
}

async function withSessionMutationGuard(lwcMergeSessionId, callback) {
    acquireSessionMutationGuard(lwcMergeSessionId);

    try {
        return await callback();
    } finally {
        releaseSessionMutationGuard(lwcMergeSessionId);
    }
}

function cloneBundleState(bundle) {
    return {
        ...bundle,
        proposedByteStore: new Map(bundle.proposedByteStore || []),
        scopeApprovals: [...(bundle.scopeApprovals || [])],
        deletionApprovals: [...(bundle.deletionApprovals || [])],
        declarationResolutionLogByPath: {
            ...(bundle.declarationResolutionLogByPath || {})
        },
        preview: bundle.preview
            ? {
                  ...bundle.preview,
                  files: bundle.preview.files.map((file) => ({ ...file }))
              }
            : null,
        inventory: bundle.inventory
    };
}

function cloneBundlesForMutation(bundles = []) {
    return bundles.map((bundle) => cloneBundleState(bundle));
}

function clearAllBundleApprovals(bundle) {
    bundle.scopeApprovals = [];
    bundle.deletionApprovals = [];
}

function clearApprovalsForBundles(bundles = []) {
    for (const bundle of bundles) {
        clearAllBundleApprovals(bundle);
    }
}

function resetMutationGuardsForTests() {
    mutationGuards.clear();
}

module.exports = {
    withSessionMutationGuard,
    acquireSessionMutationGuard,
    releaseSessionMutationGuard,
    isSessionMutationGuardActive,
    cloneBundlesForMutation,
    cloneBundleState,
    clearAllBundleApprovals,
    clearApprovalsForBundles,
    resetMutationGuardsForTests
};