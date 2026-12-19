'use strict';

const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');

function resolveLwcPublicationFreshRemoteEvidence(publication) {
    const reconciliation = publication?.reconciliation || {};
    const fresh =
        publication?.freshRemoteVerification === true &&
        publication?.verificationScope !== 'historical_stored_evidence' &&
        publication?.verificationScope !== 'post_attempt_reconciliation';

    const pathsVerified =
        publication?.currentPathsVerified === true ||
        reconciliation.currentPathsVerified === true;

    const remoteVerified =
        fresh && reconciliation.remoteMutationProven === true && pathsVerified;

    const observedRemoteHeadSha =
        publication?.observedRemoteHeadSha ||
        reconciliation.observedRemoteHeadSha ||
        null;

    return {
        fresh,
        remoteVerified,
        observedRemoteHeadSha,
        verificationScope: publication?.verificationScope || null
    };
}

function resolveLwcRevertFreshRemoteEvidence(publication, { idempotent = false } = {}) {
    const revertReconciliation = publication?.revertReconciliation || {};
    const fresh =
        !idempotent &&
        publication?.revertFreshRemoteVerification === true &&
        publication?.verificationScope !== 'historical_stored_evidence' &&
        publication?.verificationScope !== 'post_attempt_reconciliation';

    const pathsVerified =
        publication?.revertCurrentPathsVerified === true ||
        revertReconciliation.currentPathsVerified === true;

    const observedRemoteHeadSha = fresh
        ? publication?.revertObservedRemoteHeadSha ||
          revertReconciliation.observedRemoteHeadSha ||
          null
        : null;

    const remoteVerified =
        fresh &&
        Boolean(observedRemoteHeadSha) &&
        revertReconciliation.remoteMutationProven === true &&
        pathsVerified;

    return {
        fresh,
        remoteVerified,
        observedRemoteHeadSha,
        verificationScope: fresh ? publication?.verificationScope || 'fresh_remote_observation' : null
    };
}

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

    const revertSucceeded =
        publication.revertState === LWC_REVERT_STATE.REVERTED;
    const publishEvidence = resolveLwcPublicationFreshRemoteEvidence(publication);
    const revertEvidence = resolveLwcRevertFreshRemoteEvidence(publication, {
        idempotent
    });

    let observedRemoteHeadSha = null;
    let remoteVerificationSucceeded = false;
    let verificationScope = null;
    let historicalResponseOnly = true;

    if (revertTerminal) {
        if (revertSucceeded && revertEvidence.fresh) {
            observedRemoteHeadSha = revertEvidence.observedRemoteHeadSha;
            remoteVerificationSucceeded = revertEvidence.remoteVerified;
            verificationScope = revertEvidence.verificationScope;
            historicalResponseOnly = false;
        } else if (
            revertSucceeded &&
            !revertEvidence.fresh &&
            (publication.revertNoGitCommit === true ||
                publication.revertCommitSha ||
                publication.revertReconciliation?.remoteMutationProven === true)
        ) {
            observedRemoteHeadSha = null;
            remoteVerificationSucceeded = false;
            verificationScope = 'publication_revert_terminal';
            historicalResponseOnly = true;
        } else {
            observedRemoteHeadSha = null;
            remoteVerificationSucceeded = false;
            verificationScope = publication.verificationScope || null;
            historicalResponseOnly = true;
        }
    } else {
        observedRemoteHeadSha = publishEvidence.observedRemoteHeadSha;
        remoteVerificationSucceeded = publishEvidence.remoteVerified;
        verificationScope = publishEvidence.verificationScope;
        historicalResponseOnly =
            publication.freshRemoteVerification === false || idempotent === true;
    }

    return {
        mergeKind: 'LWC',
        sourceBranch: session?.sourceBranch || null,
        destinationBranch: session?.destinationBranch || null,
        publishOutcome: publication.publishState || 'NOT_PUBLISHED',
        revertOutcome: publication.revertState || LWC_REVERT_STATE.NOT_REVERTED,
        publishedCommitSha: publication.publishedCommitSha || null,
        revertCommitSha: publication.revertCommitSha || null,
        observedRemoteHeadSha,
        affectedPathCount: (publication.changedPaths || []).length,
        gitCommitCreated:
            publication.publishState === LWC_PUBLISH_STATE.PUBLISHED,
        noGitChangesRequired:
            publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES,
        remoteVerificationSucceeded,
        verificationScope,
        historicalResponseOnly,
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
    buildApexGitWorkspaceStatus,
    resolveLwcRevertFreshRemoteEvidence,
    resolveLwcPublicationFreshRemoteEvidence
};