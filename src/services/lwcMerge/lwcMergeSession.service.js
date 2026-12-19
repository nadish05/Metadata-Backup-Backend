'use strict';

const crypto = require('crypto');
const { buildLwcBundleInventory } = require('./lwcMergeInventory.service');
const {
    buildLwcBundleMergePreview,
    canExposeProposedBytes
} = require('./lwcMergeFile.service');
const {
    createSessionRecord,
    getSession,
    updateSession,
    SESSION_STATUS,
    DEFAULT_MAX_BUNDLES_PER_SESSION,
    DEFAULT_MAX_FILES_PER_SESSION,
    computeSessionExpiryMs
} = require('./lwcMergeSession.store');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    withLwcMergeRepository,
    collectLwcSessionGitPins,
    assertBranchPinsMatchSession,
    isLwcMergeDirectRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const {
    publishLwcMergeInRepo,
    assertSealedSessionEligible
} = require('./lwcMergePublish.service');
const {
    revertLwcMergeInRepo,
    assertRevertEligible
} = require('./lwcMergeRevertPublish.service');
const {
    assertLwcRepositoryWriteAuthorized,
    assertApprovedRepositoryUrlForProductionAccess,
    isDisposableGitAuthorizationActive
} = require('./lwcMergePublishAuth.util');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    defensiveCopyPublication,
    generateOperationId
} = require('./lwcMergePublishEvidence.util');
const { assertRevertAdmissionEligibility } = require('./lwcMergePublishIntegrity.service');
const {
    applyBranchFileResolution,
    applyDeclarationResolutionBatch,
    applyScopeApproval,
    applyDeletionApproval,
    computeSessionReadiness,
    FILE_RESOLUTION_STRATEGY
} = require('./lwcMergeResolution.service');
const {
    buildLwcMergeManifest,
    getDefensiveManifestCopy
} = require('./lwcMergeManifest.service');
const { toPublicLwcMergeSession } = require('./lwcMergePublic.util');
const {
    verifyAuthenticatedOwner,
    assertAuthorizedLwcSessionAccess,
    requireMandatoryCorrelation
} = require('./lwcMergeAuth.util');
const {
    withSessionMutationGuard,
    cloneBundlesForMutation,
    clearApprovalsForBundles
} = require('./lwcMergeSessionMutation.util');
const { withGitMutationCoordination } = require('./lwcMergeGitMutationCoordination.util');
const {
    assertArtifactWithinLimit,
    assertSessionRetainedWithinLimit
} = require('./lwcMergeSessionLimits.util');
const { sha256Buffer } = require('./lwcMergeInventory.service');
const {
    validateContentRequest,
    buildSelectedFileContentPreview
} = require('./lwcMergeFileContentPreview.service');
const {
    isEligibleForHistoricalContentInspection
} = require('./lwcMergeHistoricalInspection.util');
const {
    extractOptionalSalesforceIntentId,
    registerSalesforceIntentAssociation
} = require('../merge/mergeSalesforceIntent.util');
const {
    buildLwcPublicationRecovery,
    performLwcReadOnlyVerification,
    persistLwcVerificationSnapshot
} = require('./lwcMergePublicationRecovery.service');
const { buildLwcGitWorkspaceStatus } = require('../merge/mergeGitWorkspaceStatus.util');
const { performLwcPublishedFileReview } = require('../merge/mergePublishedFileReview.service');

function parseLwcSalesforceIntentId(body = {}) {
    return extractOptionalSalesforceIntentId(body, (message) =>
        new LwcMergeSessionError(LWC_MERGE_ERROR.INVALID_SALESFORCE_INTENT_ID, message)
    );
}

function resolveSalesforceIntentIndex(session, intentId, backendOperationId) {
    if (!intentId) {
        return session.salesforceIntentIndex || {};
    }

    const result = registerSalesforceIntentAssociation(
        session.salesforceIntentIndex || {},
        intentId,
        backendOperationId
    );

    if (result.conflict) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SALESFORCE_INTENT_CONFLICT,
            'salesforceIntentId is already associated with a different backend operation.',
            {
                salesforceIntentId: intentId,
                existingBackendOperationId: result.existingBackendOperationId,
                requestedBackendOperationId: result.requestedBackendOperationId
            }
        );
    }

    return result.index;
}

function cloneSealedArtifactsMap(map) {
    const cloned = new Map();

    if (map instanceof Map) {
        for (const [artifactId, bytes] of map.entries()) {
            cloned.set(artifactId, Buffer.from(bytes));
        }
    }

    return cloned;
}

async function requireAuthorizedReadableSession(lwcMergeSessionId, body = {}) {
    const session = getSession(lwcMergeSessionId);

    if (!session) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_NOT_FOUND,
            'LWC merge session was not found or has expired.'
        );
    }

    await assertAuthorizedLwcSessionAccess(session, body);
    return session;
}

async function requireAuthorizedMutableSession(lwcMergeSessionId, body = {}) {
    const session = await requireAuthorizedReadableSession(lwcMergeSessionId, body);

    if (session.status === SESSION_STATUS.SEALED) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_SEALED,
            'LWC merge session is sealed and immutable.'
        );
    }

    return session;
}

function commitSessionRevision(lwcMergeSessionId, expectedRevision, patch) {
    const session = getSession(lwcMergeSessionId);

    if (!session) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_NOT_FOUND,
            'LWC merge session was not found or has expired.'
        );
    }

    assertExpectedRevision(session, expectedRevision);

    return updateSession(lwcMergeSessionId, {
        ...patch,
        revision: expectedRevision + 1
    });
}

function assertExpectedRevision(session, expectedRevision) {
    const expected = Number(expectedRevision);

    if (!Number.isFinite(expected) || expected < 1) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'expectedRevision is required for mutation requests.'
        );
    }

    if (session.revision !== expected) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.STALE_REVISION,
            'Session revision is stale.',
            { expectedRevision: expected, currentRevision: session.revision }
        );
    }
}

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function normalizeBundleSelections(body = {}) {
    const bundles = body.bundles || body.bundleSelections || [];

    if (!Array.isArray(bundles) || bundles.length === 0) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'At least one LightningComponentBundle selection is required.'
        );
    }

    if (bundles.length > DEFAULT_MAX_BUNDLES_PER_SESSION) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
            'Bundle selection exceeds session limit.'
        );
    }

    const seen = new Set();
    const normalized = [];

    for (const bundle of bundles) {
        const metadataName = String(bundle.metadataName || '').trim();
        const bundleDirectory = normalizePosixPath(bundle.bundleDirectory);

        if (!metadataName || !bundleDirectory) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_BUNDLE,
                'Each bundle requires metadataName and bundleDirectory.'
            );
        }

        const bundleIdentity = `${metadataName}::${bundleDirectory}`;

        if (seen.has(bundleIdentity)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.DUPLICATE_BUNDLE,
                `Duplicate bundle selection: ${metadataName}.`,
                { metadataName, bundleDirectory }
            );
        }

        seen.add(bundleIdentity);

        const selectedRaw = bundle.selectedFilePaths || [];
        const selectedSet = new Set();
        const selectedFilePaths = [];

        for (const entry of selectedRaw) {
            const normalizedPath = normalizePosixPath(entry);

            if (!normalizedPath) {
                continue;
            }

            if (
                normalizedPath.includes('..') ||
                !normalizedPath.startsWith(`${bundleDirectory}/`)
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.INVALID_REQUEST,
                    `selectedFilePaths entry must remain inside bundle directory: ${normalizedPath}`
                );
            }

            if (selectedSet.has(normalizedPath)) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.INVALID_REQUEST,
                    `Duplicate selected file path: ${normalizedPath}.`
                );
            }

            selectedSet.add(normalizedPath);
            selectedFilePaths.push(normalizedPath);
        }

        normalized.push({
            metadataName,
            bundleDirectory,
            bundleIdentity,
            selectedFilePaths,
            inventory: null,
            preview: null,
            proposedByteStore: new Map(),
            scopeApprovals: [],
            deletionApprovals: [],
            declarationResolutionLogByPath: {}
        });
    }

    return normalized;
}

function derivePreviewIdentity(bundles) {
    const payload = bundles.map((bundle) => ({
        bundleIdentity: bundle.bundleIdentity,
        gitPins: bundle.inventory?.gitPins,
        files: (bundle.inventory?.files || []).map((file) => ({
            relativePath: file.relativePath,
            base: file.base?.sha256,
            source: file.source?.sha256,
            destination: file.destination?.sha256
        }))
    }));

    return crypto
        .createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex');
}

function deriveSessionStatus(readiness) {
    if (readiness.readyToSeal) {
        return SESSION_STATUS.READY_TO_SEAL;
    }

    if (readiness.requirements.unresolvedFiles > 0) {
        return SESSION_STATUS.RESOLUTION_REQUIRED;
    }

    if (
        readiness.requirements.missingScopeApprovals > 0 ||
        readiness.requirements.missingDeletionApprovals > 0
    ) {
        return SESSION_STATUS.RESOLUTION_REQUIRED;
    }

    return SESSION_STATUS.PREVIEW_READY;
}

async function materializeBundlePreview(repoPath, bundle, gitPins) {
    const inventory = await buildLwcBundleInventory({
        repoPath,
        baseSha: gitPins.baseSha,
        sourceSha: gitPins.sourceHeadSha,
        destinationSha: gitPins.destinationHeadSha,
        metadataName: bundle.metadataName,
        bundleDirectory: bundle.bundleDirectory,
        selectedFilePaths: bundle.selectedFilePaths
    });

    const preview = await buildLwcBundleMergePreview({ repoPath, inventory });
    const proposedByteStore = new Map();

    for (const file of preview.files) {
        const bytes = preview.getProposedFileBytes(file.relativePath);

        if (bytes) {
            const artifactBuffer = Buffer.from(bytes);
            assertArtifactWithinLimit(artifactBuffer, file.relativePath);
            proposedByteStore.set(file.relativePath, artifactBuffer);
        }

        if (file.methodMergePreview) {
            file.methodMergePreviewBaseline = JSON.parse(
                JSON.stringify(file.methodMergePreview)
            );
        }
    }

    return {
        ...bundle,
        inventory,
        preview: {
            metadataType: preview.metadataType,
            metadataName: preview.metadataName,
            bundleDirectory: preview.bundleDirectory,
            gitPins: preview.gitPins,
            files: preview.files,
            summary: preview.summary
        },
        proposedByteStore,
        declarationResolutionLogByPath: {},
        scopeApprovals: [],
        deletionApprovals: []
    };
}

async function createLwcMergeSession(body = {}) {
    const {
        repoUrl,
        sourceBranch,
        destinationBranch,
        comparisonId,
        deploymentPlanId
    } = body;

    if (!repoUrl || !sourceBranch || !destinationBranch) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'repoUrl, sourceBranch, and destinationBranch are required.'
        );
    }

    if (body.inventory || body.gitPins || body.clientPreview) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Client-supplied inventory or git pins are not accepted.'
        );
    }

    const owner = await verifyAuthenticatedOwner(body);
    requireMandatoryCorrelation({
        comparisonId: comparisonId || owner.comparisonId,
        deploymentPlanId: deploymentPlanId || owner.deploymentPlanId
    });

    if (
        !isDisposableGitAuthorizationActive() &&
        !isLwcMergeDirectRepositoryAccessForTests()
    ) {
        assertApprovedRepositoryUrlForProductionAccess(repoUrl);
    }

    const bundles = normalizeBundleSelections(body);
    let gitPins = null;

    await withLwcMergeRepository(repoUrl, async ({ repoPath }) => {
        gitPins = await collectLwcSessionGitPins(
            repoPath,
            sourceBranch,
            destinationBranch
        );
    });

    const session = createSessionRecord({
        comparisonId: owner.comparisonId,
        deploymentPlanId: owner.deploymentPlanId,
        ownerVerifiedOrgId: owner.verifiedOwnerOrgId,
        repoUrl,
        sourceBranch,
        destinationBranch,
        gitPins,
        bundles
    });

    return toPublicLwcMergeSession(session, {
        expiresAt: new Date(
            computeSessionExpiryMs(session)
        ).toISOString()
    });
}

async function previewLwcMergeSession(lwcMergeSessionId, body = {}) {
    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedMutableSession(
            lwcMergeSessionId,
            body
        );

        let nextBundles = session.bundles;
        let previewIdentity = null;
        let totalFiles = 0;

        await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
            await assertBranchPinsMatchSession(repoPath, session);

            nextBundles = [];

            for (const bundle of session.bundles) {
                const materialized = await materializeBundlePreview(
                    repoPath,
                    bundle,
                    session.gitPins
                );
                totalFiles += materialized.inventory.files.length;
                nextBundles.push(materialized);
            }
        });

        if (totalFiles > DEFAULT_MAX_FILES_PER_SESSION) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
                'Session file count exceeds configured limit.'
            );
        }

        clearApprovalsForBundles(nextBundles);
        assertSessionRetainedWithinLimit(nextBundles);

        previewIdentity = derivePreviewIdentity(nextBundles);
        const readiness = computeSessionReadiness(nextBundles, previewIdentity);
        const status = deriveSessionStatus(readiness);
        const revisionAtStart = session.revision;

        const updated = updateSession(lwcMergeSessionId, {
            bundles: nextBundles,
            previewIdentity,
            status,
            revision: revisionAtStart + 1
        });

        return toPublicLwcMergeSession(updated, {
            readiness,
            expiresAt: new Date(computeSessionExpiryMs(updated)).toISOString()
        });
    });
}

function findBundle(session, bundleIdentity) {
    const bundle = (session.bundles || []).find(
        (entry) => entry.bundleIdentity === bundleIdentity
    );

    if (!bundle) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.UNKNOWN_BUNDLE,
            `Unknown bundle identity: ${bundleIdentity}.`
        );
    }

    return bundle;
}

function findBundleFile(bundle, relativePath) {
    const normalizedPath = normalizePosixPath(relativePath);
    const file = bundle.preview?.files?.find(
        (entry) => entry.relativePath === normalizedPath
    );

    if (!file) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.UNKNOWN_FILE,
            `Unknown file path: ${normalizedPath}.`
        );
    }

    const inventoryFile = bundle.inventory.files.find(
        (entry) => entry.relativePath === normalizedPath
    );

    return { file, inventoryFile };
}

function validateResolutionTargets(session, fileChoices, declarationChoices) {
    for (const choice of fileChoices) {
        const bundle = findBundle(session, choice.bundleIdentity || choice.bundle);
        findBundleFile(bundle, choice.relativePath);
    }

    for (const choice of declarationChoices) {
        const bundle = findBundle(session, choice.bundleIdentity || choice.bundle);
        findBundleFile(bundle, choice.relativePath);
    }
}

async function resolveLwcMergeSession(lwcMergeSessionId, body = {}) {
    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedMutableSession(
            lwcMergeSessionId,
            body
        );
        const expectedRevision = body.expectedRevision;
        assertExpectedRevision(session, expectedRevision);

        if (!session.previewIdentity || !session.bundles?.[0]?.preview) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'Preview must be built before resolving conflicts.'
            );
        }

        const fileChoices = body.fileChoices || body.fileResolutions || [];
        const declarationChoices = body.declarationChoices || [];

        if (!fileChoices.length && !declarationChoices.length) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'At least one file or declaration choice is required.'
            );
        }

        validateResolutionTargets(session, fileChoices, declarationChoices);

        const bundles = cloneBundlesForMutation(session.bundles);

    await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        await assertBranchPinsMatchSession(repoPath, session);
        const contentCache = new Map();

        for (const choice of fileChoices) {
            const bundle = findBundle(
                { bundles },
                choice.bundleIdentity || choice.bundle
            );
            const { file, inventoryFile } = findBundleFile(
                bundle,
                choice.relativePath
            );

            const { proposedBytes } = await applyBranchFileResolution({
                repoPath,
                fileInventory: inventoryFile,
                fileResult: file,
                choice: choice.strategy || choice.choice,
                contentCache
            });

            if (proposedBytes) {
                assertArtifactWithinLimit(proposedBytes, file.relativePath);
                bundle.proposedByteStore.set(file.relativePath, proposedBytes);
            } else {
                bundle.proposedByteStore.delete(file.relativePath);
            }

            if (bundle.declarationResolutionLogByPath) {
                delete bundle.declarationResolutionLogByPath[file.relativePath];
            }

            delete file.declarationResolutionLog;
        }

        const declarationChoicesByFile = new Map();

        const declarationGroupDelimiter = '\u0001';

        for (const choice of declarationChoices) {
            const bundleIdentity = choice.bundleIdentity || choice.bundle;
            const relativePath = normalizePosixPath(choice.relativePath);
            const groupKey = `${bundleIdentity}${declarationGroupDelimiter}${relativePath}`;

            if (!declarationChoicesByFile.has(groupKey)) {
                declarationChoicesByFile.set(groupKey, []);
            }

            declarationChoicesByFile.get(groupKey).push(choice);
        }

        for (const [groupKey, groupedChoices] of declarationChoicesByFile) {
            const [bundleIdentity, relativePath] = groupKey.split(
                declarationGroupDelimiter
            );

            const bundle = findBundle({ bundles }, bundleIdentity);
            const { file, inventoryFile } = findBundleFile(bundle, relativePath);

            if (!file.methodMergePreviewBaseline) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.INVALID_RESOLUTION,
                    'Declaration resolution requires a method merge preview baseline.'
                );
            }

            const log =
                bundle.declarationResolutionLogByPath[file.relativePath] || [];

            for (const choice of groupedChoices) {
                const declarationId = String(choice.declarationId || '').trim();
                const strategy = String(choice.strategy || '').trim().toUpperCase();

                if (
                    log.some(
                        (entry) =>
                            entry.declarationId === declarationId &&
                            entry.strategy !== strategy
                    )
                ) {
                    throw new LwcMergeSessionError(
                        LWC_MERGE_ERROR.INVALID_RESOLUTION,
                        `Contradictory declaration resolution for ${declarationId}.`
                    );
                }

                if (!log.some((entry) => entry.declarationId === declarationId)) {
                    log.push({ declarationId, strategy });
                }
            }

            bundle.declarationResolutionLogByPath[file.relativePath] = log;
            file.declarationResolutionLog = log;

            const batchResult = await applyDeclarationResolutionBatch({
                repoPath,
                fileInventory: inventoryFile,
                fileResult: file,
                declarationChoices: log.map((entry) => ({
                    declarationId: entry.declarationId,
                    strategy: entry.strategy
                })),
                contentCache
            });

            if (batchResult.proposedBytes) {
                assertArtifactWithinLimit(
                    batchResult.proposedBytes,
                    file.relativePath
                );
                bundle.proposedByteStore.set(
                    file.relativePath,
                    batchResult.proposedBytes
                );
            } else if (!canExposeProposedBytes(file)) {
                bundle.proposedByteStore.delete(file.relativePath);
            }
        }
    });

        clearApprovalsForBundles(bundles);
        assertSessionRetainedWithinLimit(bundles);

        const readiness = computeSessionReadiness(
            bundles,
            session.previewIdentity
        );
        const status = deriveSessionStatus(readiness);

        const updated = commitSessionRevision(lwcMergeSessionId, expectedRevision, {
            bundles,
            status
        });

        return toPublicLwcMergeSession(updated, {
            readiness,
            expiresAt: new Date(computeSessionExpiryMs(updated)).toISOString()
        });
    });
}

async function approveLwcMergeSession(lwcMergeSessionId, body = {}) {
    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedMutableSession(
            lwcMergeSessionId,
            body
        );
        const expectedRevision = body.expectedRevision;
        assertExpectedRevision(session, expectedRevision);

        if (!session.previewIdentity) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'Preview must be built before applying approvals.'
            );
        }

        const scopeApprovals = body.scopeApprovals || [];
        const deletionApprovals = body.deletionApprovals || [];

        if (!scopeApprovals.length && !deletionApprovals.length) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'At least one scope or deletion approval is required.'
            );
        }

        const bundles = cloneBundlesForMutation(session.bundles);

        for (const approval of scopeApprovals) {
            const bundle = findBundle({ bundles }, approval.bundleIdentity);
            bundle.scopeApprovals = applyScopeApproval(
                bundle,
                approval,
                session.previewIdentity
            );
        }

        for (const approval of deletionApprovals) {
            const bundle = findBundle({ bundles }, approval.bundleIdentity);
            bundle.deletionApprovals = applyDeletionApproval(
                bundle,
                approval,
                session.previewIdentity
            );
        }

        const readiness = computeSessionReadiness(
            bundles,
            session.previewIdentity
        );
        const status = deriveSessionStatus(readiness);

        const updated = commitSessionRevision(lwcMergeSessionId, expectedRevision, {
            bundles,
            status
        });

        return toPublicLwcMergeSession(updated, {
            readiness,
            expiresAt: new Date(computeSessionExpiryMs(updated)).toISOString()
        });
    });
}

async function sealLwcMergeSession(lwcMergeSessionId, body = {}) {
    const readable = await requireAuthorizedReadableSession(
        lwcMergeSessionId,
        body
    );

    if (readable.status === SESSION_STATUS.SEALED && readable.manifest) {
        return {
            success: true,
            lwcMergeSessionId: readable.lwcMergeSessionId,
            status: readable.status,
            revision: readable.revision,
            manifest: getDefensiveManifestCopy(readable.manifest),
            idempotent: true,
            expiresAt: new Date(computeSessionExpiryMs(readable)).toISOString()
        };
    }

    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedMutableSession(
            lwcMergeSessionId,
            body
        );
        const expectedRevision = body.expectedRevision;
        assertExpectedRevision(session, expectedRevision);

        if (!session.previewIdentity) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'Preview must be built before sealing.'
            );
        }

        await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
            await assertBranchPinsMatchSession(repoPath, session);
        });

        const { manifest, sealedArtifacts } = buildLwcMergeManifest(session);
        const immutableArtifacts = cloneSealedArtifactsMap(sealedArtifacts);
        const immutableManifest = getDefensiveManifestCopy(manifest);

        const sealed = commitSessionRevision(lwcMergeSessionId, expectedRevision, {
            status: SESSION_STATUS.SEALED,
            sealedAt: new Date().toISOString(),
            manifest: immutableManifest,
            sealedArtifacts: immutableArtifacts
        });

        return {
            success: true,
            lwcMergeSessionId: sealed.lwcMergeSessionId,
            status: sealed.status,
            revision: sealed.revision,
            manifest: getDefensiveManifestCopy(sealed.manifest),
            expiresAt: new Date(computeSessionExpiryMs(sealed)).toISOString()
        };
    });
}

function findManifestArtifactEntry(session, artifactId) {
    for (const bundle of session.manifest?.bundles || []) {
        const match = (bundle.files || []).find(
            (entry) => entry.artifactId === artifactId
        );

        if (match) {
            return match;
        }
    }

    return null;
}

async function decorateLwcSessionReadResponse(lwcMergeSessionId, session, body, payload) {
    const expiresAt = new Date(computeSessionExpiryMs(session)).toISOString();
    const response = {
        ...payload,
        publicationRecovery: buildLwcPublicationRecovery(session, {
            sessionExpiresAt: expiresAt,
            verifiedOwnerOrgId: session.ownerVerifiedOrgId || null
        })
    };

    const confirmationRequest =
        body.gitOperationConfirmation?.requested === true
            ? body.gitOperationConfirmation
            : body.recoveryVerification?.requested === true
              ? body.recoveryVerification
              : null;

    if (confirmationRequest) {
        const verification = await performLwcReadOnlyVerification(
            session,
            confirmationRequest
        );

        response.gitOperationConfirmationResult =
            verification.recoveryVerificationResult;
        response.recoveryVerificationResult =
            verification.recoveryVerificationResult;

        if (
            confirmationRequest.persistSnapshot === true &&
            verification.verifiedPublicationPreview
        ) {
            const updated = persistLwcVerificationSnapshot(
                lwcMergeSessionId,
                session,
                confirmationRequest.expectedRevision,
                verification.verifiedPublicationPreview
            );

            response.revision = updated.revision;
            response.publicationRecovery = buildLwcPublicationRecovery(updated, {
                sessionExpiresAt: new Date(computeSessionExpiryMs(updated)).toISOString(),
                verifiedOwnerOrgId: updated.ownerVerifiedOrgId || null
            });
            response.recoveryVerificationResult = {
                ...response.recoveryVerificationResult,
                sessionSnapshotUpdated: true
            };
        }
    }

    if (body.publishedFileReview?.requested === true) {
        const review = await performLwcPublishedFileReview(
            session,
            body.publishedFileReview
        );
        Object.assign(response, review);
    }

    return response;
}

async function getLwcMergeSession(lwcMergeSessionId, body = {}) {
    const session = await requireAuthorizedReadableSession(
        lwcMergeSessionId,
        body
    );
    if (!body.contentRequest) {
        const readiness = session.previewIdentity
            ? computeSessionReadiness(session.bundles, session.previewIdentity)
            : null;

        const payload = toPublicLwcMergeSession(session, {
            readiness,
            includeManifest: session.status === SESSION_STATUS.SEALED,
            includeGitWorkspaceStatus: true,
            expiresAt: new Date(computeSessionExpiryMs(session)).toISOString()
        });

        return decorateLwcSessionReadResponse(
            lwcMergeSessionId,
            session,
            body,
            payload
        );
    }

    const contentRequest = validateContentRequest(body.contentRequest);
    assertExpectedRevision(session, contentRequest.expectedRevision);
    const revisionBeforeRead = session.revision;

    if (!session.bundles?.length || !session.bundles[0]?.preview) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Preview must be built before retrieving file content.'
        );
    }

    const bundle = findBundle(session, contentRequest.bundleId);
    const { file, inventoryFile } = findBundleFile(
        bundle,
        contentRequest.relativePath
    );

    const historicalInspection = isEligibleForHistoricalContentInspection(session);
    let fileContentPreview;

    await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        if (!historicalInspection) {
            await assertBranchPinsMatchSession(repoPath, session);
        }

        fileContentPreview = await buildSelectedFileContentPreview({
            session,
            bundle,
            relativePath: contentRequest.relativePath,
            filePreview: file,
            inventoryFile,
            repoPath,
            historicalInspection
        });
    });

    const sessionAfter = getSession(lwcMergeSessionId);

    if (
        !sessionAfter ||
        sessionAfter.revision !== revisionBeforeRead ||
        sessionAfter.revision !== contentRequest.expectedRevision
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.STALE_REVISION,
            'Session changed during content inspection.',
            {
                expectedRevision: contentRequest.expectedRevision,
                currentRevision: sessionAfter?.revision
            }
        );
    }

    const readiness = sessionAfter.previewIdentity
        ? computeSessionReadiness(sessionAfter.bundles, sessionAfter.previewIdentity)
        : null;

    const boundedSession = toPublicLwcMergeSession(sessionAfter, {
        readiness,
        includeManifest: sessionAfter.status === SESSION_STATUS.SEALED,
        expiresAt: new Date(computeSessionExpiryMs(sessionAfter)).toISOString(),
        boundedContentRead: true,
        contentReadFocusPath: contentRequest.relativePath,
        fileContentPreview
    });

    return decorateLwcSessionReadResponse(lwcMergeSessionId, sessionAfter, body, {
        ...boundedSession,
        fileContentPreview
    });
}

async function getLwcMergeManifest(lwcMergeSessionId, body = {}) {
    const session = await requireAuthorizedReadableSession(
        lwcMergeSessionId,
        body
    );

    if (session.status !== SESSION_STATUS.SEALED || !session.manifest) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Manifest is available only for sealed sessions.'
        );
    }

    return {
        success: true,
        lwcMergeSessionId: session.lwcMergeSessionId,
        manifest: getDefensiveManifestCopy(session.manifest)
    };
}

function buildPublicationRecord(session, publishResult) {
    return defensiveCopyPublication({
        publicationId: publishResult.publicationId,
        lwcMergeSessionId: session.lwcMergeSessionId,
        repository: {
            repoUrl: session.repoUrl,
            sourceBranch: session.sourceBranch,
            destinationBranch: session.destinationBranch
        },
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        manifestDigest: publishResult.manifestDigest,
        prePublishSourceHeadSha: publishResult.prePublishSourceHeadSha,
        prePublishDestinationHeadSha: publishResult.prePublishDestinationHeadSha,
        publishedCommitSha: publishResult.publishedCommitSha,
        publishState: publishResult.publishState,
        publishedAt: publishResult.publishedAt,
        changedPaths: [...(publishResult.changedPaths || [])],
        pathInventory: publishResult.pathInventory
            ? defensiveCopyPublication(publishResult.pathInventory)
            : [],
        attemptEvidence: defensiveCopyPublication(publishResult.attemptEvidence),
        reconciliation: defensiveCopyPublication(publishResult.reconciliation),
        currentPathsVerified: publishResult.currentPathsVerified === true,
        observedRemoteHeadSha:
            publishResult.observedRemoteHeadSha ||
            publishResult.reconciliation?.observedRemoteHeadSha ||
            null,
        verificationScope: publishResult.verificationScope || 'fresh_remote_observation',
        freshRemoteVerification:
            publishResult.freshRemoteVerification !== false &&
            (publishResult.verificationScope || 'fresh_remote_observation') !==
                'historical_stored_evidence' &&
            (publishResult.verificationScope || 'fresh_remote_observation') !==
                'post_attempt_reconciliation',
        publishOperationId:
            session.publication?.publishOperationId ||
            publishResult.attemptEvidence?.operationId ||
            null,
        publishSalesforceIntentId:
            session.publication?.publishSalesforceIntentId || null,
        revertSalesforceIntentId:
            session.publication?.revertSalesforceIntentId || null,
        publishOperationAttempt:
            session.publication?.publishOperationAttempt || null,
        revertOperationAttempt:
            session.publication?.revertOperationAttempt || null,
        remotePathDrift: [...(publishResult.remotePathDrift || [])],
        destinationPinDrift: publishResult.destinationPinDrift
            ? { ...publishResult.destinationPinDrift }
            : null,
        revertState: session.publication?.revertState || LWC_REVERT_STATE.NOT_REVERTED,
        revertCommitSha: session.publication?.revertCommitSha || null,
        revertedAt: session.publication?.revertedAt || null,
        publishInProgress: false
    });
}

function mapPublishFailureState(error) {
    if (!error || !(error instanceof LwcMergeSessionError)) {
        return LWC_PUBLISH_STATE.PUBLISH_FAILED;
    }

    if (error.code === LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN) {
        return LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN;
    }

    if (
        error.code === LWC_MERGE_ERROR.PUBLISH_CURRENT_PATHS_UNVERIFIED ||
        error.code === LWC_MERGE_ERROR.PUBLISH_DESTINATION_DRIFT_AFTER_SUCCESS
    ) {
        return LWC_PUBLISH_STATE.PUBLISHED;
    }

    return LWC_PUBLISH_STATE.PUBLISH_FAILED;
}

function mapRevertFailureState(error) {
    if (!error || !(error instanceof LwcMergeSessionError)) {
        return LWC_REVERT_STATE.REVERT_FAILED;
    }

    if (error.code === LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN) {
        return LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN;
    }

    if (error.code === LWC_MERGE_ERROR.REVERT_CURRENT_PATHS_UNVERIFIED) {
        return LWC_REVERT_STATE.REVERTED;
    }

    return LWC_REVERT_STATE.REVERT_FAILED;
}

async function publishLwcMergeSession(lwcMergeSessionId, body = {}) {
    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedReadableSession(
            lwcMergeSessionId,
            body
        );
        const expectedRevision = body.expectedRevision;

        assertExpectedRevision(session, expectedRevision);
        assertSealedSessionEligible(session, body);

        if (
            [LWC_PUBLISH_STATE.PUBLISHED, LWC_PUBLISH_STATE.NO_CHANGES].includes(
                session.publication?.publishState
            )
        ) {
            const historical = defensiveCopyPublication(session.publication);

            return {
                success: true,
                lwcMergeSessionId,
                publication: {
                    ...historical,
                    freshRemoteVerification: false,
                    verificationScope: 'historical_stored_evidence'
                },
                gitWorkspaceStatus: buildLwcGitWorkspaceStatus(session, {
                    idempotent: true
                }),
                revision: session.revision,
                idempotent: true
            };
        }

        assertLwcRepositoryWriteAuthorized({ session });

        return withGitMutationCoordination(session, async () => {
            const publishOperationId = generateOperationId('lwc_pub_op');
            const salesforceIntentId = parseLwcSalesforceIntentId(body);
            const salesforceIntentIndex = resolveSalesforceIntentIndex(
                session,
                salesforceIntentId,
                publishOperationId
            );
            const publishOperationAttempt =
                (session.publication?.publishOperationAttempt || 0) + 1;

            updateSession(lwcMergeSessionId, {
                salesforceIntentIndex,
                publication: defensiveCopyPublication({
                    ...(session.publication || {}),
                    publishState: LWC_PUBLISH_STATE.PUBLISHING,
                    publishInProgress: true,
                    publishOperationId,
                    publishSalesforceIntentId: salesforceIntentId,
                    publishOperationAttempt
                })
            });

            const patched = getSession(lwcMergeSessionId);

            try {
                const publishResult = await withLwcMergeRepository(
                    patched.repoUrl,
                    async ({ repoPath }) =>
                        publishLwcMergeInRepo(patched, {
                            repoPath,
                            admittedOperationId:
                                patched.publication?.publishOperationId || null
                        })
                );

                const publication = buildPublicationRecord(patched, publishResult);
                const updated = updateSession(lwcMergeSessionId, {
                    publication,
                    revision: expectedRevision + 1
                });

                return {
                    success: true,
                    lwcMergeSessionId,
                    publication: defensiveCopyPublication(updated.publication),
                    gitWorkspaceStatus: buildLwcGitWorkspaceStatus(updated, {
                        idempotent: Boolean(publishResult.idempotent)
                    }),
                    revision: updated.revision,
                    idempotent: Boolean(publishResult.idempotent)
                };
            } catch (error) {
                const current = getSession(lwcMergeSessionId);
                const publishState = mapPublishFailureState(error);
                const reconciliation =
                    error?.details?.reconciliation ||
                    current?.publication?.reconciliation ||
                    null;
                const failurePublication = defensiveCopyPublication({
                    ...(current?.publication || {}),
                    publishState,
                    publishInProgress: false,
                    publishOperationId:
                        current?.publication?.publishOperationId || null,
                    publishedCommitSha:
                        error?.details?.publishedCommitSha ||
                        current?.publication?.publishedCommitSha ||
                        null,
                    pathInventory:
                        error?.details?.pathInventory ||
                        current?.publication?.pathInventory ||
                        [],
                    attemptEvidence:
                        error?.details?.attemptEvidence ||
                        current?.publication?.attemptEvidence ||
                        null,
                    reconciliation,
                    currentPathsVerified: reconciliation?.currentPathsVerified === true,
                    observedRemoteHeadSha:
                        reconciliation?.observedRemoteHeadSha || null,
                    remotePathDrift: [...(reconciliation?.driftedPaths || [])],
                    destinationPinDrift:
                        error?.details?.destinationPinDrift ||
                        reconciliation?.destinationPinDrift ||
                        current?.publication?.destinationPinDrift ||
                        null,
                    freshRemoteVerification: false,
                    verificationScope: 'post_attempt_reconciliation'
                });

                updateSession(lwcMergeSessionId, {
                    publication: failurePublication,
                    revision: expectedRevision + 1
                });
                throw error;
            }
        });
    });
}

async function revertLwcMergePublication(lwcMergeSessionId, body = {}) {
    return withSessionMutationGuard(lwcMergeSessionId, async () => {
        const session = await requireAuthorizedReadableSession(
            lwcMergeSessionId,
            body
        );
        const expectedRevision = body.expectedRevision;

        assertExpectedRevision(session, expectedRevision);

        if (session.publication?.revertState === LWC_REVERT_STATE.REVERTED) {
            const historical = defensiveCopyPublication(session.publication);

            return {
                success: true,
                lwcMergeSessionId,
                publication: {
                    ...historical,
                    freshRemoteVerification: false,
                    revertFreshRemoteVerification: false,
                    verificationScope: 'historical_stored_evidence'
                },
                gitWorkspaceStatus: buildLwcGitWorkspaceStatus(session, {
                    idempotent: true
                }),
                revision: session.revision,
                idempotent: true
            };
        }

        assertRevertEligible(session);
        assertRevertAdmissionEligibility(session);
        assertLwcRepositoryWriteAuthorized({ session });

        return withGitMutationCoordination(session, async () => {
            const revertOperationId = generateOperationId('lwc_rev_op');
            const salesforceIntentId = parseLwcSalesforceIntentId(body);
            const salesforceIntentIndex = resolveSalesforceIntentIndex(
                session,
                salesforceIntentId,
                revertOperationId
            );
            const revertOperationAttempt =
                (session.publication?.revertOperationAttempt || 0) + 1;

            updateSession(lwcMergeSessionId, {
                salesforceIntentIndex,
                publication: defensiveCopyPublication({
                    ...(session.publication || {}),
                    revertState: LWC_REVERT_STATE.REVERTING,
                    revertOperationId,
                    revertSalesforceIntentId: salesforceIntentId,
                    revertOperationAttempt
                })
            });

            const patched = getSession(lwcMergeSessionId);

            try {
                const revertResult = await withLwcMergeRepository(
                    patched.repoUrl,
                    async ({ repoPath }) =>
                        revertLwcMergeInRepo(patched, {
                            repoPath,
                            admittedOperationId:
                                patched.publication?.revertOperationId || null
                        })
                );

                const revertReconciliation = revertResult.revertReconciliation
                    ? defensiveCopyPublication(revertResult.revertReconciliation)
                    : null;
                const revertFreshRemoteVerification =
                    revertResult.freshRemoteVerification === true &&
                    revertResult.verificationScope !== 'historical_stored_evidence';
                const revertObservedRemoteHeadSha = revertFreshRemoteVerification
                    ? revertResult.observedRemoteHeadSha ||
                      revertReconciliation?.observedRemoteHeadSha ||
                      null
                    : null;
                const revertVerificationScope = revertFreshRemoteVerification
                    ? revertResult.verificationScope || 'fresh_remote_observation'
                    : revertResult.verificationScope ||
                      'historical_stored_evidence';

                const publication = defensiveCopyPublication({
                    ...patched.publication,
                    revertState: revertResult.revertState,
                    revertCommitSha: revertResult.revertCommitSha ?? null,
                    revertedAt: revertResult.revertedAt,
                    revertNoGitCommit: revertResult.noGitCommit === true,
                    revertAttemptEvidence: revertResult.attemptEvidence
                        ? defensiveCopyPublication(revertResult.attemptEvidence)
                        : patched.publication?.revertAttemptEvidence || null,
                    revertReconciliation,
                    revertObservedRemoteHeadSha,
                    revertFreshRemoteVerification,
                    revertCurrentPathsVerified:
                        revertResult.currentPathsVerified === true ||
                        revertReconciliation?.currentPathsVerified === true,
                    revertOperationId:
                        patched.publication?.revertOperationId || null,
                    freshRemoteVerification: revertFreshRemoteVerification,
                    verificationScope: revertVerificationScope,
                    publishInProgress: false
                });

                const updated = updateSession(lwcMergeSessionId, {
                    publication,
                    revision: expectedRevision + 1
                });

                return {
                    success: true,
                    lwcMergeSessionId,
                    publication: defensiveCopyPublication(updated.publication),
                    gitWorkspaceStatus: buildLwcGitWorkspaceStatus(updated, {
                        idempotent: Boolean(revertResult.idempotent)
                    }),
                    revision: updated.revision,
                    idempotent: Boolean(revertResult.idempotent)
                };
            } catch (error) {
                const current = getSession(lwcMergeSessionId);
                const revertState = mapRevertFailureState(error);

                const reconciliation =
                    error?.details?.reconciliation ||
                    current?.publication?.revertReconciliation ||
                    null;

                updateSession(lwcMergeSessionId, {
                    publication: defensiveCopyPublication({
                        ...(current?.publication || {}),
                        revertState,
                        publishInProgress: false,
                        revertOperationId:
                            current?.publication?.revertOperationId || null,
                        revertAttemptEvidence:
                            error?.details?.attemptEvidence ||
                            current?.publication?.revertAttemptEvidence ||
                            null,
                        revertReconciliation: reconciliation,
                        revertCommitSha:
                            error?.details?.revertCommitSha ||
                            current?.publication?.revertCommitSha ||
                            null,
                        freshRemoteVerification: false,
                        revertFreshRemoteVerification: false,
                        revertObservedRemoteHeadSha: null,
                        verificationScope: 'post_attempt_reconciliation'
                    }),
                    revision: expectedRevision + 1
                });
                throw error;
            }
        });
    });
}

async function getLwcMergeArtifact(lwcMergeSessionId, artifactId, body = {}) {
    const session = await requireAuthorizedReadableSession(
        lwcMergeSessionId,
        body
    );

    if (session.status !== SESSION_STATUS.SEALED) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Artifacts are available only for sealed sessions.'
        );
    }

    const store = session.sealedArtifacts;

    if (!store || !store.has(artifactId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
            'Artifact was not found for this sealed session.'
        );
    }

    const manifestEntry = findManifestArtifactEntry(session, artifactId);

    if (!manifestEntry) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
            'Artifact is not listed in the sealed manifest.'
        );
    }

    const bytes = Buffer.from(store.get(artifactId));
    const sha256 = sha256Buffer(bytes);

    if (
        manifestEntry.finalArtifactSha256 &&
        sha256 !== manifestEntry.finalArtifactSha256
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Stored artifact bytes do not match sealed manifest hash.'
        );
    }

    if (
        Number.isFinite(manifestEntry.finalArtifactByteLength) &&
        bytes.length !== manifestEntry.finalArtifactByteLength
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Stored artifact bytes do not match sealed manifest byte length.'
        );
    }

    return {
        success: true,
        artifactId,
        sha256,
        byteLength: bytes.length,
        contentBase64: Buffer.from(bytes).toString('base64')
    };
}

module.exports = {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    getLwcMergeSession,
    getLwcMergeManifest,
    getLwcMergeArtifact,
    publishLwcMergeSession,
    revertLwcMergePublication,
    FILE_RESOLUTION_STRATEGY
};