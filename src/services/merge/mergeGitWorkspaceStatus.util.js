'use strict';

const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');

function buildLwcGitWorkspaceStatus(session, { idempotent = false } = {}) {
    const publication = session?.publication || {};

    const publishTerminal = [
        LWC_PUBLISH_STATE.PUBLISHED,
        LWC_PUBLISH_STATE.NO_CHANGES,
        LWC_PUBLISH_STATE.PUBLISH_FAILED,
        LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
    ].includes(publication.publishState);

    const revertTerminal = [
        LWC_REVERT_STATE.REVERTED,
        LWC_REVERT_STATE.REVERT_FAILED,
        LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
    ].includes(publication.revertState);

    const fresh =
        publication.freshRemoteVerification === true &&
        publication.verificationScope !== 'historical_stored_evidence';

    const pathsVerified =
        publication.currentPathsVerified === true ||
        publication.reconciliation?.currentPathsVerified === true;

    const remoteVerified =
        fresh && publication.reconciliation?.remoteMutationProven === true && pathsVerified;

    return {
        mergeKind: 'LWC',
        sourceBranch: session?.sourceBranch || null,
        destinationBranch: session?.destinationBranch || null,
        publishOutcome: publication.publishState || 'NOT_PUBLISHED',
        revertOutcome: publication.revertState || LWC_REVERT_STATE.NOT_REVERTED,
        publishedCommitSha: publication.publishedCommitSha || null,
        revertCommitSha: publication.revertCommitSha || null,
        observedRemoteHeadSha:
            publication.observedRemoteHeadSha ||
            publication.reconciliation?.observedRemoteHeadSha ||
            null,
        affectedPathCount: (publication.changedPaths || []).length,
        gitCommitCreated:
            publication.publishState === LWC_PUBLISH_STATE.PUBLISHED,
        noGitChangesRequired:
            publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES,
        remoteVerificationSucceeded: remoteVerified,
        verificationScope: publication.verificationScope || null,
        historicalResponseOnly: publication.freshRemoteVerification === false || idempotent === true,
        publishTerminal,
        revertTerminal
    };
}

function buildApexGitWorkspaceStatus(session) {
    const publish = session?.publish || {};
    const revert = session?.revert || {};
    const { resolvePublishNoGitCommitEvidence } = require('../apexMerge/apexMergePublish.service');
    const publishNoGitCommit = resolvePublishNoGitCommitEvidence(session);
    const deploymentEvidenceSuperseded =
        session?.manifest?.deploymentEvidenceSuperseded === true ||
        revert.revertState === 'REVERTED';
    const revertTerminal = revert.revertState === 'REVERTED';
    const freshRevertObservation = revert.freshRemoteVerification === true;
    const observedRemoteHeadSha = freshRevertObservation
        ? revert.observedRemoteHeadSha || revert.revertCommitSha || null
        : null;

    return {
        mergeKind: 'APEX',
        sourceBranch: session?.sourceBranch || null,
        destinationBranch: session?.destinationBranch || null,
        publishOutcome: publish.publishState || 'NOT_PUBLISHED',
        revertOutcome: revert.revertState || 'NOT_REVERTED',
        publishedCommitSha: publish.publishedCommitSha || null,
        revertCommitSha: revert.revertCommitSha ?? null,
        observedRemoteHeadSha,
        affectedClassCount: (publish.publishedClasses || []).length,
        gitCommitCreated:
            publish.publishState === 'PUBLISHED' && publishNoGitCommit !== true,
        noGitChangesRequired: publishNoGitCommit === true,
        revertNoGitCommit: revert.noGitCommit === true,
        remoteVerificationSucceeded:
            revertTerminal && freshRevertObservation
                ? Boolean(observedRemoteHeadSha)
                : revertTerminal && Boolean(revert.revertCommitSha || revert.noGitCommit === true)
                  ? true
                  : publish.publishState === 'PUBLISHED' &&
                    Boolean(publish.publishedCommitSha),
        verificationScope: revertTerminal
            ? freshRevertObservation
                ? 'fresh_remote_observation'
                : 'publication_revert_terminal'
            : null,
        historicalResponseOnly:
            revertTerminal &&
            (revert.noGitCommit !== true ||
                !freshRevertObservation ||
                revert.idempotent === true),
        deploymentEvidenceSuperseded,
        revertTerminal,
        publishedClasses: (publish.publishedClasses || []).map((entry) => ({
            metadataName: entry.metadataName,
            filePath: entry.filePath
        })),
        revertedClasses: (revert.revertedClasses || []).map((entry) => ({
            metadataName: entry.metadataName,
            filePath: entry.filePath
        }))
    };
}

module.exports = {
    buildLwcGitWorkspaceStatus,
    buildApexGitWorkspaceStatus
};