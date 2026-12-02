'use strict';

const crypto = require('crypto');
const { shellQuote } = require('../apexMerge/apexMergeGit.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { assertBranchPinsMatchSession } = require('./lwcMergeSessionGit.util');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const {
    assertLwcRepositoryWriteAuthorized,
    resolveExecuteSourceBranchPush
} = require('./lwcMergePublishAuth.util');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    assertPublishEligibility,
    assertPublishExecutionEligibility,
    validatePublicationPlan
} = require('./lwcMergePublishIntegrity.service');
const {
    buildPrePublishInventory,
    stagePublicationPlan,
    verifyStagedIndexMatchesPlan,
    verifyCommitTreeMatchesPlan,
    verifyNoChangeBundleTree,
    buildPostInventory
} = require('./lwcMergePublishStaging.service');
const {
    verifyPublicationCommitTreeIntegrity,
    verifyNoChangePublicationTreeIntegrity
} = require('./lwcMergePublishTreeIntegrity.service');
const {
    reconcilePublishPushOutcome,
    buildReconciliationRecord
} = require('./lwcMergePublishReconcile.service');
const { buildAttemptEvidence } = require('./lwcMergePublishEvidence.util');
const {
    runGit,
    fetchOriginForPublication,
    normalizeBranchRef,
    assertPathWithinBundleDirectory,
    configureLocalGitIdentity,
    revParseHead,
    readTreeEntryAtRef,
    checkoutSourceAtPin
} = require('./lwcMergePublishGit.util');

function generatePublicationId() {
    return `lwc_pub_${crypto.randomUUID()}`;
}

function buildManifestBodyForDigest(manifest) {
    const copy = { ...manifest };

    delete copy.sealedAt;
    delete copy.integrityDigest;

    return copy;
}

function assertSealedSessionEligible(session, body = {}) {
    assertPublishEligibility(session, body);

    if (session.publication?.publishState === LWC_PUBLISH_STATE.PUBLISHING) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS,
            'A publication is already in progress for this session.'
        );
    }

    if (
        session.publication?.publishState === LWC_PUBLISH_STATE.PUBLISHED ||
        session.publication?.publishState === LWC_PUBLISH_STATE.NO_CHANGES
    ) {
        const publicationId = String(body.publicationId || '').trim();

        if (
            publicationId &&
            session.publication.publicationId &&
            publicationId !== session.publication.publicationId
        ) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_ALREADY_PUBLISHED,
                'Publication identity does not match the existing publication record.'
            );
        }
    }
}

function collectPublicationPlan(session) {
    const entries = [];

    for (const bundle of session.manifest.bundles || []) {
        for (const file of bundle.files || []) {
            const relativePath = assertPathWithinBundleDirectory(
                file.relativePath,
                bundle.bundleDirectory
            );

            entries.push({
                bundleIdentity: bundle.bundleIdentity,
                bundleDirectory: bundle.bundleDirectory,
                relativePath,
                proposedAction: file.proposedAction,
                deleted: Boolean(file.deleted),
                finalGitMode: file.finalGitMode || '100644',
                finalArtifactSha256: file.finalArtifactSha256,
                finalArtifactByteLength: file.finalArtifactByteLength,
                artifactId: file.artifactId
            });
        }
    }

    return entries;
}

async function readRemoteBranchPins(repoPath, session, git) {
    const sourceBranch = normalizeBranchRef(session.sourceBranch);
    const destinationBranch = normalizeBranchRef(session.destinationBranch);

    return {
        sourceHeadSha: await revParseHead(repoPath, `origin/${sourceBranch}`, git),
        destinationHeadSha: await revParseHead(
            repoPath,
            `origin/${destinationBranch}`,
            git
        )
    };
}

function assertPinsMatchSession(remotePins, session) {
    if (
        remotePins.sourceHeadSha !== session.gitPins.sourceHeadSha ||
        remotePins.destinationHeadSha !== session.gitPins.destinationHeadSha
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS,
            'Git branch HEAD SHAs changed since session creation.',
            { sessionPins: session.gitPins, currentPins: remotePins }
        );
    }
}

async function tryIdempotentPublish(session, existing, repoPath, git) {
    if (
        ![LWC_PUBLISH_STATE.PUBLISHED, LWC_PUBLISH_STATE.NO_CHANGES].includes(
            existing?.publishState
        )
    ) {
        return null;
    }

    const sourceBranch = normalizeBranchRef(session.sourceBranch);
    const remoteHead = await revParseHead(
        repoPath,
        `origin/${sourceBranch}`,
        git
    );

    if (
        existing.publishedCommitSha &&
        (remoteHead === existing.publishedCommitSha ||
            existing.reconciliation?.observedRemoteHeadSha === remoteHead)
    ) {
        return {
            ...existing,
            idempotent: true,
            freshRemoteVerification: false,
            verificationScope: 'historical_stored_evidence'
        };
    }

    return null;
}

async function publishLwcMergeInRepo(session, { repoPath, deps = {}, admittedOperationId = null } = {}) {
    assertLwcRepositoryWriteAuthorized({ repoPath, session });

    const git = deps.runGit || runGit;

    assertPublishExecutionEligibility(session, { admittedOperationId });

    if (!String(admittedOperationId || '').trim()) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'Publication engine execution requires a server-owned operation id.'
        );
    }

    const plan = collectPublicationPlan(session);

    validatePublicationPlan(session, plan);

    await fetchOriginForPublication(repoPath, git);

    const remotePinsStart = await readRemoteBranchPins(repoPath, session, git);

    assertPinsMatchSession(remotePinsStart, session);

    const sourceBranch = normalizeBranchRef(session.sourceBranch);
    const sourcePin = session.gitPins.sourceHeadSha;
    const destPin = session.gitPins.destinationHeadSha;
    const existing = session.publication;

    const idempotent = await tryIdempotentPublish(
        session,
        existing,
        repoPath,
        git
    );

    if (idempotent) {
        return idempotent;
    }

    await checkoutSourceAtPin(repoPath, sourceBranch, sourcePin, git);

    const prePublishInventory = await buildPrePublishInventory(
        repoPath,
        sourcePin,
        plan,
        git
    );

    const changedPaths = await stagePublicationPlan(
        repoPath,
        session,
        plan,
        prePublishInventory,
        git
    );

    const pathInventory =
        changedPaths.length === 0
            ? buildPostInventory(plan, prePublishInventory)
            : null;

    if (!changedPaths.length) {
        await verifyNoChangeBundleTree(repoPath, sourcePin, plan, git);
        await verifyNoChangePublicationTreeIntegrity({
            repoPath,
            sourcePin,
            session,
            plan,
            prePublishInventory,
            git
        });

        const remotePinsNoChanges = await readRemoteBranchPins(
            repoPath,
            session,
            git
        );

        assertPinsMatchSession(remotePinsNoChanges, session);

        const noChangeReconciliation = buildReconciliationRecord({
            candidateCommitSha: sourcePin,
            observedRemoteHeadSha: remotePinsNoChanges.sourceHeadSha,
            candidateRelationship: 'equal',
            remoteMutationProven: true,
            currentPathsVerified: true,
            driftedPaths: [],
            verificationFailureReason: null,
            destinationPinDrift: null
        });

        return {
            publicationId: existing?.publicationId || generatePublicationId(),
            publishState: LWC_PUBLISH_STATE.NO_CHANGES,
            publishedCommitSha: sourcePin,
            observedRemoteHeadSha: remotePinsNoChanges.sourceHeadSha,
            publishedAt: new Date().toISOString(),
            changedPaths: [],
            prePublishSourceHeadSha: sourcePin,
            prePublishDestinationHeadSha: destPin,
            manifestDigest: session.manifest.integrityDigest,
            pathInventory,
            attemptEvidence: buildAttemptEvidence(session, {
                operationId: admittedOperationId,
                expectedRemoteHeadSha: remotePinsNoChanges.sourceHeadSha,
                candidateCommitSha: sourcePin,
                candidateParentSha: sourcePin,
                pathInventory
            }),
            reconciliation: noChangeReconciliation,
            currentPathsVerified: true,
            freshRemoteVerification: true,
            verificationScope: 'fresh_remote_observation',
            remotePathDrift: []
        };
    }

    await configureLocalGitIdentity(repoPath, git);
    await verifyStagedIndexMatchesPlan(repoPath, plan, changedPaths, git);

    const remotePinsPreCommit = await readRemoteBranchPins(repoPath, session, git);

    assertPinsMatchSession(remotePinsPreCommit, session);

    const message = `LWC merge publish ${session.lwcMergeSessionId}`;

    await git(repoPath, `commit -m ${JSON.stringify(message)}`);

    const localHead = await revParseHead(repoPath, 'HEAD', git);

    await verifyCommitTreeMatchesPlan(repoPath, localHead, plan, git);
    await verifyPublicationCommitTreeIntegrity({
        repoPath,
        sourceParentSha: sourcePin,
        candidateCommitSha: localHead,
        session,
        plan,
        prePublishInventory,
        git
    });

    const remotePinsPrePush = await readRemoteBranchPins(repoPath, session, git);

    assertPinsMatchSession(remotePinsPrePush, session);

    const metaByPath = new Map();

    for (const entry of plan) {
        if (!entry.deleted) {
            const atCommit = await readTreeEntryAtRef(
                repoPath,
                localHead,
                entry.relativePath,
                git
            );

            metaByPath.set(entry.relativePath, {
                gitBlobId: atCommit.gitBlobId,
                mode: atCommit.mode
            });
        }
    }

    const fullPathInventory = buildPostInventory(
        plan,
        prePublishInventory,
        metaByPath
    );

    const attemptEvidence = buildAttemptEvidence(session, {
        operationId: admittedOperationId,
        expectedRemoteHeadSha: remotePinsPrePush.sourceHeadSha,
        candidateCommitSha: localHead,
        candidateParentSha: sourcePin,
        pathInventory: fullPathInventory,
        prePublishInventory
    });

    let pushError = null;
    const executePush =
        deps.executePush || resolveExecuteSourceBranchPush(session);

    try {
        await executePush(repoPath, sourceBranch);
    } catch (error) {
        pushError = error;
    }

    const reconciliation = await reconcilePublishPushOutcome({
        repoPath,
        sourceBranch,
        candidateCommitSha: localHead,
        pathInventory: fullPathInventory,
        git,
        pushError
    });

    if (!reconciliation.remoteMutationProven) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN,
            'Publication push outcome could not be confirmed.',
            {
                candidateCommitSha: localHead,
                reconciliation,
                attemptEvidence,
                pathInventory: fullPathInventory,
                pushCause: pushError?.details?.cause || pushError?.message || null
            }
        );
    }

    if (!reconciliation.currentPathsVerified) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_CURRENT_PATHS_UNVERIFIED,
            'Publication commit is on the remote branch but affected paths are not verified at current HEAD.',
            {
                candidateCommitSha: localHead,
                reconciliation,
                attemptEvidence,
                pathInventory: fullPathInventory,
                publishedCommitSha: localHead
            }
        );
    }

    let destinationPinDrift = null;

    try {
        const destinationDrift = await readRemoteBranchPins(repoPath, session, git);

        if (destinationDrift.destinationHeadSha !== destPin) {
            destinationPinDrift = {
                expected: destPin,
                actual: destinationDrift.destinationHeadSha,
                status: 'drifted'
            };
        } else {
            destinationPinDrift = {
                expected: destPin,
                actual: destinationDrift.destinationHeadSha,
                status: 'unchanged'
            };
        }
    } catch (error) {
        destinationPinDrift = {
            expected: destPin,
            actual: null,
            status: 'unknown'
        };
    }

    reconciliation.destinationPinDrift = destinationPinDrift;

    if (destinationPinDrift?.status === 'drifted') {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_DESTINATION_DRIFT_AFTER_SUCCESS,
            'Destination branch advanced after publication; source mutation is proven but destination pins are stale.',
            {
                candidateCommitSha: localHead,
                reconciliation,
                attemptEvidence,
                pathInventory: fullPathInventory,
                destinationPinDrift,
                publishedCommitSha: localHead
            }
        );
    }

    return {
        publicationId: existing?.publicationId || generatePublicationId(),
        publishState: LWC_PUBLISH_STATE.PUBLISHED,
        publishedCommitSha: localHead,
        observedRemoteHeadSha:
            reconciliation.observedRemoteHeadSha || localHead,
        publishedAt: new Date().toISOString(),
        changedPaths,
        prePublishSourceHeadSha: sourcePin,
        prePublishDestinationHeadSha: destPin,
        manifestDigest: session.manifest.integrityDigest,
        pathInventory: fullPathInventory,
        attemptEvidence,
        reconciliation,
        currentPathsVerified: true,
        remoteMutationProven: true,
        remotePathDrift: [],
        destinationPinDrift
    };
}

async function publishLwcMergeSession(session, body = {}, repoContext) {
    assertLwcRepositoryWriteAuthorized({
        repoPath: repoContext?.repoPath,
        session
    });
    assertSealedSessionEligible(session, body);

    if (!repoContext?.repoPath) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Repository workspace is required for publication.'
        );
    }

    return publishLwcMergeInRepo(session, {
        repoPath: repoContext.repoPath,
        deps: repoContext.deps,
        admittedOperationId: repoContext.admittedOperationId || null
    });
}

module.exports = {
    publishLwcMergeInRepo,
    publishLwcMergeSession,
    collectPublicationPlan,
    generatePublicationId,
    assertSealedSessionEligible,
    buildManifestBodyForDigest
};