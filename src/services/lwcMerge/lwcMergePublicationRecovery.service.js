'use strict';

const crypto = require('crypto');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    publicationBlocksBlindRetry,
    publicationHasVerifiedCurrentPaths,
    revertHasVerifiedCurrentPaths,
    defensiveCopyPublication
} = require('./lwcMergePublishEvidence.util');
const { assertPublicationEvidenceEligible } = require('../deploymentLwcValidationBinding.service');
const { reconcilePublishPushOutcome } = require('./lwcMergePublishReconcile.service');
const { withLwcMergeRepository } = require('./lwcMergeSessionGit.util');
const {
    normalizeBranchRef,
    fetchOriginForPublication,
    runGit
} = require('./lwcMergePublishGit.util');
const { updateSession, getSession } = require('./lwcMergeSession.store');
const { isSessionMutationGuardActive } = require('./lwcMergeSessionMutation.util');
const { SESSION_STATUS } = require('./lwcMergeSession.store');

const RECOVERY_SCHEMA_VERSION = 1;
const RECOVERY_OUTCOME = Object.freeze({
    NOT_ATTEMPTED: 'NOT_ATTEMPTED',
    IN_PROGRESS: 'IN_PROGRESS',
    CONFIRMED_NO_MUTATION: 'CONFIRMED_NO_MUTATION',
    CONFIRMED_PUBLICATION: 'CONFIRMED_PUBLICATION',
    CONFIRMED_REVERT: 'CONFIRMED_REVERT',
    FAILED_PROVEN_NO_MUTATION: 'FAILED_PROVEN_NO_MUTATION',
    UNCERTAIN: 'UNCERTAIN'
});

function digestPathInventory(pathInventory = []) {
    const canonical = JSON.stringify(
        (pathInventory || []).map((entry) => ({
            relativePath: entry.relativePath,
            postPublishSha256: entry.postPublishSha256,
            postPublishExists: entry.postPublishExists,
            deleted: entry.deleted
        }))
    );

    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function classifyLwcOutcome(publication) {
    if (!publication) {
        return RECOVERY_OUTCOME.NOT_ATTEMPTED;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHING ||
        publication.revertState === LWC_REVERT_STATE.REVERTING
    ) {
        return RECOVERY_OUTCOME.IN_PROGRESS;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN ||
        publication.revertState === LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
    ) {
        return RECOVERY_OUTCOME.UNCERTAIN;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERTED) {
        return revertHasVerifiedCurrentPaths(publication)
            ? RECOVERY_OUTCOME.CONFIRMED_REVERT
            : RECOVERY_OUTCOME.UNCERTAIN;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES) {
        return publicationHasVerifiedCurrentPaths(publication)
            ? RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION
            : RECOVERY_OUTCOME.UNCERTAIN;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISHED) {
        return publicationHasVerifiedCurrentPaths(publication)
            ? RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            : RECOVERY_OUTCOME.UNCERTAIN;
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISH_FAILED ||
        publication.revertState === LWC_REVERT_STATE.REVERT_FAILED
    ) {
        const provenMutation =
            publication.reconciliation?.remoteMutationProven === true ||
            publication.revertReconciliation?.remoteMutationProven === true;

        if (provenMutation) {
            return RECOVERY_OUTCOME.UNCERTAIN;
        }

        if (
            publication.publishedCommitSha ||
            publication.revertCommitSha ||
            publication.attemptEvidence?.candidateCommitSha
        ) {
            return RECOVERY_OUTCOME.UNCERTAIN;
        }

        return RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.NOT_PUBLISHED) {
        return RECOVERY_OUTCOME.NOT_ATTEMPTED;
    }

    return RECOVERY_OUTCOME.UNCERTAIN;
}

function resolveOperationContext(publication, operationType) {
    if (!publication) {
        return null;
    }

    if (operationType === 'REVERT') {
        return {
            operationType: 'REVERT',
            backendOperationId: publication.revertOperationId || null,
            salesforceIntentId: publication.revertSalesforceIntentId || null,
            operationAttempt: publication.revertOperationAttempt || null,
            publicationId: publication.publicationId || null
        };
    }

    return {
        operationType: 'PUBLISH',
        backendOperationId: publication.publishOperationId || null,
        salesforceIntentId: publication.publishSalesforceIntentId || null,
        operationAttempt: publication.publishOperationAttempt || null,
        publicationId: publication.publicationId || null
    };
}

function buildRecoveryEligibility(session, publication, outcomeClassification) {
    const mutationRetryProhibited = publicationBlocksBlindRetry(publication);
    let bindablePublicationEvidence = false;

    try {
        if (publication) {
            assertPublicationEvidenceEligible(publication);
            bindablePublicationEvidence = true;
        }
    } catch {
        bindablePublicationEvidence = false;
    }

    let eligibility = 'INSPECT_ONLY';

    if (outcomeClassification === RECOVERY_OUTCOME.IN_PROGRESS) {
        eligibility = 'REQUIRES_READ_ONLY_VERIFICATION';
    } else if (
        outcomeClassification === RECOVERY_OUTCOME.UNCERTAIN ||
        mutationRetryProhibited
    ) {
        eligibility = 'REQUIRES_READ_ONLY_VERIFICATION';
    } else if (
        [RECOVERY_OUTCOME.CONFIRMED_PUBLICATION, RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION].includes(
            outcomeClassification
        )
    ) {
        eligibility = bindablePublicationEvidence
            ? 'RECOVERABLE_CACHED_EVIDENCE'
            : 'REQUIRES_READ_ONLY_VERIFICATION';
    } else if (outcomeClassification === RECOVERY_OUTCOME.CONFIRMED_REVERT) {
        eligibility = 'REVERT_HISTORICAL_EVIDENCE';
    } else if (outcomeClassification === RECOVERY_OUTCOME.NOT_ATTEMPTED) {
        eligibility = 'NO_RECORDED_ATTEMPT';
    }

    const explicitNoRemoteMutationProven =
        outcomeClassification === RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION;

    return {
        eligibility,
        mutationRetryProhibited,
        mutationRetryProhibitedReason: mutationRetryProhibited
            ? publication?.publishState || publication?.revertState || null
            : null,
        bindablePublicationEvidence,
        explicitNoRemoteMutationProven,
        noMutationProofRequiresExplicitClassification: true,
        salesforcePlanAdmissionKnown: false,
        delayedDispatchFencingGuaranteed: false
    };
}

function buildLwcPublicationRecovery(session, extras = {}) {
    const publication = session.publication || null;
    const outcomeClassification = classifyLwcOutcome(publication);
    const primaryOperationType =
        publication?.revertState &&
        publication.revertState !== LWC_REVERT_STATE.NOT_REVERTED
            ? 'REVERT'
            : 'PUBLISH';
    const operation = resolveOperationContext(publication, primaryOperationType);
    const recovery = buildRecoveryEligibility(
        session,
        publication,
        outcomeClassification
    );

    return {
        schemaVersion: RECOVERY_SCHEMA_VERSION,
        mergeKind: 'LWC',
        lwcMergeSessionId: session.lwcMergeSessionId,
        sessionRevision: session.revision,
        sessionExpiresAt: extras.sessionExpiresAt || null,
        sessionStorageScope: 'PROCESS_LOCAL',
        correlation: {
            comparisonId: session.comparisonId,
            deploymentPlanId: session.deploymentPlanId,
            verifiedOwnerOrgId: extras.verifiedOwnerOrgId || null
        },
        manifest:
            session.status === SESSION_STATUS.SEALED && session.manifest
                ? {
                      lwcManifestId: session.manifest.lwcManifestId,
                      integrityDigest: session.manifest.integrityDigest
                  }
                : null,
        gitPins: session.gitPins || null,
        operation,
        outcome: {
            classification: outcomeClassification,
            publishState: publication?.publishState || LWC_PUBLISH_STATE.NOT_PUBLISHED,
            revertState: publication?.revertState || LWC_REVERT_STATE.NOT_REVERTED,
            publicationId: publication?.publicationId || null,
            publishedCommitSha: publication?.publishedCommitSha || null,
            revertCommitSha: publication?.revertCommitSha || null,
            observedRemoteHeadSha:
                publication?.revertState === LWC_REVERT_STATE.REVERTED
                    ? publication?.revertObservedRemoteHeadSha ||
                      publication?.revertReconciliation?.observedRemoteHeadSha ||
                      null
                    : publication?.observedRemoteHeadSha || null,
            changedPathCount: (publication?.changedPaths || []).length
        },
        evidence: {
            source: 'SESSION_CACHE',
            verificationScope: publication?.verificationScope || null,
            freshRemoteVerification:
                publication?.revertState === LWC_REVERT_STATE.REVERTED
                    ? publication?.revertFreshRemoteVerification === true
                    : publication?.freshRemoteVerification === true,
            currentPathsVerified:
                publication?.revertState === LWC_REVERT_STATE.REVERTED
                    ? publication?.revertCurrentPathsVerified === true ||
                      publication?.revertReconciliation?.currentPathsVerified === true
                    : publication?.currentPathsVerified === true ||
                      publication?.reconciliation?.currentPathsVerified === true,
            pathInventoryDigest: publication?.pathInventory
                ? digestPathInventory(publication.pathInventory)
                : null
        },
        recovery
    };
}

function assertExactRecoveryIdentity({ session, operationContext, verification }) {
    const target = String(verification.target || 'PUBLISH').toUpperCase();

    if (!['PUBLISH', 'REVERT'].includes(target)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'recoveryVerification.target must be PUBLISH or REVERT.'
        );
    }

    if (operationContext.operationType !== target) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'recoveryVerification target does not match the resolved operation type.',
            { target, resolved: operationContext.operationType }
        );
    }

    const requestedOpId = String(verification.backendOperationId || '').trim();
    const requestedIntent = String(verification.salesforceIntentId || '').trim();
    const storedOpId = String(operationContext.backendOperationId || '').trim();
    const storedIntent = String(operationContext.salesforceIntentId || '').trim();

    if (requestedOpId && storedOpId && requestedOpId !== storedOpId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'backendOperationId does not match the stored operation.',
            { requestedOpId, storedOpId }
        );
    }

    if (requestedIntent && storedIntent && requestedIntent !== storedIntent) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'salesforceIntentId does not match the stored operation.',
            { requestedIntent, storedIntent }
        );
    }

    if (requestedOpId && requestedIntent) {
        const index = session.salesforceIntentIndex || {};
        const mapped = index[requestedIntent];

        if (mapped && mapped !== requestedOpId) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
                'salesforceIntentId and backendOperationId refer to different operations.',
                { requestedIntent, requestedOpId, mappedBackendOperationId: mapped }
            );
        }
    }

    if (!requestedOpId && !requestedIntent) {
        if (!storedOpId) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
                'No active stored operation is available for confirmation.'
            );
        }
    }

    if (
        verification.operationAttempt != null &&
        operationContext.operationAttempt != null &&
        Number(verification.operationAttempt) !== Number(operationContext.operationAttempt)
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'operationAttempt does not match the stored operation.',
            {
                requested: verification.operationAttempt,
                stored: operationContext.operationAttempt
            }
        );
    }

    if (
        verification.publicationId &&
        operationContext.publicationId &&
        verification.publicationId !== operationContext.publicationId
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'publicationId does not match the stored operation.'
        );
    }

    return operationContext;
}

function resolveLwcRecoveryOperation(session, verification = {}) {
    const publication = session.publication || null;
    const target = String(verification.target || 'PUBLISH').toUpperCase();

    if (!publication) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND,
            'No stored publication operation matches the recovery request.'
        );
    }

    let requestedOpId = String(verification.backendOperationId || '').trim();
    const requestedIntent = String(verification.salesforceIntentId || '').trim();

    if (!requestedOpId && requestedIntent) {
        const mapped = session.salesforceIntentIndex?.[requestedIntent];

        if (!mapped) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND,
                'salesforceIntentId is not associated with a backend operation on this session.',
                { salesforceIntentId: requestedIntent }
            );
        }

        requestedOpId = mapped;
    }

    const operationContext = resolveOperationContext(publication, target);

    if (!operationContext?.backendOperationId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND,
            'No stored publication operation matches the recovery request.'
        );
    }

    if (requestedOpId && operationContext.backendOperationId !== requestedOpId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND,
            'The session no longer reflects the operation identified by salesforceIntentId.',
            {
                requestedBackendOperationId: requestedOpId,
                activeBackendOperationId: operationContext.backendOperationId,
                target
            }
        );
    }

    const normalizedVerification = {
        ...verification,
        target,
        backendOperationId:
            requestedOpId || verification.backendOperationId || operationContext.backendOperationId
    };

    assertExactRecoveryIdentity({
        session,
        operationContext,
        verification: normalizedVerification
    });

    return operationContext;
}

function evaluateBindable(publication) {
    try {
        assertPublicationEvidenceEligible(publication);
        return true;
    } catch {
        return false;
    }
}

async function performLwcReadOnlyVerification(session, verification) {
    const publication = session.publication || null;
    const target = String(verification.target || 'PUBLISH').toUpperCase();

    resolveLwcRecoveryOperation(session, verification);

    const mutationActive = isSessionMutationGuardActive(session.lwcMergeSessionId);
    const inFlight =
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHING ||
        publication.revertState === LWC_REVERT_STATE.REVERTING;

    if (mutationActive || inFlight) {
        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: false,
                verificationScope: 'read_only_observation_non_authoritative',
                outcomeClassification: RECOVERY_OUTCOME.IN_PROGRESS,
                authoritativeTerminalResolution: false,
                bindablePublicationEvidence: false,
                remoteObservationPerformed: false,
                sessionSnapshotUpdated: false,
                reason: 'ACTIVE_MUTATION_IN_PROGRESS'
            }
        };
    }

    const isRevert = target === 'REVERT';
    const pathInventory = isRevert
        ? publication.revertAttemptEvidence?.pathInventory ||
          publication.pathInventory ||
          []
        : publication.pathInventory || publication.attemptEvidence?.pathInventory || [];

    const candidateCommitSha = isRevert
        ? publication.revertCommitSha ||
          publication.revertAttemptEvidence?.candidateCommitSha ||
          null
        : publication.publishedCommitSha ||
          publication.attemptEvidence?.candidateCommitSha ||
          null;

    if (!candidateCommitSha && !isRevert && publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES) {
        const pins = session.gitPins?.sourceHeadSha || null;

        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: evaluateBindable({
                    ...publication,
                    freshRemoteVerification: true,
                    verificationScope: 'read_only_remote_observation',
                    observedRemoteHeadSha: pins,
                    reconciliation: {
                        ...(publication.reconciliation || {}),
                        currentPathsVerified: true,
                        remoteMutationProven: true,
                        observedRemoteHeadSha: pins
                    }
                }),
                verificationScope: 'read_only_remote_observation',
                outcomeClassification: RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION,
                authoritativeTerminalResolution: true,
                observedRemoteHeadSha: pins,
                bindablePublicationEvidence: evaluateBindable({
                    ...publication,
                    freshRemoteVerification: true,
                    verificationScope: 'read_only_remote_observation',
                    observedRemoteHeadSha: pins
                }),
                remoteObservationPerformed: true,
                sessionSnapshotUpdated: false
            },
            verifiedPublicationPreview: null
        };
    }

    if (!candidateCommitSha || !pathInventory.length) {
        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: false,
                verificationScope: 'read_only_observation_insufficient_evidence',
                outcomeClassification: RECOVERY_OUTCOME.UNCERTAIN,
                authoritativeTerminalResolution: false,
                bindablePublicationEvidence: false,
                remoteObservationPerformed: false,
                sessionSnapshotUpdated: false,
                reason: 'MISSING_CANDIDATE_OR_INVENTORY'
            }
        };
    }

    let reconciliation = null;

    await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        const git = runGit;
        await fetchOriginForPublication(repoPath, git);
        reconciliation = await reconcilePublishPushOutcome({
            repoPath,
            sourceBranch: normalizeBranchRef(session.sourceBranch),
            candidateCommitSha,
            pathInventory,
            git
        });
    });

    const remoteObservationPerformed = reconciliation && !reconciliation.fetchFailed;
    let outcomeClassification = RECOVERY_OUTCOME.UNCERTAIN;

    if (isRevert) {
        outcomeClassification =
            reconciliation?.remoteMutationProven && reconciliation?.currentPathsVerified
                ? RECOVERY_OUTCOME.CONFIRMED_REVERT
                : RECOVERY_OUTCOME.UNCERTAIN;
    } else if (
        reconciliation?.remoteMutationProven &&
        reconciliation?.currentPathsVerified
    ) {
        outcomeClassification =
            publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES
                ? RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION
                : RECOVERY_OUTCOME.CONFIRMED_PUBLICATION;
    } else if (reconciliation?.remoteMutationProven === false) {
        outcomeClassification = RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION;
    }

    const verifiedPublicationPreview = defensiveCopyPublication({
        ...publication,
        observedRemoteHeadSha: isRevert
            ? publication.observedRemoteHeadSha
            : reconciliation?.observedRemoteHeadSha || publication.observedRemoteHeadSha,
        revertObservedRemoteHeadSha: isRevert
            ? reconciliation?.observedRemoteHeadSha ||
              publication.revertObservedRemoteHeadSha ||
              null
            : publication.revertObservedRemoteHeadSha,
        reconciliation: isRevert
            ? publication.reconciliation
            : reconciliation,
        revertReconciliation: isRevert ? reconciliation : publication.revertReconciliation,
        freshRemoteVerification: false,
        revertFreshRemoteVerification: false,
        verificationScope: 'read_only_remote_observation_pending_evaluation'
    });

    const provisional = defensiveCopyPublication({
        ...publication,
        observedRemoteHeadSha: isRevert
            ? publication.observedRemoteHeadSha
            : reconciliation?.observedRemoteHeadSha || publication.observedRemoteHeadSha,
        revertObservedRemoteHeadSha: isRevert
            ? reconciliation?.observedRemoteHeadSha || null
            : publication.revertObservedRemoteHeadSha,
        revertFreshRemoteVerification: isRevert
            ? reconciliation?.remoteMutationProven === true &&
              reconciliation?.currentPathsVerified === true
            : publication.revertFreshRemoteVerification === true,
        revertCurrentPathsVerified: isRevert
            ? reconciliation?.currentPathsVerified === true
            : publication.revertCurrentPathsVerified === true,
        reconciliation: isRevert ? publication.reconciliation : reconciliation,
        revertReconciliation: isRevert ? reconciliation : publication.revertReconciliation,
        currentPathsVerified: isRevert
            ? publication.currentPathsVerified
            : reconciliation?.currentPathsVerified === true,
        freshRemoteVerification: isRevert
            ? false
            : reconciliation?.remoteMutationProven === true &&
              reconciliation?.currentPathsVerified === true,
        verificationScope: 'read_only_remote_observation'
    });

    const bindablePublicationEvidence = evaluateBindable(provisional);
    const freshRemoteVerification = isRevert
        ? provisional.revertFreshRemoteVerification === true
        : bindablePublicationEvidence;

    return {
        recoveryVerificationResult: {
            performedAt: new Date().toISOString(),
            freshRemoteVerification,
            verificationScope: 'read_only_remote_observation',
            outcomeClassification,
            authoritativeTerminalResolution:
                freshRemoteVerification ||
                outcomeClassification === RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION,
            observedRemoteHeadSha: reconciliation?.observedRemoteHeadSha || null,
            reconciliation: {
                remoteMutationProven: reconciliation?.remoteMutationProven === true,
                currentPathsVerified: reconciliation?.currentPathsVerified === true,
                candidateRelationship: reconciliation?.candidateRelationship || null
            },
            bindablePublicationEvidence,
            remoteObservationPerformed,
            sessionSnapshotUpdated: false
        },
        verifiedPublicationPreview: bindablePublicationEvidence ? provisional : null
    };
}

function persistLwcVerificationSnapshot(
    lwcMergeSessionId,
    session,
    expectedRevision,
    verifiedPublicationPreview
) {
    if (!verifiedPublicationPreview) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Verification snapshot cannot be persisted without bindable evidence.'
        );
    }

    if (isSessionMutationGuardActive(lwcMergeSessionId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Cannot persist verification snapshot during an active mutation.'
        );
    }

    const expected = Number(expectedRevision);

    if (!Number.isFinite(expected)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.STALE_REVISION,
            'expectedRevision is required and must match the current session revision.',
            { expectedRevision: expected, currentRevision: session.revision }
        );
    }

    const currentSession = getSession(lwcMergeSessionId);

    if (!currentSession || currentSession.revision !== expected) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.STALE_REVISION,
            'expectedRevision is required and must match the current session revision.',
            {
                expectedRevision: expected,
                currentRevision: currentSession?.revision ?? null
            }
        );
    }

    if (isSessionMutationGuardActive(lwcMergeSessionId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Cannot persist verification snapshot during an active mutation.'
        );
    }

    const prior = currentSession.publication || {};

    if (!prior.publicationId && verifiedPublicationPreview.publicationId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Cannot manufacture a missing publication record during snapshot persistence.'
        );
    }

    if (
        prior.publicationId &&
        verifiedPublicationPreview.publicationId &&
        prior.publicationId !== verifiedPublicationPreview.publicationId
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Publication identity changed during snapshot persistence.'
        );
    }

    const manifestDigestBefore = currentSession.manifest?.integrityDigest || null;
    const manifestDigestAfter = currentSession.manifest?.integrityDigest || null;

    if (manifestDigestBefore !== manifestDigestAfter) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Sealed manifest identity cannot change during snapshot persistence.'
        );
    }

    const nextPublication = defensiveCopyPublication({
        ...prior,
        ...verifiedPublicationPreview,
        publishOperationId: prior.publishOperationId,
        revertOperationId: prior.revertOperationId,
        publishSalesforceIntentId: prior.publishSalesforceIntentId,
        revertSalesforceIntentId: prior.revertSalesforceIntentId,
        publishOperationAttempt: prior.publishOperationAttempt,
        revertOperationAttempt: prior.revertOperationAttempt
    });

    if (!evaluateBindable(nextPublication)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED,
            'Snapshot publication evidence is not bindable.'
        );
    }

    const updated = updateSession(lwcMergeSessionId, {
        publication: nextPublication,
        revision: expected + 1
    });

    return updated;
}

module.exports = {
    RECOVERY_SCHEMA_VERSION,
    RECOVERY_OUTCOME,
    buildLwcPublicationRecovery,
    performLwcReadOnlyVerification,
    persistLwcVerificationSnapshot,
    classifyLwcOutcome,
    assertExactRecoveryIdentity,
    resolveOperationContext,
    resolveLwcRecoveryOperation
};