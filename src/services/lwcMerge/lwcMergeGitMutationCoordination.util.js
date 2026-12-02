'use strict';

/**
 * Process-local coordination for Git source-branch mutations during LWC publish/revert.
 *
 * Scope: single Node.js process only; not distributed; does not survive restart;
 * does not control external Git writers. Immutable session pins and non-force push
 * rules remain mandatory regardless of this guard.
 */

const fs = require('fs');
const path = require('path');

const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    assertLwcRepositoryWriteAuthorized,
    resolveEffectivePushDestinationPath,
    isDisposableGitAuthorizationActive,
    buildCanonicalRepositoryCoordinationKey
} = require('./lwcMergePublishAuth.util');
const { normalizeBranchRef } = require('./lwcMergePublishGit.util');

/** Process-local map: coordinationKey -> lwcMergeSessionId */
const activeGitBranchMutations = new Map();

function realpathSafe(targetPath) {
    try {
        return fs.realpathSync.native(path.resolve(targetPath));
    } catch {
        return path.resolve(targetPath);
    }
}

/**
 * Builds a server-derived coordination key from an authorized workspace path.
 * Credentials are never included. Destination branch is intentionally excluded
 * because publication and revert mutations target the source branch ref.
 */
function buildGitMutationCoordinationKey(repoPath, sourceBranch, session = null) {
    assertLwcRepositoryWriteAuthorized({ repoPath, session });

    const branch = normalizeBranchRef(sourceBranch);

    if (!branch) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Source branch is required for Git mutation coordination.'
        );
    }

    if (isDisposableGitAuthorizationActive()) {
        const bareRemotePath = resolveEffectivePushDestinationPath(repoPath);
        const canonicalBare = realpathSafe(bareRemotePath);

        return `${canonicalBare}::${branch}`;
    }

    if (!session) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Session is required for production Git mutation coordination.'
        );
    }

    return buildCanonicalRepositoryCoordinationKey(session, sourceBranch);
}

function acquireGitMutationCoordination(coordinationKey, lwcMergeSessionId) {
    const key = String(coordinationKey || '').trim();
    const sessionId = String(lwcMergeSessionId || '').trim();

    if (!key || !sessionId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Git mutation coordination requires a coordination key and session id.'
        );
    }

    const holder = activeGitBranchMutations.get(key);

    if (holder && holder !== sessionId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ORDERING_CONFLICT,
            'Another LWC merge operation is mutating this repository source branch.',
            { coordinationKey: key, holderSessionId: holder }
        );
    }

    activeGitBranchMutations.set(key, sessionId);
}

function releaseGitMutationCoordination(coordinationKey, lwcMergeSessionId) {
    const key = String(coordinationKey || '').trim();
    const sessionId = String(lwcMergeSessionId || '').trim();

    if (!key || !sessionId) {
        return;
    }

    if (activeGitBranchMutations.get(key) === sessionId) {
        activeGitBranchMutations.delete(key);
    }
}

async function withGitMutationCoordination(session, callback) {
    let coordinationKey = null;

    const { withLwcMergeRepository } = require('./lwcMergeSessionGit.util');

    await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        coordinationKey = buildGitMutationCoordinationKey(
            repoPath,
            session.sourceBranch,
            session
        );
        acquireGitMutationCoordination(coordinationKey, session.lwcMergeSessionId);
    });

    try {
        return await callback();
    } finally {
        if (coordinationKey) {
            releaseGitMutationCoordination(
                coordinationKey,
                session.lwcMergeSessionId
            );
        }
    }
}

function resetGitMutationCoordinationForTests() {
    activeGitBranchMutations.clear();
}

function getGitMutationCoordinationHolderForTests(coordinationKey) {
    return activeGitBranchMutations.get(String(coordinationKey || '').trim()) || null;
}

module.exports = {
    buildGitMutationCoordinationKey,
    acquireGitMutationCoordination,
    releaseGitMutationCoordination,
    withGitMutationCoordination,
    resetGitMutationCoordinationForTests,
    getGitMutationCoordinationHolderForTests
};