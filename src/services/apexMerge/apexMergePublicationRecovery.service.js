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

function trimPublicationField(value) {
    const trimmed = String(value ?? '').trim();

    return trimmed || null;
}

function collectPublicationEvidenceSources(body = {}) {
    const checkpoint = body.checkpoint || {};
    const sources = [];

    const push = (label, value) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            sources.push({ label, value });
        }
    };

    push('body.publicationEnvelope', body.publicationEnvelope);
    push('checkpoint.publicationEnvelope', checkpoint.publicationEnvelope);
    push('body.publicationEvidence', body.publicationEvidence);
    push('checkpoint.publicationEvidence', checkpoint.publicationEvidence);

    return sources;
}

function resolveBackendOperationIdFromObject(obj = {}) {
    const backendOperationId = trimPublicationField(obj.backendOperationId);
    const publishOperationId = trimPublicationField(obj.publishOperationId);

    if (
        backendOperationId &&
        publishOperationId &&
        backendOperationId !== publishOperationId
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Conflicting backendOperationId and publishOperationId in publication evidence.',
            { backendOperationId, publishOperationId }
        );
    }

    return backendOperationId || publishOperationId || null;
}

function assertConsistentPublicationField(sources, readValue, fieldName) {
    const observed = [];

    for (const source of sources) {
        const value = readValue(source.value);

        if (value == null || value === '') {
            continue;
        }

        observed.push({ label: source.label, value });
    }

    if (!observed.length) {
        return null;
    }

    const canonical = observed[0].value;
    const canonicalKey = JSON.stringify(canonical);

    for (let index = 1; index < observed.length; index += 1) {
        if (JSON.stringify(observed[index].value) !== canonicalKey) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                `Conflicting ${fieldName} across publication evidence sources.`,
                {
                    field: fieldName,
                    sources: observed.map((entry) => entry.label)
                }
            );
        }
    }

    return canonical;
}

function collectCheckpointClassMaterial(body = {}) {
    const checkpoint = body.checkpoint || {};
    const entries = Array.isArray(checkpoint.classMaterial)
        ? checkpoint.classMaterial
        : [];
    const map = new Map();

    for (const entry of entries) {
        const metadataName = trimPublicationField(entry?.metadataName);

        if (!metadataName) {
            continue;
        }

        map.set(metadataName, trimPublicationField(entry.clsSha256));
    }

    return map;
}

function readCheckpointClassNames(body = {}) {
    const checkpoint = body.checkpoint || {};
    const classes = Array.isArray(checkpoint.classes)
        ? checkpoint.classes
        : Array.isArray(body.classes)
          ? body.classes
          : [];

    return classes
        .map((entry) => trimPublicationField(entry?.metadataName))
        .filter(Boolean);
}

function normalizePublicationEvidenceForRecovery(body = {}) {
    const sources = collectPublicationEvidenceSources(body);

    if (!sources.length) {
        return null;
    }

    const backendOperationId = assertConsistentPublicationField(
        sources,
        resolveBackendOperationIdFromObject,
        'backendOperationId'
    );
    const salesforceIntentId = assertConsistentPublicationField(
        sources,
        (obj) => trimPublicationField(obj.salesforceIntentId),
        'salesforceIntentId'
    );
    const publishedCommitSha = assertConsistentPublicationField(
        sources,
        (obj) => trimPublicationField(obj.publishedCommitSha),
        'publishedCommitSha'
    );
    const operationAttempt = assertConsistentPublicationField(
        sources,
        (obj) =>
            obj.operationAttempt == null ? null : Number(obj.operationAttempt),
        'operationAttempt'
    );

    let metadataNames = assertConsistentPublicationField(
        sources,
        (obj) => {
            const names = Array.isArray(obj.metadataNames)
                ? obj.metadataNames
                : Array.isArray(obj.publishedMetadataNames)
                  ? obj.publishedMetadataNames
                  : [];

            const normalized = names
                .map((name) => trimPublicationField(name))
                .filter(Boolean);

            return normalized.length ? normalized : null;
        },
        'metadataNames'
    );

    let clsSha256ByClass = assertConsistentPublicationField(
        sources,
        (obj) =>
            obj.clsSha256ByClass && typeof obj.clsSha256ByClass === 'object'
                ? { ...obj.clsSha256ByClass }
                : null,
        'clsSha256ByClass'
    );

    const checkpoint = body.checkpoint || {};
    const explicitPublicationNames = (
        Array.isArray(checkpoint.publicationMetadataNames)
            ? checkpoint.publicationMetadataNames
            : Array.isArray(checkpoint.publishedMetadataNames)
              ? checkpoint.publishedMetadataNames
              : []
    )
        .map((name) => trimPublicationField(name))
        .filter(Boolean);

    if (!metadataNames?.length && explicitPublicationNames.length) {
        metadataNames = explicitPublicationNames;
    }

    const classMaterial = collectCheckpointClassMaterial(body);
    const selectedClassNames = readCheckpointClassNames(body);

    if (!metadataNames?.length) {
        if (selectedClassNames.length === 1 && classMaterial.has(selectedClassNames[0])) {
            metadataNames = [selectedClassNames[0]];
        } else if (selectedClassNames.length > 1) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                'Publication scope metadataNames is required when multiple classes are selected.',
                { field: 'metadataNames' }
            );
        }
    }

    if (!metadataNames?.length) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Publication evidence requires metadataNames or an unambiguous single-class publication scope.',
            { field: 'metadataNames' }
        );
    }

    if (!clsSha256ByClass) {
        clsSha256ByClass = {};
    }

    for (const metadataName of metadataNames) {
        if (clsSha256ByClass[metadataName]) {
            continue;
        }

        const derivedDigest = classMaterial.get(metadataName);

        if (!derivedDigest) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                `Publication evidence requires clsSha256ByClass or checkpoint classMaterial for ${metadataName}.`,
                { metadataName }
            );
        }

        clsSha256ByClass[metadataName] = derivedDigest;
    }

    const inputMergePins =
        assertConsistentPublicationField(
            sources,
            (obj) => obj.inputMergePins || null,
            'inputMergePins'
        ) ||
        body.inputMergePins ||
        checkpoint.inputMergePins ||
        null;

    if (!backendOperationId) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Publication evidence requires backendOperationId or publishOperationId.',
            { field: 'backendOperationId' }
        );
    }

    return {
        backendOperationId,
        salesforceIntentId: salesforceIntentId || null,
        publishedCommitSha: publishedCommitSha || null,
        metadataNames,
        clsSha256ByClass,
        operationAttempt: operationAttempt || 1,
        inputMergePins
    };
}

function buildVerifiedPublicationOperationFromEnvelope(envelope = {}) {
    const salesforceIntentId = trimPublicationField(envelope.salesforceIntentId);
    const backendOperationId = trimPublicationField(envelope.backendOperationId);
    const publishedCommitSha = trimPublicationField(envelope.publishedCommitSha);
    const metadataNames = Array.isArray(envelope.metadataNames)
        ? envelope.metadataNames.map((name) => String(name || '').trim()).filter(Boolean)
        : [];

    if (!backendOperationId) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Publication envelope requires backendOperationId.',
            { field: 'publicationEnvelope' }
        );
    }

    if (!publishedCommitSha || !metadataNames.length) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Publication envelope requires publishedCommitSha and metadataNames.',
            { field: 'publicationEnvelope' }
        );
    }

    if (
        !envelope.clsSha256ByClass ||
        typeof envelope.clsSha256ByClass !== 'object'
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Publication envelope requires clsSha256ByClass digests per published class.',
            { field: 'publicationEnvelope' }
        );
    }

    for (const metadataName of metadataNames) {
        const digest = String(envelope.clsSha256ByClass[metadataName] || '').trim();

        if (!digest) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                `Publication envelope is missing clsSha256ByClass for ${metadataName}.`,
                { metadataName }
            );
        }
    }

    return {
        backendOperationId,
        salesforceIntentId: salesforceIntentId || null,
        operationType: 'PUBLISH',
        operationAttempt: Number(envelope.operationAttempt || 1),
        metadataNames,
        state: 'CONFIRMED',
        publishedCommitSha,
        clsSha256ByClass: { ...envelope.clsSha256ByClass }
    };
}

async function verifyApexPublicationOperationAgainstRemote(session, operation) {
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
                authoritativeTerminalResolution: operation.state === 'FAILED',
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
            bindablePublicationEvidence: false,
            sessionlessObservation: true
        }
    };
}

async function performApexSessionlessPublicationVerification(body = {}) {
    const envelope = normalizePublicationEvidenceForRecovery(body);

    if (!envelope || typeof envelope !== 'object') {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'publicationEnvelope or publicationEvidence is required for session-less verification.'
        );
    }

    const operation = buildVerifiedPublicationOperationFromEnvelope(envelope);
    const verification = {
        target: 'PUBLISH',
        salesforceIntentId:
            trimPublicationField(body.salesforceIntentId) ||
            envelope.salesforceIntentId ||
            null,
        backendOperationId:
            trimPublicationField(body.backendOperationId) ||
            envelope.backendOperationId,
        operationAttempt: body.operationAttempt ?? envelope.operationAttempt
    };

    assertExactApexRecoveryIdentity(
        { salesforceIntentIndex: {} },
        operation,
        verification
    );

    const session = {
        repoUrl: body.repoUrl,
        sourceBranch: body.sourceBranch,
        destinationBranch: body.destinationBranch,
        inputMergePins: body.inputMergePins || envelope.inputMergePins || null,
        gitPins: body.gitPins || body.inputMergePins || null,
        classes: (body.classes || envelope.publishedClasses || []).map((entry) => ({
            metadataName: entry.metadataName,
            filePath: entry.filePath
        }))
    };

    if (
        !session.repoUrl ||
        !session.sourceBranch ||
        !session.inputMergePins?.sourceHeadSha ||
        !session.classes.length
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'Session-less verification requires repoUrl, sourceBranch, inputMergePins, and class file paths.'
        );
    }

    const unresolvedIntent = body.publicationIntent?.state === 'UNRESOLVED';
    const verified = await verifyApexPublicationOperationAgainstRemote(session, operation);

    if (
        verified.recoveryVerificationResult?.outcomeClassification ===
        APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
    ) {
        return {
            recoveryVerificationResult: {
                ...verified.recoveryVerificationResult,
                sessionlessObservation: true,
                unresolvedIntentReconciled: unresolvedIntent === true
            }
        };
    }

    if (unresolvedIntent) {
        return {
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                freshRemoteVerification: false,
                verificationScope: 'read_only_remote_observation',
                authoritativeTerminalResolution: false,
                remoteObservationPerformed:
                    verified.recoveryVerificationResult?.remoteObservationPerformed ===
                    true,
                outcomeClassification: APEX_RECOVERY_OUTCOME.UNCERTAIN,
                reason: 'UNRESOLVED_PUBLICATION_INTENT',
                operationConfirmed: false,
                bindablePublicationEvidence: false,
                sessionlessObservation: true
            }
        };
    }

    return {
        recoveryVerificationResult: {
            ...verified.recoveryVerificationResult,
            sessionlessObservation: true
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

    const result = await verifyApexPublicationOperationAgainstRemote(session, operation);

    return {
        recoveryVerificationResult: {
            ...result.recoveryVerificationResult,
            sessionlessObservation: false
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
    normalizePublicationEvidenceForRecovery,
    buildVerifiedPublicationOperationFromEnvelope,
    verifyApexPublicationOperationAgainstRemote,
    performApexSessionlessPublicationVerification,
    performApexReadOnlyVerification
};