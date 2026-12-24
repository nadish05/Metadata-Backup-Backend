'use strict';

const crypto = require('crypto');
const path = require('path');

const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const {
    createSessionRecord,
    getSession,
    updateSession,
    purgeSession,
    SESSION_STATUS
} = require('./mergeSession.store');
const {
    normalizeApexClassSelections
} = require('./apexMergePaths.util');
const { METHOD_MERGE_MODE } = require('./apexMergeMethodSession.service');
const {
    withFetchedRepository,
    collectBranchHeads,
    isApexMergeDirectRepositoryAccessForTests
} = require('./apexMergeGit.service');
const { normalizeBranchRef } = require('../lwcMerge/lwcMergePublishGit.util');
const {
    verifyAuthenticatedOwner,
    assertAuthorizedApexSessionAccess
} = require('./apexMergeAuth.util');
const {
    previewMergeSession,
    resolveMergeSession,
    coalesceClassSelectionInput
} = require('./mergeSession.service');
const {
    buildApexRecoveryScopeKey,
    acquireRecoveryScope,
    releaseRecoveryScope,
    getCompletedRecovery,
    recordCompletedRecovery,
    clearCompletedRecovery
} = require('./apexMergeRecoveryCoordination.util');
const {
    APEX_RECOVERY_OUTCOME,
    performApexSessionlessPublicationVerification,
    buildVerifiedPublicationOperationFromEnvelope,
    normalizePublicationEvidenceForRecovery,
    appendApexOperation
} = require('./apexMergePublicationRecovery.service');
const { PUBLISH_STATE } = require('./apexMergePublish.service');
const { resolveApexGitMutationCoordinationKey } = require('./apexMergeGitMutationCoordination.util');
const {
    getGitMutationCoordinationHolderForTests
} = require('../lwcMerge/lwcMergeGitMutationCoordination.util');

function sha256Utf8(content) {
    return crypto
        .createHash('sha256')
        .update(String(content ?? ''), 'utf8')
        .digest('hex');
}

const CHECKPOINT_WORKSPACE_PHASE = Object.freeze({
    INITIALIZED: 'INITIALIZED',
    PREVIEWED: 'PREVIEWED',
    PARTIALLY_RESOLVED: 'PARTIALLY_RESOLVED',
    RESOLVED: 'RESOLVED'
});

function normalizeRecoveryGeneration(body = {}) {
    return String(body.recoveryGeneration || body.checkpoint?.recoveryGeneration || '').trim();
}

function resolutionLooksLikeMethodMerge(resolution) {
    if (resolution == null || typeof resolution !== 'object') {
        return false;
    }

    return Boolean(
        (Array.isArray(resolution.methodResolutions) &&
            resolution.methodResolutions.length) ||
            (Array.isArray(resolution.declarationResolutions) &&
                resolution.declarationResolutions.length) ||
            (Array.isArray(resolution.nestedClassResolutions) &&
                resolution.nestedClassResolutions.length)
    );
}

function normalizeRecoveryMergeModeValue(mode, metadataName) {
    if (mode == null || String(mode).trim() === '') {
        return null;
    }

    const normalized = String(mode).trim().toUpperCase();

    if (normalized === METHOD_MERGE_MODE || normalized === 'METHOD') {
        return METHOD_MERGE_MODE;
    }

    if (normalized === 'FULL') {
        return 'FULL';
    }

    throw new ApexMergeError(
        MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
        `Invalid mergeMode for ${metadataName}.`,
        { metadataName, mergeMode: mode }
    );
}

function resolveRecoveryClassMergeMode(rawClass = {}, resolution = null) {
    const metadataName = String(rawClass.metadataName || '').trim();
    const explicit = normalizeRecoveryMergeModeValue(rawClass.mergeMode, metadataName);
    const methodShaped = resolutionLooksLikeMethodMerge(resolution);

    if (methodShaped && explicit === 'FULL') {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            `Class ${metadataName} has METHOD-shaped resolutions but mergeMode FULL.`,
            { metadataName, mergeMode: explicit }
        );
    }

    if (explicit === METHOD_MERGE_MODE || methodShaped) {
        return METHOD_MERGE_MODE;
    }

    return explicit || 'FULL';
}

function normalizeApexClassSelectionsForRecovery(rawClasses = [], resolutions = []) {
    const normalized = normalizeApexClassSelections(rawClasses);
    const rawByName = new Map();

    for (const entry of rawClasses || []) {
        const filePath = entry?.filePath || entry?.classFilePath || null;
        const metadataName =
            entry?.metadataName ||
            entry?.name ||
            (filePath
                ? String(filePath)
                      .match(/\/([^/]+)\.cls$/i)
                      ?.[1]
                : null);

        if (metadataName) {
            rawByName.set(String(metadataName).trim(), entry);
        }
    }

    const resolutionByName = new Map(
        (Array.isArray(resolutions) ? resolutions : []).map((entry) => [
            String(entry.metadataName || '').trim(),
            entry
        ])
    );

    return normalized.map((item) => ({
        ...item,
        mergeMode: resolveRecoveryClassMergeMode(
            rawByName.get(item.metadataName) || { metadataName: item.metadataName },
            resolutionByName.get(item.metadataName) || null
        )
    }));
}

function normalizeWorkspacePhase(checkpoint = {}, body = {}) {
    return String(
        checkpoint.workspacePhase || body.workspacePhase || CHECKPOINT_WORKSPACE_PHASE.RESOLVED
    )
        .trim()
        .toUpperCase();
}

function buildCheckpointFingerprint({
    checkpoint,
    inputMergePins,
    repoUrl,
    sourceBranch,
    destinationBranch,
    workspacePhase
}) {
    const canonical = JSON.stringify({
        workspacePhase,
        inputMergePins,
        repoUrl,
        sourceBranch,
        destinationBranch,
        classes: (checkpoint.classes || [])
            .map((entry) => ({
                metadataName: entry.metadataName,
                filePath: entry.filePath,
                mergeMode: entry.mergeMode || null
            }))
            .sort((left, right) =>
                String(left.metadataName).localeCompare(String(right.metadataName))
            ),
        classMaterial: (checkpoint.classMaterial || [])
            .map((entry) => ({
                metadataName: entry.metadataName,
                clsSha256: entry.clsSha256 || null,
                metaXmlSha256: entry.metaXmlSha256 || null
            }))
            .sort((left, right) =>
                String(left.metadataName).localeCompare(String(right.metadataName))
            ),
        resolutions: checkpoint.resolutions || []
    });

    return sha256Utf8(canonical);
}

function assertRecoveryRepositoryScope(body, checkpoint, expected) {
    const repoUrl = String(body.repoUrl || checkpoint.repoUrl || '').trim();
    const sourceBranch = String(body.sourceBranch || checkpoint.sourceBranch || '').trim();
    const destinationBranch = String(
        body.destinationBranch || checkpoint.destinationBranch || ''
    ).trim();

    if (
        repoUrl !== expected.repoUrl ||
        sourceBranch !== expected.sourceBranch ||
        destinationBranch !== expected.destinationBranch
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH,
            'Recovery repository scope does not match the authorized checkpoint identity.'
        );
    }
}

function assertAllowedReplayStatus(session, workspacePhase) {
    const expectedByPhase = {
        [CHECKPOINT_WORKSPACE_PHASE.INITIALIZED]: [SESSION_STATUS.OPEN],
        [CHECKPOINT_WORKSPACE_PHASE.PREVIEWED]: [SESSION_STATUS.PREVIEWED],
        [CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED]: [SESSION_STATUS.RESOLVED],
        [CHECKPOINT_WORKSPACE_PHASE.RESOLVED]: [SESSION_STATUS.RESOLVED]
    };

    const allowed = expectedByPhase[workspacePhase] || [SESSION_STATUS.RESOLVED];

    if (!allowed.includes(session.status)) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_FAILED,
            `Recovery replay status ${session.status} is not valid for workspace phase ${workspacePhase}.`,
            { status: session.status, workspacePhase }
        );
    }
}

function assertRecoveryAuthFields(body = {}) {
    const comparisonId = String(body.comparisonId || '').trim();
    const deploymentPlanId = String(body.deploymentPlanId || '').trim();

    if (!comparisonId || !deploymentPlanId) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'comparisonId and deploymentPlanId are required.'
        );
    }

    if (!body.refreshToken || !body.instanceUrl || !body.orgId) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'refreshToken, instanceUrl, and orgId are required for recovery.'
        );
    }

    return { comparisonId, deploymentPlanId };
}

function assertInputMergePins(inputMergePins) {
    const sourceHeadSha = String(inputMergePins?.sourceHeadSha || '').trim();
    const destinationHeadSha = String(
        inputMergePins?.destinationHeadSha || ''
    ).trim();

    if (!sourceHeadSha || !destinationHeadSha) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'inputMergePins with sourceHeadSha and destinationHeadSha is required.',
            { field: 'inputMergePins' }
        );
    }

    return { sourceHeadSha, destinationHeadSha };
}

function assertPinLineageAdmitted({
    currentPins,
    inputMergePins,
    publicationEnvelope,
    admittedSourceHeadSha
}) {
    const destinationMatches =
        currentPins.destinationHeadSha === inputMergePins.destinationHeadSha;

    if (!destinationMatches) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_PIN_LINEAGE_MISMATCH,
            'Destination branch HEAD does not match checkpoint inputMergePins.',
            {
                expectedDestination: inputMergePins.destinationHeadSha,
                observedDestination: currentPins.destinationHeadSha
            }
        );
    }

    if (currentPins.sourceHeadSha === inputMergePins.sourceHeadSha) {
        return { lineage: 'UNCHANGED_INPUT_PINS' };
    }

    const publishedSha = String(
        publicationEnvelope?.publishedCommitSha || admittedSourceHeadSha || ''
    ).trim();

    if (
        publishedSha &&
        currentPins.sourceHeadSha === publishedSha &&
        String(publicationEnvelope?.inputMergePins?.sourceHeadSha || '').trim() ===
            inputMergePins.sourceHeadSha
    ) {
        return { lineage: 'POST_PUBLICATION_SOURCE_ADVANCE', publishedSha };
    }

    throw new ApexMergeError(
        MERGE_ERROR.RECOVERY_PIN_LINEAGE_MISMATCH,
        'Source branch HEAD is not admitted by checkpoint inputMergePins or verified publication lineage.',
        {
            expectedInputSource: inputMergePins.sourceHeadSha,
            observedSource: currentPins.sourceHeadSha,
            publishedCommitSha: publishedSha || null
        }
    );
}

function collectCheckpointMaterialMap(checkpoint = {}) {
    const entries = Array.isArray(checkpoint.classMaterial)
        ? checkpoint.classMaterial
        : [];

    const map = new Map();

    for (const entry of entries) {
        const metadataName = String(entry?.metadataName || '').trim();

        if (!metadataName) {
            continue;
        }

        map.set(metadataName, {
            clsSha256: String(entry.clsSha256 || '').trim() || null,
            metaXmlSha256: String(entry.metaXmlSha256 || '').trim() || null
        });
    }

    return map;
}

function hasComposedClsContent(unit) {
    const content = unit?.artifacts?.cls?.content;

    return content != null && String(content).length > 0;
}

function assessRecoveredClassMaterialState(unit = {}) {
    const metadataName = String(unit.metadataName || '').trim();
    const isMethod = unit.mergeMode === METHOD_MERGE_MODE;
    const hasComposedCls = hasComposedClsContent(unit);

    if (isMethod) {
        const compositionReady = unit.methodMerge?.compositionReady === true;
        const materialVerificationRequired = compositionReady && hasComposedCls;
        const hasUnresolvedConflicts =
            !compositionReady ||
            (unit.methodMerge?.conflictCount ?? 0) > 0 ||
            unit.conflictState === 'UNRESOLVED';

        return {
            metadataName,
            mergeMode: METHOD_MERGE_MODE,
            materialVerificationRequired,
            compositionReady,
            hasComposedCls,
            hasUnresolvedConflicts
        };
    }

    const materialVerificationRequired =
        hasComposedCls &&
        unit.conflictState !== 'UNRESOLVED' &&
        unit.artifacts?.cls?.conflict !== true;

    return {
        metadataName,
        mergeMode: 'FULL',
        materialVerificationRequired,
        compositionReady: materialVerificationRequired,
        hasComposedCls,
        hasUnresolvedConflicts:
            unit.conflictState === 'UNRESOLVED' || !hasComposedCls
    };
}

function verifyRecoveredUnitMaterialDigest(unit, expected = {}) {
    const metadataName = String(unit?.metadataName || '').trim();

    if (!unit) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH,
            `Checkpoint class ${metadataName} is not present after replay.`,
            { metadataName }
        );
    }

    if (!expected.clsSha256) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            `Checkpoint missing clsSha256 for ${metadataName}.`,
            { metadataName }
        );
    }

    if (!hasComposedClsContent(unit)) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH,
            `Cannot verify clsSha256 for ${metadataName}: no composed cls content after replay.`,
            { metadataName }
        );
    }

    const actualCls = sha256Utf8(unit.artifacts.cls.content);

    if (actualCls !== expected.clsSha256) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH,
            `Reconstructed cls content for ${metadataName} does not match checkpoint.`,
            {
                metadataName,
                expectedClsSha256: expected.clsSha256,
                actualClsSha256: actualCls
            }
        );
    }

    if (expected.metaXmlSha256) {
        const metaContent = unit.artifacts?.metaXml?.content;

        if (metaContent == null) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH,
                `Cannot verify metaXmlSha256 for ${metadataName}: no metaXml content after replay.`,
                { metadataName }
            );
        }

        const actualMeta = sha256Utf8(metaContent);

        if (actualMeta !== expected.metaXmlSha256) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH,
                `Reconstructed metaXml for ${metadataName} does not match checkpoint.`,
                {
                    metadataName,
                    expectedMetaXmlSha256: expected.metaXmlSha256,
                    actualMetaXmlSha256: actualMeta
                }
            );
        }
    }
}

function assertReconstructedClassReadinessConsistency(session) {
    for (const unit of session.classes || []) {
        if (unit.mergeMode === METHOD_MERGE_MODE) {
            if (
                unit.methodMerge?.compositionReady === true &&
                !hasComposedClsContent(unit)
            ) {
                throw new ApexMergeError(
                    MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH,
                    `METHOD class ${unit.metadataName} reports compositionReady after replay without composed cls content.`,
                    { metadataName: unit.metadataName }
                );
            }
        }
    }
}

function resolutionEntryCarriesProgress(entry = {}) {
    if (String(entry.resolutionStrategy || '').trim()) {
        return true;
    }

    const methodResolutions = Array.isArray(entry.methodResolutions)
        ? entry.methodResolutions
        : [];
    const declarationResolutions = Array.isArray(entry.declarationResolutions)
        ? entry.declarationResolutions
        : [];
    const nestedClassResolutions = Array.isArray(entry.nestedClassResolutions)
        ? entry.nestedClassResolutions
        : [];

    return (
        methodResolutions.length > 0 ||
        declarationResolutions.length > 0 ||
        nestedClassResolutions.length > 0
    );
}

function assertCheckpointCarriesResolutionProgress(resolutions, workspacePhase) {
    if (
        ![
            CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
            CHECKPOINT_WORKSPACE_PHASE.RESOLVED
        ].includes(workspacePhase)
    ) {
        return;
    }

    if (
        !Array.isArray(resolutions) ||
        !resolutions.some((entry) => resolutionEntryCarriesProgress(entry))
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'checkpoint.resolutions must include at least one valid saved resolution choice.',
            { workspacePhase }
        );
    }
}

function assertRecoveredMaterialVerification(
    session,
    materialMap,
    workspacePhase,
    classSelection,
    { isPostPublication = false } = {}
) {
    assertReconstructedClassReadinessConsistency(session);

    const selectedNames = new Set(
        classSelection.map((entry) => String(entry.metadataName || '').trim())
    );

    for (const metadataName of materialMap.keys()) {
        if (!selectedNames.has(metadataName)) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                `Checkpoint classMaterial references unknown class ${metadataName}.`,
                { metadataName }
            );
        }
    }

    const states = (session.classes || []).map((unit) =>
        assessRecoveredClassMaterialState(unit)
    );

    const verificationRequired = states.filter(
        (state) => state.materialVerificationRequired
    );
    const incompleteStates = states.filter(
        (state) => !state.materialVerificationRequired
    );

    const findUnit = (metadataName) =>
        (session.classes || []).find(
            (entry) => entry.metadataName === metadataName
        );

    if (isPostPublication) {
        if (incompleteStates.length > 0) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                'POST_PUBLICATION recovery requires every selected class to be materially complete after replay.',
                {
                    incompleteClasses: incompleteStates.map((s) => s.metadataName)
                }
            );
        }

        for (const state of states) {
            if (!materialMap.has(state.metadataName)) {
                throw new ApexMergeError(
                    MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                    `POST_PUBLICATION recovery requires classMaterial for ${state.metadataName}.`,
                    { metadataName: state.metadataName }
                );
            }

            verifyRecoveredUnitMaterialDigest(
                findUnit(state.metadataName),
                materialMap.get(state.metadataName)
            );
        }

        return;
    }

    if (workspacePhase === CHECKPOINT_WORKSPACE_PHASE.RESOLVED) {
        if (incompleteStates.length > 0) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                'RESOLVED recovery requires every selected class to be materially complete after replay.',
                {
                    incompleteClasses: incompleteStates.map((s) => s.metadataName)
                }
            );
        }

        for (const state of verificationRequired) {
            if (!materialMap.has(state.metadataName)) {
                throw new ApexMergeError(
                    MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                    `RESOLVED recovery requires classMaterial for ${state.metadataName}.`,
                    { metadataName: state.metadataName }
                );
            }

            verifyRecoveredUnitMaterialDigest(
                findUnit(state.metadataName),
                materialMap.get(state.metadataName)
            );
        }

        return;
    }

    if (workspacePhase === CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED) {
        if (verificationRequired.length === states.length && states.length > 0) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                'PARTIALLY_RESOLVED recovery requires at least one incomplete class after replay.',
                { workspacePhase }
            );
        }

        for (const state of verificationRequired) {
            if (!materialMap.has(state.metadataName)) {
                throw new ApexMergeError(
                    MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                    `Partial recovery requires classMaterial for materially complete class ${state.metadataName}.`,
                    { metadataName: state.metadataName }
                );
            }

            verifyRecoveredUnitMaterialDigest(
                findUnit(state.metadataName),
                materialMap.get(state.metadataName)
            );
        }

        for (const [metadataName] of materialMap.entries()) {
            const state = states.find((entry) => entry.metadataName === metadataName);

            if (!state?.materialVerificationRequired) {
                throw new ApexMergeError(
                    MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH,
                    `Checkpoint classMaterial cannot be verified for incomplete class ${metadataName}.`,
                    { metadataName }
                );
            }
        }

        return;
    }

    for (const [metadataName, expected] of materialMap.entries()) {
        const state = states.find((entry) => entry.metadataName === metadataName);

        if (!state?.materialVerificationRequired) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
                `classMaterial is not verifiable for ${metadataName} in workspace phase ${workspacePhase}.`,
                { metadataName, workspacePhase }
            );
        }

        verifyRecoveredUnitMaterialDigest(findUnit(metadataName), expected);
    }
}

function assertReconstructedMaterialMatches(session, materialMap) {
    assertRecoveredMaterialVerification(
        session,
        materialMap,
        CHECKPOINT_WORKSPACE_PHASE.RESOLVED,
        (session.classes || []).map((unit) => ({
            metadataName: unit.metadataName
        }))
    );
}

async function resolveRecoveryGitObservationCoordinationKey(session) {
    const { isDisposableGitAuthorizationActive } = require('../lwcMerge/lwcMergePublishAuth.util');

    if (
        isDisposableGitAuthorizationActive() ||
        !isApexMergeDirectRepositoryAccessForTests()
    ) {
        return resolveApexGitMutationCoordinationKey(session);
    }

    let coordinationKey = null;

    await withFetchedRepository(session.repoUrl, async ({ repoPath }) => {
        const branch = normalizeBranchRef(session.sourceBranch);
        coordinationKey = `${path.resolve(repoPath)}|${branch}`;
    });

    return coordinationKey;
}

async function assertGitMutationSlotAvailable(session) {
    const coordinationKey = await resolveRecoveryGitObservationCoordinationKey(session);
    const holder = getGitMutationCoordinationHolderForTests(coordinationKey);

    if (holder) {
        throw new ApexMergeError(
            MERGE_ERROR.ORDERING_CONFLICT,
            'An active Git mutation is in progress for this repository source branch.',
            { coordinationKey, holderSessionId: holder }
        );
    }
}

function assertLiveSessionProtection(lastKnownMergeSessionId) {
    const priorId = String(lastKnownMergeSessionId || '').trim();

    if (!priorId) {
        return;
    }

    const live = getSession(priorId);

    if (live) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_SESSION_ALREADY_ACTIVE,
            'The prior merge session is still active; recovery must not replace it.',
            { mergeSessionId: priorId }
        );
    }
}

function buildRecoveryPublicationIntent(body = {}) {
    return body.publicationIntent || body.checkpoint?.publicationIntent || null;
}

function buildRecoveryPublicationEnvelope(body = {}) {
    return normalizePublicationEvidenceForRecovery(body);
}

function applyVerifiedPublicationAttestation(mergeSessionId, envelope, verificationResult) {
    const outcome = verificationResult?.recoveryVerificationResult;

    if (outcome?.outcomeClassification !== APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_PUBLICATION_UNCERTAIN,
            'Publication evidence is not conclusively confirmed for binding on the recovered session.',
            { outcomeClassification: outcome?.outcomeClassification || null }
        );
    }

    const operation = buildVerifiedPublicationOperationFromEnvelope(envelope);
    const publishedClasses = (operation.metadataNames || []).map((metadataName) => {
        const unit = (getSession(mergeSessionId)?.classes || []).find(
            (entry) => entry.metadataName === metadataName
        );

        return {
            metadataName,
            filePath: unit?.filePath || null
        };
    });

    const index = {
        ...(getSession(mergeSessionId)?.salesforceIntentIndex || {})
    };

    if (operation.salesforceIntentId) {
        index[operation.salesforceIntentId] = operation.backendOperationId;
    }

    const existing = getSession(mergeSessionId);
    const attestationOperation = {
        ...operation,
        recoveredAttestation: true,
        completedAt: outcome.performedAt
    };

    return updateSession(mergeSessionId, {
        salesforceIntentIndex: index,
        publishOperations: appendApexOperation(existing, attestationOperation),
        publish: {
            publishState: PUBLISH_STATE.PUBLISHED,
            publishedCommitSha: operation.publishedCommitSha,
            publishedClasses,
            publishedAt: outcome.performedAt,
            clsSha256ByClass: { ...(operation.clsSha256ByClass || {}) },
            recoveredAttestation: true,
            freshRemoteVerification: outcome.freshRemoteVerification === true,
            backendOperationId: operation.backendOperationId,
            salesforceIntentId: operation.salesforceIntentId
        }
    });
}

async function bindPublicationAfterReplay(mergeSessionId, body, session, currentPins) {
    const intent = buildRecoveryPublicationIntent(body);
    const envelope = buildRecoveryPublicationEnvelope(body);
    const phase = String(
        body.checkpoint?.publicationPhase || body.publicationPhase || ''
    )
        .trim()
        .toUpperCase();

    const isPostPublication =
        phase === 'POST_PUBLICATION' ||
        Boolean(envelope) ||
        Boolean(body.publicationEvidence || body.checkpoint?.publicationEvidence) ||
        intent?.state === 'UNRESOLVED';

    if (!isPostPublication) {
        return {
            publicationBinding: 'NOT_REQUESTED',
            publicationContinuation: 'ALLOWED_PRE_PUBLICATION'
        };
    }

    if (intent?.state === 'UNRESOLVED' && !envelope) {
        return {
            publicationBinding: 'BLOCKED',
            publicationContinuation: 'BLOCKED_UNRESOLVED_INTENT',
            recoveryVerificationResult: {
                performedAt: new Date().toISOString(),
                outcomeClassification: APEX_RECOVERY_OUTCOME.UNCERTAIN,
                reason: 'UNRESOLVED_PUBLICATION_INTENT',
                authoritativeTerminalResolution: false
            }
        };
    }

    if (!envelope) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_PUBLICATION_UNCERTAIN,
            'Post-publication recovery requires publicationEnvelope or publicationEvidence for verified binding.'
        );
    }

    const verification = await performApexSessionlessPublicationVerification({
        ...body,
        repoUrl: session.repoUrl,
        sourceBranch: session.sourceBranch,
        destinationBranch: session.destinationBranch,
        inputMergePins: session.inputMergePins,
        gitPins: session.gitPins,
        classes: session.classes
    });

    applyVerifiedPublicationAttestation(
        mergeSessionId,
        envelope,
        verification
    );

    return {
        publicationBinding: 'VERIFIED_ATTESTATION',
        publicationContinuation: 'CONFIRMED_WITHOUT_REPUBLISH',
        recoveryVerificationResult: verification.recoveryVerificationResult
    };
}

function buildRecoverySuccessPayload({
    mergeSessionId,
    replacedMergeSessionId,
    scopeKey,
    publicationBinding,
    publicationContinuation,
    recoveryVerificationResult,
    lineage
}) {
    const session = getSession(mergeSessionId);

    return {
        success: true,
        recoveryKind: 'APEX_REPLACEMENT_SESSION',
        mergeSessionId,
        replacedMergeSessionId: replacedMergeSessionId || null,
        status: session?.status || null,
        comparisonId: session?.comparisonId || null,
        deploymentPlanId: session?.deploymentPlanId || null,
        inputMergePins: session?.inputMergePins || null,
        gitPins: session?.gitPins || null,
        recoveryScopeKey: scopeKey,
        idempotentReplay: false,
        publicationBinding,
        publicationContinuation,
        pinLineage: lineage,
        recoveryVerificationResult: recoveryVerificationResult || null,
        salesforceAdmission: {
            requiresGenerationOrCasSupersession: true,
            backendRecoveryAloneInsufficient: true,
            priorMergeSessionId: replacedMergeSessionId || null
        },
        processLocalLimitations: {
            coordinationScope: 'SINGLE_NODE_PROCESS',
            notDistributed: true,
            notSurvivesRestart: true
        }
    };
}

async function recoverApexMergeSession(body = {}) {
    const { comparisonId, deploymentPlanId } = assertRecoveryAuthFields(body);
    const recoveryGeneration = normalizeRecoveryGeneration(body);
    const verifiedOwner = await verifyAuthenticatedOwner(body);

    const scopeKey = buildApexRecoveryScopeKey({
        comparisonId,
        deploymentPlanId,
        recoveryGeneration
    });

    const checkpoint = body.checkpoint || {};
    const resolutionsForMode = Array.isArray(checkpoint.resolutions)
        ? checkpoint.resolutions
        : body.resolutions;
    const repoUrl = String(body.repoUrl || checkpoint.repoUrl || '').trim();
    const sourceBranch = String(body.sourceBranch || checkpoint.sourceBranch || '').trim();
    const destinationBranch = String(
        body.destinationBranch || checkpoint.destinationBranch || ''
    ).trim();

    if (!repoUrl || !sourceBranch || !destinationBranch) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'repoUrl, sourceBranch, and destinationBranch are required.'
        );
    }

    const inputMergePins = assertInputMergePins(
        body.inputMergePins || checkpoint.inputMergePins
    );
    const workspacePhase = normalizeWorkspacePhase(checkpoint, body);
    const classSelectionForFingerprint = normalizeApexClassSelectionsForRecovery(
        checkpoint.classes || body.classes || checkpoint.eligibleClasses,
        resolutionsForMode
    );
    const checkpointFingerprint = buildCheckpointFingerprint({
        checkpoint: {
            ...checkpoint,
            classes: classSelectionForFingerprint,
            resolutions: resolutionsForMode || checkpoint.resolutions || []
        },
        inputMergePins,
        repoUrl,
        sourceBranch,
        destinationBranch,
        workspacePhase
    });

    const completed = getCompletedRecovery(scopeKey);
    const completedSession = completed?.mergeSessionId
        ? getSession(completed.mergeSessionId)
        : null;

    if (completed && !completedSession) {
        clearCompletedRecovery(scopeKey);
    } else if (completedSession) {
        if (completed.checkpointFingerprint !== checkpointFingerprint) {
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH,
                'checkpoint material does not match the prior recovery for this scope.',
                { scopeKey }
            );
        }

        assertRecoveryRepositoryScope(body, checkpoint, {
            repoUrl: completed.repoUrl,
            sourceBranch: completed.sourceBranch,
            destinationBranch: completed.destinationBranch
        });

        await assertAuthorizedApexSessionAccess(completedSession, body);

        return {
            ...completed.response,
            idempotentReplay: true
        };
    }

    const lastKnownMergeSessionId = String(
        body.lastKnownMergeSessionId ||
            checkpoint.lastKnownMergeSessionId ||
            ''
    ).trim();

    assertLiveSessionProtection(lastKnownMergeSessionId);

    const resolutions = Array.isArray(checkpoint.resolutions)
        ? checkpoint.resolutions
        : body.resolutions;

    const classSelection = normalizeApexClassSelectionsForRecovery(
        coalesceClassSelectionInput({
            classes: checkpoint.classes || body.classes,
            eligibleClasses: checkpoint.eligibleClasses || body.eligibleClasses
        }),
        resolutions
    );

    if (!classSelection.length) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'At least one Apex class selection is required in the checkpoint.'
        );
    }

    const requiresResolutions = [
        CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
        CHECKPOINT_WORKSPACE_PHASE.RESOLVED
    ].includes(workspacePhase);

    if (requiresResolutions && (!Array.isArray(resolutions) || !resolutions.length)) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID,
            'checkpoint.resolutions is required for partially resolved or fully resolved replay.'
        );
    }

    if (requiresResolutions) {
        assertCheckpointCarriesResolutionProgress(resolutions, workspacePhase);
    }

    const materialMap = collectCheckpointMaterialMap(checkpoint);
    const publicationPhaseLabel = String(
        checkpoint.publicationPhase || body.publicationPhase || ''
    )
        .trim()
        .toUpperCase();
    const isPostPublicationRecovery =
        publicationPhaseLabel === 'POST_PUBLICATION' ||
        Boolean(buildRecoveryPublicationEnvelope(body));

    acquireRecoveryScope(scopeKey);

    let mergeSessionId = null;

    try {
        let currentPins;

        await withFetchedRepository(repoUrl, async ({ repoPath }) => {
            currentPins = await collectBranchHeads(
                repoPath,
                sourceBranch,
                destinationBranch
            );
        });

        const publicationEnvelope = buildRecoveryPublicationEnvelope(body);
        const lineage = assertPinLineageAdmitted({
            currentPins,
            inputMergePins,
            publicationEnvelope,
            admittedSourceHeadSha: body.checkpoint?.admittedSourceHeadSha
        });

        const session = createSessionRecord({
            comparisonId,
            deploymentPlanId,
            ownerVerifiedOrgId: verifiedOwner.verifiedOwnerOrgId,
            repoUrl,
            sourceBranch,
            destinationBranch,
            gitPins: {
                ...currentPins,
                recordedAt: new Date().toISOString()
            },
            inputMergePins: {
                sourceHeadSha: inputMergePins.sourceHeadSha,
                destinationHeadSha: inputMergePins.destinationHeadSha
            },
            publish: null,
            publishOperations: [],
            salesforceIntentIndex: {},
            classes: classSelection.map((item) => ({
                metadataName: item.metadataName,
                filePath: item.filePath,
                mergeMode: item.mergeMode || 'FULL',
                mergeBaseSha: null,
                conflictState: 'PENDING',
                drift: null,
                threeWay: null,
                artifacts: {
                    cls: { content: null, conflict: false },
                    metaXml: { content: null, conflict: false }
                }
            }))
        });

        mergeSessionId = session.mergeSessionId;

        await assertGitMutationSlotAvailable(session);

        await assertAuthorizedApexSessionAccess(session, body);

        if (workspacePhase !== CHECKPOINT_WORKSPACE_PHASE.INITIALIZED) {
            await previewMergeSession(mergeSessionId, {
                comparisonId,
                deploymentPlanId,
                refreshToken: body.refreshToken,
                instanceUrl: body.instanceUrl,
                orgId: body.orgId,
                useInputMergePinsForMerge: true,
                respectStoredClassMergeMode: true
            });
        }

        if (
            Array.isArray(resolutions) &&
            resolutions.length &&
            workspacePhase !== CHECKPOINT_WORKSPACE_PHASE.INITIALIZED &&
            workspacePhase !== CHECKPOINT_WORKSPACE_PHASE.PREVIEWED
        ) {
            resolveMergeSession(mergeSessionId, {
                comparisonId,
                deploymentPlanId,
                resolutions
            });
        }

        const replayed = getSession(mergeSessionId);
        assertAllowedReplayStatus(replayed, workspacePhase);

        if (
            workspacePhase === CHECKPOINT_WORKSPACE_PHASE.RESOLVED ||
            workspacePhase === CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED ||
            materialMap.size > 0 ||
            isPostPublicationRecovery
        ) {
            assertRecoveredMaterialVerification(
                replayed,
                materialMap,
                workspacePhase,
                classSelection,
                { isPostPublication: isPostPublicationRecovery }
            );
        }

        const publicationOutcome = await bindPublicationAfterReplay(
            mergeSessionId,
            body,
            replayed,
            currentPins
        );

        if (
            publicationOutcome.publicationContinuation ===
                'BLOCKED_UNRESOLVED_INTENT' &&
            publicationPhaseLabel === 'POST_PUBLICATION'
        ) {
            purgeSession(mergeSessionId);
            throw new ApexMergeError(
                MERGE_ERROR.RECOVERY_PUBLICATION_UNCERTAIN,
                'Unresolved publication intent prevents post-publication recovery.',
                {
                    publicationBinding: publicationOutcome.publicationBinding,
                    recoveryVerificationResult:
                        publicationOutcome.recoveryVerificationResult
                }
            );
        }

        const response = buildRecoverySuccessPayload({
            mergeSessionId,
            replacedMergeSessionId: lastKnownMergeSessionId || null,
            scopeKey,
            publicationBinding: publicationOutcome.publicationBinding,
            publicationContinuation: publicationOutcome.publicationContinuation,
            recoveryVerificationResult:
                publicationOutcome.recoveryVerificationResult,
            lineage: lineage.lineage
        });

        recordCompletedRecovery(scopeKey, {
            mergeSessionId,
            response,
            checkpointFingerprint,
            repoUrl,
            sourceBranch,
            destinationBranch,
            ownerVerifiedOrgId: verifiedOwner.verifiedOwnerOrgId
        });

        return response;
    } catch (error) {
        if (mergeSessionId) {
            purgeSession(mergeSessionId);
        }

        throw error;
    } finally {
        releaseRecoveryScope(scopeKey);
    }
}

async function verifyApexPublicationEvidence(body = {}) {
    assertRecoveryAuthFields(body);
    await verifyAuthenticatedOwner(body);

    const verification = await performApexSessionlessPublicationVerification(body);

    return {
        success: true,
        mergeKind: 'APEX',
        sessionless: true,
        ...verification,
        processLocalLimitations: {
            coordinationScope: 'SINGLE_NODE_PROCESS',
            notDistributed: true
        }
    };
}

module.exports = {
    CHECKPOINT_WORKSPACE_PHASE,
    recoverApexMergeSession,
    verifyApexPublicationEvidence,
    assertPinLineageAdmitted,
    assertReconstructedMaterialMatches,
    assertRecoveredMaterialVerification,
    assertReconstructedClassReadinessConsistency,
    assertCheckpointCarriesResolutionProgress,
    assessRecoveredClassMaterialState,
    buildRecoverySuccessPayload,
    buildCheckpointFingerprint,
    normalizeApexClassSelectionsForRecovery,
    resolveRecoveryClassMergeMode
};