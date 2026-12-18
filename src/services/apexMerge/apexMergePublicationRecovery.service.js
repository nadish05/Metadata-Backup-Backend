'use strict';

const crypto = require('crypto');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { PUBLISH_STATE } = require('./apexMergePublish.service');
const {
    withFetchedRepository,
    revParseOriginHead,
    showBlobAtRef
} = require('./apexMergeGit.service');

const RECOVERY_SCHEMA_VERSION = 1;
const MAX_APEX_OPERATIONS = 100;

const APEX_RECOVERY_OUTCOME = Object.freeze({
    NOT_ATTEMPTED: 'NOT_ATTEMPTED',
    IN_PROGRESS: 'IN_PROGRESS',
    CONFIRMED_PUBLICATION: 'CONFIRMED_PUBLICATION',
    CONFIRMED_REVERT: 'CONFIRMED_REVERT',
    FAILED_PROVEN_NO_MUTATION: 'FAILED_PROVEN_NO_MUTATION',
    UNCERTAIN: 'UNCERTAIN',
    PARTIAL_PUBLICATION: 'PARTIAL_PUBLICATION'
});

function generateApexOperationId(prefix) {
    return `${prefix}_${crypto.randomUUID()}`;
}

function sha256Utf8(content) {
    return crypto
        .createHash('sha256')
        .update(String(content ?? ''), 'utf8')
        .digest('hex');
}

function appendApexOperation(session, operation) {
    const operations = [...(session.publishOperations || [])];

    if (operations.length >= MAX_APEX_OPERATIONS) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'Apex merge session operation history limit reached.'
        );
    }

    operations.push(operation);
    return operations;
}

function findApexOperation(session, verification = {}) {
    const requestedIntent = String(verification.salesforceIntentId || '').trim();
    const target = String(verification.target || 'PUBLISH').toUpperCase();
    let requestedOpId = String(verification.backendOperationId || '').trim();

    if (!requestedOpId && requestedIntent) {
        requestedOpId = String(session.salesforceIntentIndex?.[requestedIntent] || '').trim();
    }

    const candidates = (session.publishOperations || []).filter((entry) => {
        if (entry.operationType !== target) {
            return false;
        }

        if (requestedOpId && entry.backendOperationId === requestedOpId) {
            return true;
        }

        if (requestedIntent && entry.salesforceIntentId === requestedIntent) {
            return true;
        }

        return !requestedOpId && !requestedIntent;
    });

    if (!candidates.length) {
        return null;
    }

    if (candidates.length === 1) {
        return candidates[0];
    }

    if (requestedOpId || requestedIntent) {
        return null;
    }

    return candidates.reduce((latest, entry) => {
        if (!latest) {
            return entry;
        }

        const latestAttempt = Number(latest.operationAttempt || 0);
        const entryAttempt = Number(entry.operationAttempt || 0);

        return entryAttempt >= latestAttempt ? entry : latest;
    }, null);
}

function assertExactApexRecoveryIdentity(session, operation, verification) {
    const requestedOpId = String(verification.backendOperationId || '').trim();
    const requestedIntent = String(verification.salesforceIntentId || '').trim();

    if (!requestedOpId && !requestedIntent) {
        return;
    }

    if (requestedOpId && operation.backendOperationId !== requestedOpId) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'backendOperationId does not match the stored operation.'
        );
    }

    if (requestedIntent && operation.salesforceIntentId !== requestedIntent) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'salesforceIntentId does not match the stored operation.'
        );
    }

    if (requestedOpId && requestedIntent) {
        const mapped = (session.salesforceIntentIndex || {})[requestedIntent];

        if (mapped && mapped !== requestedOpId) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
                'salesforceIntentId and backendOperationId refer to different operations.'
            );
        }
    }

    if (
        verification.operationAttempt != null &&
        Number(verification.operationAttempt) !== Number(operation.operationAttempt)
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'operationAttempt does not match the stored operation.'
        );
    }
}

function classifyApexOperation(operation) {
    if (!operation) {
        return APEX_RECOVERY_OUTCOME.NOT_ATTEMPTED;
    }

    if (operation.state === 'IN_PROGRESS') {
        return APEX_RECOVERY_OUTCOME.IN_PROGRESS;
    }

    if (operation.state === 'UNCERTAIN') {
        return APEX_RECOVERY_OUTCOME.UNCERTAIN;
    }

    if (operation.state === 'FAILED' && !operation.publishedCommitSha) {
        return APEX_RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION;
    }

    if (operation.operationType === 'REVERT' && operation.state === 'CONFIRMED') {
        return APEX_RECOVERY_OUTCOME.CONFIRMED_REVERT;
    }

    if (operation.operationType === 'PUBLISH' && operation.state === 'CONFIRMED') {
        return APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION;
    }

    return APEX_RECOVERY_OUTCOME.UNCERTAIN;
}

function buildApexPublicationRecovery(session, extras = {}) {
    const operations = session.publishOperations || [];
    const latestPublish = [...operations]
        .reverse()
        .find((entry) => entry.operationType === 'PUBLISH');
    const latestRevert = [...operations]
        .reverse()
        .find((entry) => entry.operationType === 'REVERT');

    const primary =
        latestRevert && latestRevert.state !== 'FAILED'
            ? latestRevert
            : latestPublish;

    const outcomeClassification = primary
        ? classifyApexOperation(primary)
        : session.publish?.publishState === PUBLISH_STATE.PUBLISHED
          ? APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
          : APEX_RECOVERY_OUTCOME.NOT_ATTEMPTED;

    const sealed = Boolean(session.manifest);
    const partialPublication =
        session.publish?.publishedClasses?.length > 0 && !sealed;

    return {
        schemaVersion: RECOVERY_SCHEMA_VERSION,
        mergeKind: 'APEX',
        mergeSessionId: session.mergeSessionId,
        sessionStatus: session.status,
        sessionStorageScope: 'PROCESS_LOCAL',
        sealed,
        correlation: {
            comparisonId: session.comparisonId,
            deploymentPlanId: session.deploymentPlanId,
            verifiedOwnerOrgId: extras.verifiedOwnerOrgId || null
        },
        manifest: session.manifest
            ? {
                  mergeManifestId: session.manifest.mergeManifestId,
                  sealedAt: session.sealedAt || null
              }
            : null,
        gitPins: session.gitPins || null,
        aggregatePublish: session.publish || null,
        operations: operations.map((entry) => ({
            backendOperationId: entry.backendOperationId,
            salesforceIntentId: entry.salesforceIntentId || null,
            operationType: entry.operationType,
            operationAttempt: entry.operationAttempt,
            metadataNames: [...(entry.metadataNames || [])],
            state: entry.state,
            outcomeClassification: classifyApexOperation(entry),
            publishedCommitSha: entry.publishedCommitSha || null,
            observedRemoteHeadSha: entry.observedRemoteHeadSha || null,
            clsSha256ByClass: entry.clsSha256ByClass || null
        })),
        outcome: {
            classification:
                partialPublication &&
                outcomeClassification === APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
                    ? APEX_RECOVERY_OUTCOME.PARTIAL_PUBLICATION
                    : outcomeClassification,
            latestPublishedCommitSha: session.publish?.publishedCommitSha || null,
            publishedClassNames: (session.publish?.publishedClasses || []).map(
                (entry) => entry.metadataName
            )
        },
        recovery: {
            eligibility: primary?.state === 'IN_PROGRESS' ? 'REQUIRES_READ_ONLY_VERIFICATION' : 'INSPECT_ONLY',
            mutationRetryProhibited:
                primary?.state === 'IN_PROGRESS' || primary?.state === 'UNCERTAIN',
            salesforcePlanAdmissionKnown: false,
            bindablePublicationEvidence: false
        }
    };
}

async function performApexReadOnlyVerification(session, verification) {
    const operation = findApexOperation(session, verification);

    if (!operation) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND,
            'No stored Apex operation matches the recovery request.'
        );
    }

    assertExactApexRecoveryIdentity(session, operation, verification);

    if (operation.state === 'IN_PROGRESS') {
        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: false,
                authoritativeTerminalResolution: false,
                remoteObservationPerformed: false,
                outcomeClassification: APEX_RECOVERY_OUTCOME.IN_PROGRESS,
                reason: 'ACTIVE_OPERATION_IN_PROGRESS'
            }
        };
    }

    const isRevert = operation.operationType === 'REVERT';
    const publishPinSha = operation.publishedCommitSha || null;

    if (
        !publishPinSha &&
        !(isRevert && operation.state === 'CONFIRMED' && operation.observedRemoteHeadSha)
    ) {
        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: false,
                authoritativeTerminalResolution:
                    operation.state === 'FAILED',
                remoteObservationPerformed: false,
                outcomeClassification: classifyApexOperation(operation),
                reason: 'MISSING_PUBLISHED_COMMIT_SHA'
            }
        };
    }

    let verifiedAll = true;
    let observedRemoteHeadSha = null;

    await withFetchedRepository(session.repoUrl, async ({ repoPath }) => {
        observedRemoteHeadSha = await revParseOriginHead(
            repoPath,
            session.sourceBranch
        );

        if (isRevert) {
            if (publishPinSha && observedRemoteHeadSha !== publishPinSha) {
                verifiedAll = false;
                return;
            }

            const prePublishSha =
                session.inputMergePins?.sourceHeadSha ||
                session.gitPins?.sourceHeadSha ||
                null;

            for (const metadataName of operation.metadataNames || []) {
                const unit = (session.classes || []).find(
                    (entry) => entry.metadataName === metadataName
                );
                const filePath = unit?.filePath;

                if (!filePath || !prePublishSha) {
                    verifiedAll = false;
                    continue;
                }

                const atHead = await showBlobAtRef(
                    repoPath,
                    observedRemoteHeadSha,
                    filePath
                );
                const prePublish = await showBlobAtRef(
                    repoPath,
                    prePublishSha,
                    filePath
                );

                if (
                    !atHead.exists ||
                    !prePublish.exists ||
                    sha256Utf8(atHead.content) !== sha256Utf8(prePublish.content)
                ) {
                    verifiedAll = false;
                }
            }

            return;
        }

        if (observedRemoteHeadSha !== publishPinSha) {
            verifiedAll = false;
            return;
        }

        for (const metadataName of operation.metadataNames || []) {
            const unit = (session.classes || []).find(
                (entry) => entry.metadataName === metadataName
            );
            const expectedSha = operation.clsSha256ByClass?.[metadataName];
            const filePath = unit?.filePath;

            if (!filePath || !expectedSha) {
                verifiedAll = false;
                continue;
            }

            const blob = await showBlobAtRef(repoPath, observedRemoteHeadSha, filePath);

            if (!blob.exists || sha256Utf8(blob.content) !== expectedSha) {
                verifiedAll = false;
            }
        }
    });

    const outcomeClassification = verifiedAll
        ? isRevert
            ? APEX_RECOVERY_OUTCOME.CONFIRMED_REVERT
            : APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
        : APEX_RECOVERY_OUTCOME.UNCERTAIN;

    return {
        recoveryVerificationResult: {
            performedAt: new Date().toISOString(),
            freshRemoteVerification: verifiedAll,
            verificationScope: 'read_only_remote_observation',
            authoritativeTerminalResolution: verifiedAll,
            remoteObservationPerformed: true,
            outcomeClassification,
            observedRemoteHeadSha,
            operationConfirmed: verifiedAll,
            bindablePublicationEvidence: false
        }
    };
}

module.exports = {
    RECOVERY_SCHEMA_VERSION,
    APEX_RECOVERY_OUTCOME,
    MAX_APEX_OPERATIONS,
    generateApexOperationId,
    appendApexOperation,
    findApexOperation,
    buildApexPublicationRecovery,
    performApexReadOnlyVerification
};