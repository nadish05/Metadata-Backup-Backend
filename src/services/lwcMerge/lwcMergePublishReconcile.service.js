'use strict';

const { LWC_PUBLISH_STATE } = require('./lwcMergePublish.state');
const {
    revParseHead,
    isAncestor,
    readTreeEntryAtRef,
    fetchOriginForPublication
} = require('./lwcMergePublishGit.util');

const CANDIDATE_RELATIONSHIP = Object.freeze({
    EQUAL: 'equal',
    ANCESTOR: 'ancestor',
    NOT_REACHABLE: 'not_reachable',
    UNKNOWN: 'unknown'
});

function buildReconciliationRecord(fields = {}) {
    return {
        candidateCommitSha: fields.candidateCommitSha ?? null,
        observedRemoteHeadSha: fields.observedRemoteHeadSha ?? null,
        candidateRelationship: fields.candidateRelationship ?? CANDIDATE_RELATIONSHIP.UNKNOWN,
        remoteMutationProven: fields.remoteMutationProven === true,
        currentPathsVerified: fields.currentPathsVerified === true,
        driftedPaths: Array.isArray(fields.driftedPaths) ? [...fields.driftedPaths] : [],
        verificationFailureReason: fields.verificationFailureReason ?? null,
        verifiedAt: fields.verifiedAt ?? new Date().toISOString(),
        destinationPinDrift: fields.destinationPinDrift ?? null,
        fetchFailed: fields.fetchFailed === true,
        pushError: fields.pushError ?? null
    };
}

async function verifyRemotePathsMatchPostPublish(
    repoPath,
    observedCommitSha,
    pathInventory,
    git
) {
    const driftedPaths = [];

    for (const entry of pathInventory || []) {
        if (!entry?.relativePath) {
            driftedPaths.push({
                relativePath: null,
                reason: 'MALFORMED_INVENTORY_ENTRY'
            });
            continue;
        }

        if (entry.postPublishExists === true) {
            if (
                !entry.postPublishSha256 ||
                entry.postPublishByteLength == null
            ) {
                driftedPaths.push({
                    relativePath: entry.relativePath,
                    reason: 'MISSING_EXPECTED_PRESENT_EVIDENCE'
                });
                continue;
            }
        } else if (entry.postPublishExists !== false) {
            driftedPaths.push({
                relativePath: entry.relativePath,
                reason: 'INDETERMINATE_EXISTENCE'
            });
            continue;
        }

        const atRemote = await readTreeEntryAtRef(
            repoPath,
            observedCommitSha,
            entry.relativePath,
            git
        );

        if (entry.postPublishExists) {
            if (
                !atRemote.exists ||
                atRemote.sha256 !== entry.postPublishSha256 ||
                atRemote.byteLength !== entry.postPublishByteLength ||
                String(atRemote.mode || '') !==
                    String(entry.postPublishGitMode || '100644')
            ) {
                driftedPaths.push({
                    relativePath: entry.relativePath,
                    expectedSha256: entry.postPublishSha256,
                    actualSha256: atRemote.exists ? atRemote.sha256 : null,
                    expectedMode: entry.postPublishGitMode || '100644',
                    actualMode: atRemote.exists ? atRemote.mode : null,
                    expectedGitBlobId: entry.postPublishGitBlobId || null,
                    actualGitBlobId: atRemote.exists ? atRemote.gitBlobId : null
                });
            } else if (
                entry.postPublishGitBlobId &&
                atRemote.gitBlobId &&
                entry.postPublishGitBlobId !== atRemote.gitBlobId
            ) {
                driftedPaths.push({
                    relativePath: entry.relativePath,
                    reason: 'GIT_OBJECT_ID_MISMATCH',
                    expectedGitBlobId: entry.postPublishGitBlobId,
                    actualGitBlobId: atRemote.gitBlobId
                });
            }
        } else if (atRemote.exists) {
            driftedPaths.push({
                relativePath: entry.relativePath,
                expectedDeleted: true
            });
        }
    }

    return driftedPaths;
}

async function reconcilePublishPushOutcome({
    repoPath,
    sourceBranch,
    candidateCommitSha,
    pathInventory = [],
    git,
    pushError = null,
    fetchOrigin = fetchOriginForPublication
}) {
    const verifiedAt = new Date().toISOString();
    let fetchFailed = false;

    try {
        await fetchOrigin(repoPath, git);
    } catch (error) {
        fetchFailed = true;

        return buildReconciliationRecord({
            candidateCommitSha,
            observedRemoteHeadSha: null,
            candidateRelationship: CANDIDATE_RELATIONSHIP.UNKNOWN,
            remoteMutationProven: false,
            currentPathsVerified: false,
            driftedPaths: [],
            verificationFailureReason: 'FETCH_FAILED',
            verifiedAt,
            fetchFailed: true,
            pushError: pushError?.message || pushError || null
        });
    }

    const remoteHead = await revParseHead(
        repoPath,
        `origin/${sourceBranch}`,
        git
    ).catch(() => null);

    if (!remoteHead) {
        return buildReconciliationRecord({
            candidateCommitSha,
            observedRemoteHeadSha: null,
            candidateRelationship: CANDIDATE_RELATIONSHIP.UNKNOWN,
            remoteMutationProven: false,
            currentPathsVerified: false,
            driftedPaths: [],
            verificationFailureReason: 'REMOTE_HEAD_UNAVAILABLE',
            verifiedAt,
            pushError: pushError?.message || pushError || null
        });
    }

    if (remoteHead === candidateCommitSha) {
        const driftedPaths = await verifyRemotePathsMatchPostPublish(
            repoPath,
            remoteHead,
            pathInventory,
            git
        );

        return buildReconciliationRecord({
            candidateCommitSha,
            observedRemoteHeadSha: remoteHead,
            candidateRelationship: CANDIDATE_RELATIONSHIP.EQUAL,
            remoteMutationProven: true,
            currentPathsVerified: driftedPaths.length === 0,
            driftedPaths,
            verificationFailureReason:
                driftedPaths.length > 0 ? 'AFFECTED_PATH_DRIFT' : null,
            verifiedAt,
            pushError: pushError?.message || pushError || null
        });
    }

    const ancestor = await isAncestor(
        repoPath,
        candidateCommitSha,
        remoteHead,
        git
    );

    if (ancestor) {
        const driftedPaths = await verifyRemotePathsMatchPostPublish(
            repoPath,
            remoteHead,
            pathInventory,
            git
        );

        return buildReconciliationRecord({
            candidateCommitSha,
            observedRemoteHeadSha: remoteHead,
            candidateRelationship: CANDIDATE_RELATIONSHIP.ANCESTOR,
            remoteMutationProven: true,
            currentPathsVerified: driftedPaths.length === 0,
            driftedPaths,
            verificationFailureReason:
                driftedPaths.length > 0 ? 'AFFECTED_PATH_DRIFT' : null,
            verifiedAt,
            pushError: pushError?.message || pushError || null
        });
    }

    return buildReconciliationRecord({
        candidateCommitSha,
        observedRemoteHeadSha: remoteHead,
        candidateRelationship: CANDIDATE_RELATIONSHIP.NOT_REACHABLE,
        remoteMutationProven: false,
        currentPathsVerified: false,
        driftedPaths: [],
        verificationFailureReason: 'CANDIDATE_NOT_REACHABLE',
        verifiedAt,
        pushError: pushError?.message || pushError || null
    });
}

function reconciliationImpliesPublished(reconciliation) {
    return (
        reconciliation?.remoteMutationProven === true &&
        reconciliation?.currentPathsVerified === true
    );
}

function reconciliationOutcomeState(reconciliation) {
    if (reconciliation?.fetchFailed || reconciliation?.verificationFailureReason === 'REMOTE_HEAD_UNAVAILABLE') {
        return LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN;
    }

    if (reconciliation?.remoteMutationProven && !reconciliation?.currentPathsVerified) {
        return LWC_PUBLISH_STATE.PUBLISHED;
    }

    if (reconciliation?.remoteMutationProven && reconciliation?.currentPathsVerified) {
        return LWC_PUBLISH_STATE.PUBLISHED;
    }

    return LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN;
}

module.exports = {
    reconcilePublishPushOutcome,
    verifyRemotePathsMatchPostPublish,
    buildReconciliationRecord,
    reconciliationImpliesPublished,
    reconciliationOutcomeState,
    CANDIDATE_RELATIONSHIP
};