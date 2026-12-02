'use strict';

const crypto = require('crypto');
const {
    readBlobBytesById,
    verifyBufferMatchesInventorySnapshot,
    classifyContentKind,
    sha256Buffer
} = require('./lwcMergeInventory.service');
const {
    loadRefContent,
    applyPostResolutionMetadata,
    buildResultMetadata,
    RESOLUTION_STATUS,
    RESOLUTION_STRATEGY,
    canExposeProposedBytes
} = require('./lwcMergeFile.service');
const {
    applyJavaScriptDeclarationResolutions,
    METHOD_RESOLUTION_STRATEGY,
    DECLARATION_STATUS,
    LwcMergeJavaScriptMethodError
} = require('./lwcMergeJavaScriptMethod.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

const FILE_RESOLUTION_STRATEGY = Object.freeze({
    ACCEPT_SOURCE: 'ACCEPT_SOURCE',
    ACCEPT_DESTINATION: 'ACCEPT_DESTINATION'
});

function approvalFingerprint(bundleIdentity, relativePath, previewRevision, artifactSha256) {
    return crypto
        .createHash('sha256')
        .update(
            [
                bundleIdentity,
                relativePath,
                String(previewRevision),
                artifactSha256 || 'null'
            ].join('|')
        )
        .digest('hex');
}

function declarationApprovalFingerprint(bundleIdentity, relativePath, declarationId, previewRevision) {
    return crypto
        .createHash('sha256')
        .update(
            [
                bundleIdentity,
                relativePath,
                declarationId,
                String(previewRevision)
            ].join('|')
        )
        .digest('hex');
}

function normalizeFileChoice(choice) {
  const normalized = String(choice || '').trim().toUpperCase();

  if (
      normalized === FILE_RESOLUTION_STRATEGY.ACCEPT_SOURCE ||
      normalized === FILE_RESOLUTION_STRATEGY.ACCEPT_DESTINATION
  ) {
      return normalized;
  }

  return null;
}

async function loadBranchSides(repoPath, fileInventory, contentCache) {
    const [sourceLoaded, destinationLoaded] = await Promise.all([
        loadRefContent(repoPath, fileInventory.source, contentCache),
        loadRefContent(repoPath, fileInventory.destination, contentCache)
    ]);

    return { sourceLoaded, destinationLoaded };
}

async function applyBranchFileResolution({
    repoPath,
    fileInventory,
    fileResult,
    choice,
    contentCache
}) {
    const normalizedChoice = normalizeFileChoice(choice);

    if (!normalizedChoice) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_RESOLUTION,
            'File resolution requires ACCEPT_SOURCE or ACCEPT_DESTINATION.'
        );
    }

    const snapshot =
        normalizedChoice === FILE_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            ? fileInventory.source
            : fileInventory.destination;
    const strategy =
        normalizedChoice === FILE_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            ? RESOLUTION_STRATEGY.SOURCE_BYTES
            : RESOLUTION_STRATEGY.DESTINATION_BYTES;

    let proposedBytes = null;

    if (!snapshot.exists) {
        fileResult.proposedExists = false;
        fileResult.proposedBytes = null;
        fileResult.result = null;
        fileResult.proposedMode = null;
        fileResult.resolutionStatus = RESOLUTION_STATUS.DELETION_PENDING;
        fileResult.resolutionStrategy = RESOLUTION_STRATEGY.PROPOSED_ABSENCE;
        fileResult.requiresDeletionConfirmation = true;
        fileResult.conflict = null;
        delete fileResult.methodMergePreview;
    } else {
        proposedBytes = await readBlobBytesById(repoPath, snapshot.blobId);
        verifyBufferMatchesInventorySnapshot(proposedBytes, snapshot);
        const contentKind = classifyContentKind(proposedBytes);
        const mode = snapshot.mode || '100644';

        fileResult.proposedExists = true;
        fileResult.proposedMode = mode;
        fileResult.result = buildResultMetadata(proposedBytes, mode, contentKind);
        fileResult.resolutionStatus = RESOLUTION_STATUS.AUTO_RESOLVED;
        fileResult.resolutionStrategy = strategy;
        fileResult.requiresDeletionConfirmation = false;
        fileResult.conflict = null;
        delete fileResult.methodMergePreview;
    }

    const { sourceLoaded, destinationLoaded } = await loadBranchSides(
        repoPath,
        fileInventory,
        contentCache
    );

    applyPostResolutionMetadata(fileResult, sourceLoaded, destinationLoaded);

    return {
        proposedBytes: canExposeProposedBytes(fileResult) ? proposedBytes : null
    };
}

function mapDeclarationStrategy(strategy) {
    const normalized = String(strategy || '').trim().toUpperCase();

    if (normalized === 'ACCEPT_SOURCE') {
        return METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE;
    }

    if (normalized === 'ACCEPT_DESTINATION') {
        return METHOD_RESOLUTION_STRATEGY.ACCEPT_DESTINATION;
    }

    return null;
}

async function applyDeclarationResolutionBatch({
    repoPath,
    fileInventory,
    fileResult,
    declarationChoices,
    contentCache
}) {
    if (!fileResult.methodMergePreview) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_RESOLUTION,
            'Declaration resolution requested for a file without method merge preview.'
        );
    }

    const resolutions = [];
    const seenDeclarationIds = new Set();

    for (const entry of declarationChoices || []) {
        const declarationId = String(entry.declarationId || '').trim();

        if (!declarationId) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_RESOLUTION,
                'declarationId is required for declaration resolution.'
            );
        }

        if (seenDeclarationIds.has(declarationId)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_RESOLUTION,
                `Duplicate declaration resolution for ${declarationId}.`,
                { declarationId }
            );
        }

        seenDeclarationIds.add(declarationId);

        const strategy = mapDeclarationStrategy(entry.strategy);

        if (!strategy) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_RESOLUTION,
                'Declaration strategy must be ACCEPT_SOURCE or ACCEPT_DESTINATION.',
                { declarationId }
            );
        }

        resolutions.push({ declarationId, strategy });
    }

    const previewBaseline =
        fileResult.methodMergePreviewBaseline || fileResult.methodMergePreview;

    let mergedPreview;

    try {
        mergedPreview = applyJavaScriptDeclarationResolutions(
            JSON.parse(JSON.stringify(previewBaseline)),
            resolutions
        );
    } catch (error) {
        if (error instanceof LwcMergeJavaScriptMethodError) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_RESOLUTION,
                error.message,
                {
                    methodErrorCode: error.code,
                    ...(error.details || {})
                }
            );
        }

        throw error;
    }

    fileResult.methodMergePreview = mergedPreview;

    if (!mergedPreview.fullyResolved || !mergedPreview.composedContent) {
        fileResult.resolutionStatus = RESOLUTION_STATUS.METHOD_MERGE_REQUIRED;
        fileResult.resolutionStrategy = RESOLUTION_STRATEGY.JAVASCRIPT_METHOD_MERGE;
        fileResult.proposedExists = false;
        fileResult.proposedBytes = null;
        fileResult.result = null;
        fileResult.proposedMode = null;
        fileResult.requiresDeletionConfirmation =
            (mergedPreview.deletionPendingCount || 0) > 0;
    } else {
        const buffer = Buffer.from(mergedPreview.composedContent, 'utf8');
        const mode =
            fileResult.proposedMode ||
            fileInventory.source.mode ||
            fileInventory.destination.mode ||
            '100644';
        const contentKind = classifyContentKind(buffer);

        fileResult.proposedExists = true;
        fileResult.proposedMode = mode;
        fileResult.result = buildResultMetadata(buffer, mode, contentKind);
        fileResult.resolutionStatus = RESOLUTION_STATUS.AUTO_RESOLVED;
        fileResult.resolutionStrategy = RESOLUTION_STRATEGY.JAVASCRIPT_METHOD_MERGE;
        fileResult.requiresDeletionConfirmation = false;
        fileResult.conflict = null;

        const { sourceLoaded, destinationLoaded } = await loadBranchSides(
            repoPath,
            fileInventory,
            contentCache
        );
        applyPostResolutionMetadata(fileResult, sourceLoaded, destinationLoaded);

        return {
            proposedBytes: buffer
        };
    }

    const { sourceLoaded, destinationLoaded } = await loadBranchSides(
        repoPath,
        fileInventory,
        contentCache
    );
    applyPostResolutionMetadata(fileResult, sourceLoaded, destinationLoaded);

    return { proposedBytes: null };
}

function detectMeaningfulDeclarationDeletions(methodPreview) {
    const approvals = [];

    if (!methodPreview?.declarations) {
        return approvals;
    }

    for (const entry of methodPreview.declarations) {
        const executableRemoval =
            entry.status === DECLARATION_STATUS.DELETION_PENDING ||
            (entry.status === DECLARATION_STATUS.AUTO_RESOLVED &&
                entry.included === false &&
                entry.kind !== 'SOURCE_GAP') ||
            (entry.status === DECLARATION_STATUS.RESOLVED &&
                entry.included === false &&
                entry.kind !== 'SOURCE_GAP' &&
                entry.requiresDeletionApproval === true);

        if (executableRemoval) {
            approvals.push({
                kind: 'DECLARATION_DELETION',
                declarationId: entry.declarationId,
                bundleRelativePath: null
            });
        }
    }

    return approvals;
}

function listMissingApprovals(bundleState, previewRevision) {
    const missingScope = [];
    const missingDeletion = [];

    for (const file of bundleState.preview.files || []) {
        const inventoryFile = bundleState.inventory?.files?.find(
            (entry) => entry.relativePath === file.relativePath
        );
        const artifactSha256 = file.result?.sha256 || null;
        const scopeKey = approvalFingerprint(
            bundleState.bundleIdentity,
            file.relativePath,
            previewRevision,
            artifactSha256
        );
        const hasScope = (bundleState.scopeApprovals || []).some(
            (approval) => approval.approvalKey === scopeKey
        );

        if (file.requiresScopeApproval && !hasScope) {
            missingScope.push({
                relativePath: file.relativePath,
                approvalKey: scopeKey
            });
        }

        if (file.requiresDeletionConfirmation) {
            const deletionKey = approvalFingerprint(
                bundleState.bundleIdentity,
                file.relativePath,
                previewRevision,
                'DELETE'
            );
            const hasDeletion = (bundleState.deletionApprovals || []).some(
                (approval) => approval.approvalKey === deletionKey
            );

            if (!hasDeletion) {
                missingDeletion.push({
                    relativePath: file.relativePath,
                    approvalKey: deletionKey,
                    kind: 'FILE_DELETION'
                });
            }
        }

        if (file.methodMergePreview) {
            for (const declaration of detectMeaningfulDeclarationDeletions(
                file.methodMergePreview
            )) {
                const declarationKey = declarationApprovalFingerprint(
                    bundleState.bundleIdentity,
                    file.relativePath,
                    declaration.declarationId,
                    previewRevision
                );
                const hasDeclarationApproval = (bundleState.deletionApprovals || []).some(
                    (item) => item.approvalKey === declarationKey
                );

                if (!hasDeclarationApproval) {
                    missingDeletion.push({
                        relativePath: file.relativePath,
                        declarationId: declaration.declarationId,
                        approvalKey: declarationKey,
                        kind: 'DECLARATION_DELETION'
                    });
                }
            }
        }

        if (!inventoryFile) {
            continue;
        }
    }

    if (bundleState.preview.summary?.requiresBundleRemovalReview) {
        const bundleRemovalKey = approvalFingerprint(
            bundleState.bundleIdentity,
            '__bundle_removal__',
            previewRevision,
            'BUNDLE_REMOVAL'
        );
        const hasBundleRemoval = (bundleState.deletionApprovals || []).some(
            (item) => item.approvalKey === bundleRemovalKey
        );

        if (!hasBundleRemoval) {
            missingDeletion.push({
                relativePath: null,
                approvalKey: bundleRemovalKey,
                kind: 'BUNDLE_REMOVAL'
            });
        }
    }

    return { missingScope, missingDeletion };
}

function hasUnresolvedFiles(bundleState) {
    return (bundleState.preview.files || []).some(
        (file) =>
            file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
            file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    );
}

function computeSessionReadiness(bundles, previewRevision) {
    const requirements = {
        unresolvedFiles: 0,
        missingScopeApprovals: 0,
        missingDeletionApprovals: 0,
        bundleRemovalReviews: 0,
        structuralBlockers: 0,
        orderingBlockers: 0
    };

    for (const bundle of bundles) {
        for (const file of bundle.preview?.files || []) {
            if (
                file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
                file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
            ) {
                requirements.unresolvedFiles += 1;
            }

            if (
                file.methodMergePreview?.structuralVerification?.verified === false
            ) {
                requirements.structuralBlockers += 1;
            }

            if (file.methodMergePreview?.orderingConflicts?.length) {
                requirements.orderingBlockers +=
                    file.methodMergePreview.orderingConflicts.length;
            }
        }

        const missing = listMissingApprovals(bundle, previewRevision);
        requirements.missingScopeApprovals += missing.missingScope.length;
        requirements.missingDeletionApprovals += missing.missingDeletion.length;
        requirements.bundleRemovalReviews += missing.missingDeletion.filter(
            (item) => item.kind === 'BUNDLE_REMOVAL'
        ).length;
    }

    const readyToSeal =
        requirements.unresolvedFiles === 0 &&
        requirements.missingScopeApprovals === 0 &&
        requirements.missingDeletionApprovals === 0 &&
        requirements.structuralBlockers === 0 &&
        requirements.orderingBlockers === 0;

    return { requirements, readyToSeal };
}

function applyScopeApproval(bundleState, approvalRequest, previewRevision) {
    const relativePath = String(approvalRequest.relativePath || '').trim();

    if (!relativePath) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'relativePath is required for scope approval.'
        );
    }

    const file = bundleState.preview.files.find(
        (entry) => entry.relativePath === relativePath
    );

    if (!file) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.UNKNOWN_FILE,
            `File ${relativePath} is not part of bundle preview.`
        );
    }

    if (!file.requiresScopeApproval) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            `File ${relativePath} does not require scope approval.`
        );
    }

    const approvalKey = approvalFingerprint(
        bundleState.bundleIdentity,
        relativePath,
        previewRevision,
        file.result?.sha256 || null
    );

    const approvals = [...(bundleState.scopeApprovals || [])].filter(
        (item) => item.relativePath !== relativePath
    );

    approvals.push({
        bundleIdentity: bundleState.bundleIdentity,
        relativePath,
        approvalKey,
        previewRevision,
        artifactSha256: file.result?.sha256 || null,
        approvedAt: new Date().toISOString()
    });

    return approvals;
}

function applyDeletionApproval(bundleState, approvalRequest, previewRevision) {
    const relativePath = approvalRequest.relativePath
        ? String(approvalRequest.relativePath).trim()
        : null;
    const declarationId = approvalRequest.declarationId
        ? String(approvalRequest.declarationId).trim()
        : null;
    const kind = String(approvalRequest.kind || '').trim().toUpperCase();

    let approvalKey = null;

    if (kind === 'BUNDLE_REMOVAL') {
        approvalKey = approvalFingerprint(
            bundleState.bundleIdentity,
            '__bundle_removal__',
            previewRevision,
            'BUNDLE_REMOVAL'
        );
    } else if (declarationId && relativePath) {
        approvalKey = declarationApprovalFingerprint(
            bundleState.bundleIdentity,
            relativePath,
            declarationId,
            previewRevision
        );
    } else if (relativePath) {
        approvalKey = approvalFingerprint(
            bundleState.bundleIdentity,
            relativePath,
            previewRevision,
            'DELETE'
        );
    } else {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Deletion approval requires kind or relativePath.'
        );
    }

    const approvals = [...(bundleState.deletionApprovals || [])];

    approvals.push({
        bundleIdentity: bundleState.bundleIdentity,
        relativePath,
        declarationId,
        kind: kind || (declarationId ? 'DECLARATION_DELETION' : 'FILE_DELETION'),
        approvalKey,
        previewRevision,
        approvedAt: new Date().toISOString()
    });

    return approvals;
}

function invalidateApprovalsAfterPreviewChange(bundleState, previewRevision) {
    const filterApprovals = (approvals = []) =>
        approvals.filter((item) => item.previewRevision === previewRevision);

    return {
        scopeApprovals: filterApprovals(bundleState.scopeApprovals),
        deletionApprovals: filterApprovals(bundleState.deletionApprovals)
    };
}

module.exports = {
    FILE_RESOLUTION_STRATEGY,
    applyBranchFileResolution,
    applyDeclarationResolutionBatch,
    applyScopeApproval,
    applyDeletionApproval,
    computeSessionReadiness,
    listMissingApprovals,
    hasUnresolvedFiles,
    invalidateApprovalsAfterPreviewChange,
    approvalFingerprint,
    declarationApprovalFingerprint
};