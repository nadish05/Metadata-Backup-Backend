'use strict';

const crypto = require('crypto');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');

function defensiveCopyPublication(publication) {
    if (!publication) {
        return null;
    }

    return JSON.parse(JSON.stringify(publication));
}

function generateOperationId(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
}

function buildAttemptEvidence(session, options = {}) {
    const operationId = String(options.operationId || '').trim();

    if (!operationId) {
        throw new Error(
            'buildAttemptEvidence requires a session-owned operationId.'
        );
    }

    const pathInventory = options.pathInventory
        ? JSON.parse(JSON.stringify(options.pathInventory))
        : null;
    const prePublishInventory = options.prePublishInventory
        ? JSON.parse(JSON.stringify(options.prePublishInventory))
        : null;

    return {
        operationId,
        lwcMergeSessionId: session.lwcMergeSessionId,
        manifestDigest: session.manifest?.integrityDigest || null,
        repoUrl: session.repoUrl,
        sourceBranch: session.sourceBranch,
        destinationBranch: session.destinationBranch,
        sourceHeadSha: session.gitPins?.sourceHeadSha || null,
        destinationHeadSha: session.gitPins?.destinationHeadSha || null,
        candidateCommitSha: options.candidateCommitSha || null,
        candidateParentSha: options.candidateParentSha || null,
        expectedRemoteHeadSha: options.expectedRemoteHeadSha || null,
        pathInventory,
        prePublishInventory,
        startedAt: options.startedAt || new Date().toISOString()
    };
}

function emptyPathInventoryEntry(relativePath, proposedAction, deleted) {
    return {
        relativePath,
        proposedAction,
        deleted: Boolean(deleted),
        prePublishExists: null,
        prePublishGitBlobId: null,
        prePublishSha256: null,
        prePublishByteLength: null,
        prePublishGitMode: null,
        postPublishExists: null,
        postPublishGitBlobId: null,
        postPublishSha256: null,
        postPublishByteLength: null,
        postPublishGitMode: null
    };
}

function finalizePathInventory(pre, entry, postMeta = {}) {
    const postPublishExists = entry.deleted ? false : true;

    return {
        ...pre,
        postPublishExists,
        postPublishGitBlobId: postPublishExists
            ? postMeta.gitBlobId || null
            : null,
        postPublishSha256: postPublishExists
            ? entry.finalArtifactSha256
            : null,
        postPublishByteLength: postPublishExists
            ? entry.finalArtifactByteLength
            : 0,
        postPublishGitMode: postPublishExists
            ? entry.finalGitMode || postMeta.mode || '100644'
            : null
    };
}

function publicationHasVerifiedCurrentPaths(publication) {
    if (!publication) {
        return false;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES) {
        return (
            !publication.reconciliation ||
            publication.reconciliation.currentPathsVerified !== false
        );
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISHED) {
        return publication.reconciliation?.currentPathsVerified === true;
    }

    return false;
}

function revertHasVerifiedCurrentPaths(publication) {
    if (!publication || publication.revertState !== LWC_REVERT_STATE.REVERTED) {
        return false;
    }

    if (publication.revertNoGitCommit === true) {
        return (
            !publication.revertReconciliation ||
            publication.revertReconciliation.currentPathsVerified !== false
        );
    }

    return publication.revertReconciliation?.currentPathsVerified === true;
}

function publicationBlocksBlindRetry(publication) {
    if (!publication) {
        return false;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHED &&
        publication.reconciliation?.currentPathsVerified === false
    ) {
        return true;
    }

    if (
        publication.revertState === LWC_REVERT_STATE.REVERTED &&
        publication.revertReconciliation?.currentPathsVerified === false
    ) {
        return true;
    }

    return (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN ||
        publication.revertState === LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN ||
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHING ||
        publication.revertState === LWC_REVERT_STATE.REVERTING
    );
}

/**
 * Engine execution gate: unknown outcomes always block; in-progress states block
 * unless the caller presents the server-issued operation id for the active attempt.
 */
function publicationBlocksPublishExecution(publication, admittedOperationId) {
    if (!publication) {
        return false;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN ||
        publication.revertState === LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
    ) {
        return true;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERTING) {
        return (
            !admittedOperationId ||
            admittedOperationId !== publication.revertOperationId
        );
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISHING) {
        return (
            !admittedOperationId ||
            admittedOperationId !== publication.publishOperationId
        );
    }

    return false;
}

function publicationBlocksRevertExecution(publication, admittedOperationId) {
    if (!publication) {
        return false;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN ||
        publication.revertState === LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
    ) {
        return true;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISHING) {
        return (
            !admittedOperationId ||
            admittedOperationId !== publication.publishOperationId
        );
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERTING) {
        return (
            !admittedOperationId ||
            admittedOperationId !== publication.revertOperationId
        );
    }

    if (publication.publishInProgress === true) {
        return true;
    }

    return false;
}

module.exports = {
    defensiveCopyPublication,
    generateOperationId,
    buildAttemptEvidence,
    emptyPathInventoryEntry,
    finalizePathInventory,
    publicationBlocksBlindRetry,
    publicationBlocksPublishExecution,
    publicationBlocksRevertExecution,
    publicationHasVerifiedCurrentPaths,
    revertHasVerifiedCurrentPaths
};