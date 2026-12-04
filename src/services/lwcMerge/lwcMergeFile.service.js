'use strict';

const {
    CHANGE_CLASSIFICATION,
    readBlobBytesById,
    verifyBufferMatchesInventorySnapshot,
    sha256Buffer,
    classifyContentKind,
    isPathInsideBundleDirectory
} = require('./lwcMergeInventory.service');
const {
    threeWayMergeText,
    hasConflictMarkers
} = require('../apexMerge/apexMergeGit.service');
const { buildLwcJavaScriptMethodPreview } = require('./lwcMergeJavaScriptMethod.service');

const MERGE_ERROR = {
    INVALID_INPUT: 'LWC_MERGE_INVALID_INPUT',
    INVENTORY_INTEGRITY: 'LWC_MERGE_INVENTORY_INTEGRITY',
    TEXT_MERGE_FAILED: 'LWC_MERGE_TEXT_MERGE_FAILED'
};

const RESOLUTION_STATUS = {
    AUTO_RESOLVED: 'AUTO_RESOLVED',
    UNRESOLVED_CONFLICT: 'UNRESOLVED_CONFLICT',
    METHOD_MERGE_REQUIRED: 'METHOD_MERGE_REQUIRED',
    DELETION_PENDING: 'DELETION_PENDING'
};

const RESOLUTION_STRATEGY = {
    SOURCE_BYTES: 'SOURCE_BYTES',
    DESTINATION_BYTES: 'DESTINATION_BYTES',
    IDENTICAL_BYTES: 'IDENTICAL_BYTES',
    THREE_WAY_TEXT: 'THREE_WAY_TEXT',
    JAVASCRIPT_METHOD_MERGE: 'JAVASCRIPT_METHOD_MERGE',
    PROPOSED_ABSENCE: 'PROPOSED_ABSENCE',
    MANUAL_REQUIRED: 'MANUAL_REQUIRED'
};

const PROPOSED_ACTION = {
    NO_CHANGE: 'NO_CHANGE',
    ADD: 'ADD',
    MODIFY: 'MODIFY',
    DELETE: 'DELETE'
};

const PROPOSED_DESTINATION_IMPACT = {
    NO_DESTINATION_CHANGE: 'NO_DESTINATION_CHANGE',
    DESTINATION_CONTENT_ADDITION: 'DESTINATION_CONTENT_ADDITION',
    DESTINATION_CONTENT_MODIFICATION: 'DESTINATION_CONTENT_MODIFICATION',
    DESTINATION_CONTENT_ABSENCE_PROPOSED: 'DESTINATION_CONTENT_ABSENCE_PROPOSED',
    DESTINATION_IMPACT_UNRESOLVED: 'DESTINATION_IMPACT_UNRESOLVED'
};

const CONFLICT_KIND = {
    TEXT_CONFLICT: 'TEXT_CONFLICT',
    BINARY_CONFLICT: 'BINARY_CONFLICT',
    BOTH_ADDED_DIFFERENTLY: 'BOTH_ADDED_DIFFERENTLY',
    DELETE_VS_MODIFY: 'DELETE_VS_MODIFY',
    FILE_MODE_CONFLICT: 'FILE_MODE_CONFLICT',
    PATH_STRUCTURE_CONFLICT: 'PATH_STRUCTURE_CONFLICT',
    METHOD_MERGE_REQUIRED: 'METHOD_MERGE_REQUIRED',
    UNSUPPORTED_CONTENT: 'UNSUPPORTED_CONTENT'
};

const SUPPORTED_FILE_MODES = new Set(['100644', '100755', '100664']);

const VALID_CHANGE_CLASSIFICATIONS = new Set(
    Object.values(CHANGE_CLASSIFICATION)
);

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/**
 * Phase 4 acceptance criterion (not implemented here):
 * External API/session layers must call buildLwcBundleInventory server-side
 * with validated repository identity, bundle identity, immutable Git pins, and
 * authorized selection state. Client-supplied inventory must never be trusted
 * as authoritative.
 */

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

class LwcMergeFileError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'LwcMergeFileError';
        this.code = code;
        this.details = details;
    }
}

function assertInventory(inventory) {
    if (!inventory || typeof inventory !== 'object') {
        throw new LwcMergeFileError(
            MERGE_ERROR.INVALID_INPUT,
            'inventory is required.'
        );
    }

    if (!inventory.metadataName || !inventory.bundleDirectory || !inventory.gitPins) {
        throw new LwcMergeFileError(
            MERGE_ERROR.INVALID_INPUT,
            'inventory must include metadataName, bundleDirectory and gitPins.'
        );
    }

    if (!Array.isArray(inventory.files)) {
        throw new LwcMergeFileError(
            MERGE_ERROR.INVALID_INPUT,
            'inventory.files must be an array.'
        );
    }

    const { baseSha, sourceSha, destinationSha } = inventory.gitPins;

    for (const [field, value] of [
        ['baseSha', baseSha],
        ['sourceSha', sourceSha],
        ['destinationSha', destinationSha]
    ]) {
        if (typeof value !== 'string' || !COMMIT_SHA_PATTERN.test(value.trim())) {
            throw new LwcMergeFileError(
                MERGE_ERROR.INVALID_INPUT,
                `inventory.gitPins.${field} must be a 40-character commit SHA.`,
                { field, value }
            );
        }
    }

    const seenPaths = new Set();

    for (const file of inventory.files) {
        if (!file?.relativePath || typeof file.relativePath !== 'string') {
            throw new LwcMergeFileError(
                MERGE_ERROR.INVALID_INPUT,
                'Each inventory file must include relativePath.'
            );
        }

        const normalizedPath = normalizePosixPath(file.relativePath);

        if (seenPaths.has(normalizedPath)) {
            throw new LwcMergeFileError(
                MERGE_ERROR.INVALID_INPUT,
                'Duplicate inventory file paths are not allowed.',
                { relativePath: normalizedPath }
            );
        }

        seenPaths.add(normalizedPath);

        if (
            !isPathInsideBundleDirectory(
                normalizedPath,
                inventory.bundleDirectory
            )
        ) {
            throw new LwcMergeFileError(
                MERGE_ERROR.INVALID_INPUT,
                'Inventory file path is outside the bundle directory.',
                { relativePath: normalizedPath }
            );
        }

        if (
            !file.changeClassification ||
            !VALID_CHANGE_CLASSIFICATIONS.has(file.changeClassification)
        ) {
            throw new LwcMergeFileError(
                MERGE_ERROR.INVALID_INPUT,
                'Inventory file has unsupported changeClassification.',
                {
                    relativePath: normalizedPath,
                    changeClassification: file.changeClassification
                }
            );
        }
    }
}

function isMainComponentJavaScript(metadataName, bundleRelativePath) {
    return bundleRelativePath === `${metadataName}.js`;
}

function isSupportedFileMode(mode) {
    return typeof mode === 'string' && SUPPORTED_FILE_MODES.has(mode);
}

function snapshotToComparable(snapshot) {
    return {
        exists: Boolean(snapshot?.exists),
        sha256: snapshot?.sha256 || null,
        mode: snapshot?.mode || null
    };
}

async function loadRefContent(repoPath, snapshot, cache) {
    if (!snapshot?.exists) {
        return { exists: false, buffer: null, mode: null, contentKind: null };
    }

    const cacheKey = snapshot.blobId;

    if (cache.has(cacheKey)) {
        return cache.get(cacheKey);
    }

    const buffer = await readBlobBytesById(repoPath, snapshot.blobId);
    verifyBufferMatchesInventorySnapshot(buffer, snapshot);

    const loaded = {
        exists: true,
        buffer,
        mode: snapshot.mode,
        contentKind: snapshot.contentKind || classifyContentKind(buffer),
        blobId: snapshot.blobId,
        sha256: snapshot.sha256,
        byteLength: snapshot.byteLength
    };

    cache.set(cacheKey, loaded);

    return loaded;
}

function buildContentReference(refName, loaded) {
    if (!loaded.exists) {
        return { ref: refName, exists: false };
    }

    return {
        ref: refName,
        exists: true,
        blobId: loaded.blobId,
        sha256: loaded.sha256,
        byteLength: loaded.byteLength,
        mode: loaded.mode,
        contentKind: loaded.contentKind
    };
}

function bufferToUtf8Text(buffer) {
    return buffer.toString('utf8');
}

function buildResultMetadata(buffer, mode, contentKind) {
    return {
        sha256: sha256Buffer(buffer),
        byteLength: buffer.length,
        mode,
        contentKind
    };
}

function differsFromReference(referenceLoaded, proposedExists, resultMeta, proposedMode) {
    if (!referenceLoaded.exists && !proposedExists) {
        return false;
    }

    if (referenceLoaded.exists !== proposedExists) {
        return true;
    }

    if (!proposedExists) {
        return false;
    }

    if (referenceLoaded.sha256 !== resultMeta.sha256) {
        return true;
    }

    if (
        proposedMode &&
        referenceLoaded.mode &&
        proposedMode !== referenceLoaded.mode
    ) {
        return true;
    }

    return false;
}

function computeProposedAction(
    sourceLoaded,
    proposedExists,
    resultMeta,
    proposedMode
) {
    if (!sourceLoaded.exists && proposedExists) {
        return PROPOSED_ACTION.ADD;
    }

    if (sourceLoaded.exists && !proposedExists) {
        return PROPOSED_ACTION.DELETE;
    }

    if (sourceLoaded.exists && proposedExists) {
        const contentSame = sourceLoaded.sha256 === resultMeta.sha256;
        const modeSame =
            !proposedMode ||
            !sourceLoaded.mode ||
            proposedMode === sourceLoaded.mode;

        return contentSame && modeSame
            ? PROPOSED_ACTION.NO_CHANGE
            : PROPOSED_ACTION.MODIFY;
    }

    return PROPOSED_ACTION.NO_CHANGE;
}

function computeScopeApproval(
    selectedForDeployment,
    changedRelativeToSource,
    changedRelativeToDestination,
    resolutionStatus
) {
    if (selectedForDeployment === true) {
        return false;
    }

    if (
        resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
        resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    ) {
        return true;
    }

    return changedRelativeToSource || changedRelativeToDestination;
}

function computeProposedDestinationImpact(
    destinationLoaded,
    proposedExists,
    resultMeta,
    proposedMode,
    resolutionStatus
) {
    if (
        resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
        resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    ) {
        return PROPOSED_DESTINATION_IMPACT.DESTINATION_IMPACT_UNRESOLVED;
    }

    if (!proposedExists && !destinationLoaded.exists) {
        return PROPOSED_DESTINATION_IMPACT.NO_DESTINATION_CHANGE;
    }

    if (!proposedExists && destinationLoaded.exists) {
        return PROPOSED_DESTINATION_IMPACT.DESTINATION_CONTENT_ABSENCE_PROPOSED;
    }

    if (proposedExists && !destinationLoaded.exists) {
        return PROPOSED_DESTINATION_IMPACT.DESTINATION_CONTENT_ADDITION;
    }

    const contentSame =
        destinationLoaded.sha256 === resultMeta.sha256;
    const modeSame =
        !proposedMode ||
        !destinationLoaded.mode ||
        proposedMode === destinationLoaded.mode;

    if (contentSame && modeSame) {
        return PROPOSED_DESTINATION_IMPACT.NO_DESTINATION_CHANGE;
    }

    return PROPOSED_DESTINATION_IMPACT.DESTINATION_CONTENT_MODIFICATION;
}

function applyPostResolutionMetadata(
    fileResult,
    sourceLoaded,
    destinationLoaded
) {
    const resultMeta = fileResult.result || { sha256: null };
    const proposedMode = fileResult.proposedMode;

    const changedRelativeToSource = differsFromReference(
        sourceLoaded,
        fileResult.proposedExists,
        resultMeta,
        proposedMode
    );
    const changedRelativeToDestination = differsFromReference(
        destinationLoaded,
        fileResult.proposedExists,
        resultMeta,
        proposedMode
    );

    fileResult.changedRelativeToSource = changedRelativeToSource;
    fileResult.changedRelativeToDestination = changedRelativeToDestination;
    fileResult.proposedAction = computeProposedAction(
        sourceLoaded,
        fileResult.proposedExists,
        resultMeta,
        proposedMode
    );
    fileResult.requiresScopeApproval = computeScopeApproval(
        fileResult.selectedForDeployment,
        changedRelativeToSource,
        changedRelativeToDestination,
        fileResult.resolutionStatus
    );
    fileResult.proposedDestinationImpact = computeProposedDestinationImpact(
        destinationLoaded,
        fileResult.proposedExists,
        resultMeta,
        proposedMode,
        fileResult.resolutionStatus
    );
}

function allThreeExist(baseLoaded, sourceLoaded, destinationLoaded) {
    return baseLoaded.exists && sourceLoaded.exists && destinationLoaded.exists;
}

function isTextMergeCandidate(fileInventory, baseLoaded, sourceLoaded, destinationLoaded) {
    const kinds = [baseLoaded, sourceLoaded, destinationLoaded]
        .filter((item) => item.exists)
        .map((item) => item.contentKind);

    if (kinds.includes('BINARY')) {
        return false;
    }

    const supportedTypes = new Set([
        'html',
        'css',
        'javascript',
        'xml',
        'svg',
        'markdown',
        'text',
        'json',
        'unknown'
    ]);

    return supportedTypes.has(fileInventory.fileType);
}

function createConflict(conflictKind, reason, refs) {
    return {
        kind: conflictKind,
        reason,
        resolutionOptions: ['SOURCE', 'DESTINATION', 'MANUAL'],
        contentReferences: refs
    };
}

/**
 * Resolve Git file mode when base, source and destination blobs all exist.
 * @returns {{ mode: string|null, conflict: boolean, unsupported?: boolean }}
 */
function resolveProposedGitMode(baseLoaded, sourceLoaded, destinationLoaded) {
    if (!allThreeExist(baseLoaded, sourceLoaded, destinationLoaded)) {
        return { mode: null, conflict: false };
    }

    for (const loaded of [baseLoaded, sourceLoaded, destinationLoaded]) {
        if (!isSupportedFileMode(loaded.mode)) {
            return { mode: null, conflict: true, unsupported: true };
        }
    }

    const sourceMode = sourceLoaded.mode;
    const destinationMode = destinationLoaded.mode;
    const baseMode = baseLoaded.mode;

    if (sourceMode === destinationMode) {
        return { mode: sourceMode, conflict: false };
    }

    if (sourceMode === baseMode) {
        return { mode: destinationMode, conflict: false };
    }

    if (destinationMode === baseMode) {
        return { mode: sourceMode, conflict: false };
    }

    return { mode: null, conflict: true };
}

function contentIdenticalAcrossThree(
    baseLoaded,
    sourceLoaded,
    destinationLoaded
) {
    return (
        allThreeExist(baseLoaded, sourceLoaded, destinationLoaded) &&
        baseLoaded.sha256 === sourceLoaded.sha256 &&
        sourceLoaded.sha256 === destinationLoaded.sha256
    );
}

/**
 * @param {object} params
 * @param {object} params.fileInventory
 * @param {{ exists: boolean, buffer: Buffer|null, mode?: string, contentKind?: string, sha256?: string }} params.baseLoaded
 * @param {{ exists: boolean, buffer: Buffer|null, mode?: string, contentKind?: string, sha256?: string }} params.sourceLoaded
 * @param {{ exists: boolean, buffer: Buffer|null, mode?: string, contentKind?: string, sha256?: string }} params.destinationLoaded
 * @param {string} params.metadataName
 */
async function mergeLwcFile({
    fileInventory,
    baseLoaded,
    sourceLoaded,
    destinationLoaded,
    metadataName
}) {
    const { changeClassification, bundleRelativePath, selectedForDeployment } =
        fileInventory;
    const isMainJs = isMainComponentJavaScript(
        metadataName,
        bundleRelativePath
    );

    const contentRefs = {
        base: buildContentReference('base', baseLoaded),
        source: buildContentReference('source', sourceLoaded),
        destination: buildContentReference('destination', destinationLoaded)
    };

    const baseResult = {
        relativePath: fileInventory.relativePath,
        bundleRelativePath,
        fileType: fileInventory.fileType,
        selectedForDeployment,
        changeClassification,
        requiresMethodMerge: false,
        requiresDeletionConfirmation: false,
        requiresScopeApproval: false,
        changedRelativeToSource: false,
        changedRelativeToDestination: false,
        proposedDestinationImpact:
            PROPOSED_DESTINATION_IMPACT.DESTINATION_IMPACT_UNRESOLVED,
        conflict: null,
        result: null,
        proposedExists: false,
        proposedMode: null,
        proposedBytes: null
    };

    const assignResolved = (buffer, mode, strategy) => {
        const contentKind = classifyContentKind(buffer);

        baseResult.proposedExists = true;
        baseResult.proposedMode = mode;
        baseResult.proposedBytes = buffer;
        baseResult.result = buildResultMetadata(buffer, mode, contentKind);
        baseResult.resolutionStatus = RESOLUTION_STATUS.AUTO_RESOLVED;
        baseResult.resolutionStrategy = strategy;
    };

    const assignDeletionPending = (strategy) => {
        baseResult.proposedExists = false;
        baseResult.proposedMode = null;
        baseResult.proposedBytes = null;
        baseResult.result = null;
        baseResult.resolutionStatus = RESOLUTION_STATUS.DELETION_PENDING;
        baseResult.resolutionStrategy = strategy;
        baseResult.requiresDeletionConfirmation = true;
    };

    const assignConflict = (status, strategy, conflict) => {
        baseResult.resolutionStatus = status;
        baseResult.resolutionStrategy = strategy;
        baseResult.conflict = conflict;
        baseResult.proposedExists = false;
        baseResult.proposedBytes = null;
        baseResult.result = null;
        baseResult.proposedMode = null;
    };

    switch (changeClassification) {
        case CHANGE_CLASSIFICATION.UNCHANGED:
            assignResolved(
                sourceLoaded.buffer,
                sourceLoaded.mode,
                RESOLUTION_STRATEGY.SOURCE_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.SOURCE_MODIFIED:
            assignResolved(
                sourceLoaded.buffer,
                sourceLoaded.mode,
                RESOLUTION_STRATEGY.SOURCE_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.DESTINATION_MODIFIED:
            assignResolved(
                destinationLoaded.buffer,
                destinationLoaded.mode,
                RESOLUTION_STRATEGY.DESTINATION_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.BOTH_MODIFIED_IDENTICALLY:
            assignResolved(
                sourceLoaded.buffer,
                sourceLoaded.mode,
                RESOLUTION_STRATEGY.IDENTICAL_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.SOURCE_ADDED:
            assignResolved(
                sourceLoaded.buffer,
                sourceLoaded.mode,
                RESOLUTION_STRATEGY.SOURCE_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.DESTINATION_ADDED:
            assignResolved(
                destinationLoaded.buffer,
                destinationLoaded.mode,
                RESOLUTION_STRATEGY.DESTINATION_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.BOTH_ADDED_IDENTICALLY:
            assignResolved(
                sourceLoaded.buffer,
                sourceLoaded.mode,
                RESOLUTION_STRATEGY.IDENTICAL_BYTES
            );
            break;

        case CHANGE_CLASSIFICATION.SOURCE_DELETED:
        case CHANGE_CLASSIFICATION.DESTINATION_DELETED:
        case CHANGE_CLASSIFICATION.BOTH_DELETED:
            assignDeletionPending(RESOLUTION_STRATEGY.PROPOSED_ABSENCE);
            break;

        case CHANGE_CLASSIFICATION.SOURCE_DELETED_DESTINATION_MODIFIED:
        case CHANGE_CLASSIFICATION.DESTINATION_DELETED_SOURCE_MODIFIED:
            assignConflict(
                RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                createConflict(
                    CONFLICT_KIND.DELETE_VS_MODIFY,
                    'A branch deleted the file while the other branch modified it.',
                    contentRefs
                )
            );
            break;

        case CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY: {
            if (
                sourceLoaded.exists &&
                destinationLoaded.exists &&
                sourceLoaded.mode !== destinationLoaded.mode
            ) {
                assignConflict(
                    RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                    RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                    createConflict(
                        CONFLICT_KIND.FILE_MODE_CONFLICT,
                        'Both branches added the same path with incompatible Git modes.',
                        contentRefs
                    )
                );
                break;
            }

            if (
                isMainJs &&
                sourceLoaded.exists &&
                destinationLoaded.exists &&
                !baseLoaded.exists &&
                isTextMergeCandidate(
                    fileInventory,
                    baseLoaded,
                    sourceLoaded,
                    destinationLoaded
                )
            ) {
                baseResult.requiresMethodMerge = true;

                const methodMergePreview = buildLwcJavaScriptMethodPreview({
                    sourceContent: sourceLoaded.buffer,
                    destinationContent: destinationLoaded.buffer,
                    metadataName,
                    relativePath: bundleRelativePath,
                    baseAbsent: true
                });

                if (
                    methodMergePreview.parseFailures?.length > 0 ||
                    (methodMergePreview.orderingConflicts?.length || 0) > 0
                ) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.BOTH_ADDED_DIFFERENTLY,
                            'Both branches added different content at the same path.',
                            contentRefs
                        )
                    );
                    break;
                }

                baseResult.methodMergePreview = methodMergePreview;

                if (!methodMergePreview.fullyResolved) {
                    assignConflict(
                        RESOLUTION_STATUS.METHOD_MERGE_REQUIRED,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.METHOD_MERGE_REQUIRED,
                            'Main component JavaScript requires method-level declaration resolution.',
                            contentRefs
                        )
                    );
                    break;
                }

                assignResolved(
                    Buffer.from(methodMergePreview.composedContent, 'utf8'),
                    sourceLoaded.mode || destinationLoaded.mode || '100644',
                    RESOLUTION_STRATEGY.JAVASCRIPT_METHOD_MERGE
                );
                baseResult.requiresMethodMerge = false;
                break;
            }

            assignConflict(
                RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                createConflict(
                    CONFLICT_KIND.BOTH_ADDED_DIFFERENTLY,
                    'Both branches added different content at the same path.',
                    contentRefs
                )
            );
            break;
        }

        case CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY:
            if (isMainJs) {
                baseResult.requiresMethodMerge = true;

                if (!allThreeExist(baseLoaded, sourceLoaded, destinationLoaded)) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.UNSUPPORTED_CONTENT,
                            'Main component JavaScript method merge requires base, source and destination content.',
                            contentRefs
                        )
                    );
                    break;
                }

                const methodMergePreview = buildLwcJavaScriptMethodPreview({
                    baseContent: baseLoaded.buffer,
                    sourceContent: sourceLoaded.buffer,
                    destinationContent: destinationLoaded.buffer,
                    metadataName,
                    relativePath: bundleRelativePath
                });

                baseResult.methodMergePreview = methodMergePreview;

                if (methodMergePreview.parseFailures?.length > 0) {
                    assignConflict(
                        RESOLUTION_STATUS.METHOD_MERGE_REQUIRED,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.METHOD_MERGE_REQUIRED,
                            'Main component JavaScript could not be parsed for method-level merge.',
                            contentRefs
                        )
                    );
                    break;
                }

                if (!methodMergePreview.fullyResolved) {
                    assignConflict(
                        RESOLUTION_STATUS.METHOD_MERGE_REQUIRED,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.METHOD_MERGE_REQUIRED,
                            'Main component JavaScript requires method-level declaration resolution.',
                            contentRefs
                        )
                    );
                    break;
                }

                const jsModeResolution = resolveProposedGitMode(
                    baseLoaded,
                    sourceLoaded,
                    destinationLoaded
                );

                if (jsModeResolution.unsupported) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.UNSUPPORTED_CONTENT,
                            'Unsupported Git file mode for bundle file.',
                            contentRefs
                        )
                    );
                    break;
                }

                if (jsModeResolution.conflict) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.FILE_MODE_CONFLICT,
                            'Neither branch agrees with base or each other on Git file mode.',
                            contentRefs
                        )
                    );
                    break;
                }

                assignResolved(
                    Buffer.from(methodMergePreview.composedContent, 'utf8'),
                    jsModeResolution.mode,
                    RESOLUTION_STRATEGY.JAVASCRIPT_METHOD_MERGE
                );
                baseResult.requiresMethodMerge = false;
                break;
            }

            if (contentIdenticalAcrossThree(baseLoaded, sourceLoaded, destinationLoaded)) {
                const modeResolution = resolveProposedGitMode(
                    baseLoaded,
                    sourceLoaded,
                    destinationLoaded
                );

                if (modeResolution.unsupported) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.UNSUPPORTED_CONTENT,
                            'Unsupported Git file mode for bundle file.',
                            contentRefs
                        )
                    );
                    break;
                }

                if (modeResolution.conflict) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                        createConflict(
                            CONFLICT_KIND.FILE_MODE_CONFLICT,
                            'Neither branch agrees with base or each other on Git file mode.',
                            contentRefs
                        )
                    );
                    break;
                }

                assignResolved(
                    sourceLoaded.buffer,
                    modeResolution.mode,
                    RESOLUTION_STRATEGY.SOURCE_BYTES
                );
                break;
            }

            if (!allThreeExist(baseLoaded, sourceLoaded, destinationLoaded)) {
                assignConflict(
                    RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                    RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                    createConflict(
                        CONFLICT_KIND.UNSUPPORTED_CONTENT,
                        'Three-way text merge requires base, source and destination content.',
                        contentRefs
                    )
                );
                break;
            }

            if (
                !isTextMergeCandidate(
                    fileInventory,
                    baseLoaded,
                    sourceLoaded,
                    destinationLoaded
                )
            ) {
                assignConflict(
                    RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                    RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                    createConflict(
                        CONFLICT_KIND.BINARY_CONFLICT,
                        'Binary or unsupported content cannot use text merge.',
                        contentRefs
                    )
                );
                break;
            }

            try {
                const mergeResult = await threeWayMergeText({
                    current: bufferToUtf8Text(destinationLoaded.buffer),
                    base: bufferToUtf8Text(baseLoaded.buffer),
                    other: bufferToUtf8Text(sourceLoaded.buffer)
                });

                if (mergeResult.conflict || hasConflictMarkers(mergeResult.content)) {
                    assignConflict(
                        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        RESOLUTION_STRATEGY.THREE_WAY_TEXT,
                        {
                            ...createConflict(
                                CONFLICT_KIND.TEXT_CONFLICT,
                                'Three-way text merge produced overlapping changes.',
                                contentRefs
                            ),
                            previewText: mergeResult.content
                        }
                    );
                } else {
                    const mergedBuffer = Buffer.from(
                        mergeResult.content,
                        'utf8'
                    );
                    const modeResolution = resolveProposedGitMode(
                        baseLoaded,
                        sourceLoaded,
                        destinationLoaded
                    );

                    if (modeResolution.conflict || modeResolution.unsupported) {
                        assignConflict(
                            RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                            RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                            createConflict(
                                modeResolution.unsupported
                                    ? CONFLICT_KIND.UNSUPPORTED_CONTENT
                                    : CONFLICT_KIND.FILE_MODE_CONFLICT,
                                'Unable to resolve Git file mode for merged content.',
                                contentRefs
                            )
                        );
                    } else {
                        assignResolved(
                            mergedBuffer,
                            modeResolution.mode,
                            RESOLUTION_STRATEGY.THREE_WAY_TEXT
                        );
                    }
                }
            } catch (error) {
                throw new LwcMergeFileError(
                    MERGE_ERROR.TEXT_MERGE_FAILED,
                    'Three-way text merge execution failed.',
                    {
                        cause: error.message,
                        relativePath: fileInventory.relativePath
                    }
                );
            }
            break;

        default:
            assignConflict(
                RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                RESOLUTION_STRATEGY.MANUAL_REQUIRED,
                createConflict(
                    CONFLICT_KIND.UNSUPPORTED_CONTENT,
                    `Unsupported change classification: ${changeClassification}`,
                    contentRefs
                )
            );
    }

    applyPostResolutionMetadata(
        baseResult,
        sourceLoaded,
        destinationLoaded
    );

    const publicResult = { ...baseResult };
    delete publicResult.proposedBytes;

    return { publicResult, proposedBytes: baseResult.proposedBytes };
}

function detectPathStructureConflicts(fileResults) {
    const proposedPaths = fileResults
        .filter((file) => file.proposedExists)
        .map((file) => file.relativePath)
        .sort((a, b) => a.localeCompare(b));

    const conflictPaths = new Set();

    for (const leftPath of proposedPaths) {
        for (const rightPath of proposedPaths) {
            if (leftPath === rightPath) {
                continue;
            }

            if (rightPath.startsWith(`${leftPath}/`)) {
                conflictPaths.add(leftPath);
                conflictPaths.add(rightPath);
            }
        }
    }

    return conflictPaths;
}

function applyPathStructureConflicts(
    fileResults,
    conflictPaths,
    inventoryByPath,
    proposedByteStore
) {
    for (const file of fileResults) {
        if (!conflictPaths.has(file.relativePath)) {
            continue;
        }

        proposedByteStore.delete(file.relativePath);

        const inventoryEntry = inventoryByPath.get(file.relativePath);
        const sourceLoaded = snapshotToComparable(inventoryEntry?.source);
        const destinationLoaded = snapshotToComparable(
            inventoryEntry?.destination
        );

        file.resolutionStatus = RESOLUTION_STATUS.UNRESOLVED_CONFLICT;
        file.resolutionStrategy = RESOLUTION_STRATEGY.MANUAL_REQUIRED;
        file.proposedExists = false;
        file.result = null;
        file.proposedMode = null;
        file.conflict = {
            kind: CONFLICT_KIND.PATH_STRUCTURE_CONFLICT,
            reason:
                'Proposed bundle layout contains incompatible file and directory path collisions.',
            resolutionOptions: ['MANUAL'],
            contentReferences: null
        };

        applyPostResolutionMetadata(
            file,
            sourceLoaded,
            destinationLoaded
        );
    }
}

function summarizeMerge(fileResults) {
    const summary = {
        totalFiles: fileResults.length,
        autoResolvedFiles: 0,
        unresolvedConflicts: 0,
        methodMergeRequiredFiles: 0,
        deletionConfirmationRequiredFiles: 0,
        scopeApprovalRequiredFiles: 0,
        requiresBundleRemovalReview: false
    };

    for (const file of fileResults) {
        if (file.resolutionStatus === RESOLUTION_STATUS.AUTO_RESOLVED) {
            summary.autoResolvedFiles += 1;
        }

        if (file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
            summary.unresolvedConflicts += 1;
        }

        if (file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED) {
            summary.methodMergeRequiredFiles += 1;
        }

        if (file.requiresDeletionConfirmation) {
            summary.deletionConfirmationRequiredFiles += 1;
        }

        if (file.requiresScopeApproval) {
            summary.scopeApprovalRequiredFiles += 1;
        }
    }

    const allProposedAbsent = fileResults.every((file) => !file.proposedExists);
    const hasUnresolvedImpact = fileResults.some(
        (file) =>
            file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
            file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    );
    const allDeletionPending = fileResults.every(
        (file) => file.resolutionStatus === RESOLUTION_STATUS.DELETION_PENDING
    );

    summary.requiresBundleRemovalReview =
        fileResults.length > 0 &&
        allProposedAbsent &&
        allDeletionPending &&
        !hasUnresolvedImpact;

    return summary;
}

function canExposeProposedBytes(fileResult) {
    return fileResult?.resolutionStatus === RESOLUTION_STATUS.AUTO_RESOLVED;
}

/**
 * Build a merge preview from trusted inventory produced by buildLwcBundleInventory.
 * Caller-supplied inventory is validated for shape and hashes only, not path/blob/commit binding.
 *
 * @param {{ repoPath: string, inventory: object }} params
 */
async function buildLwcBundleMergePreview({ repoPath, inventory } = {}) {
    if (!repoPath || typeof repoPath !== 'string') {
        throw new LwcMergeFileError(
            MERGE_ERROR.INVALID_INPUT,
            'repoPath is required.'
        );
    }

    assertInventory(inventory);

    const contentCache = new Map();
    const proposedByteStore = new Map();
    const fileResults = [];
    const fileResultsByPath = new Map();

    const sortedFiles = [...inventory.files].sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath)
    );

    for (const fileInventory of sortedFiles) {
        const [baseLoaded, sourceLoaded, destinationLoaded] = await Promise.all([
            loadRefContent(repoPath, fileInventory.base, contentCache),
            loadRefContent(repoPath, fileInventory.source, contentCache),
            loadRefContent(repoPath, fileInventory.destination, contentCache)
        ]);

        const { publicResult, proposedBytes } = await mergeLwcFile({
            fileInventory,
            baseLoaded,
            sourceLoaded,
            destinationLoaded,
            metadataName: inventory.metadataName
        });

        fileResults.push(publicResult);
        fileResultsByPath.set(publicResult.relativePath, publicResult);

        if (proposedBytes && canExposeProposedBytes(publicResult)) {
            proposedByteStore.set(publicResult.relativePath, proposedBytes);
        }
    }

    const inventoryByPath = new Map(
        sortedFiles.map((file) => [file.relativePath, file])
    );
    const structureConflicts = detectPathStructureConflicts(fileResults);

    if (structureConflicts.size > 0) {
        applyPathStructureConflicts(
            fileResults,
            structureConflicts,
            inventoryByPath,
            proposedByteStore
        );
    }

    const preview = {
        metadataType: inventory.metadataType,
        metadataName: inventory.metadataName,
        bundleDirectory: inventory.bundleDirectory,
        gitPins: { ...inventory.gitPins },
        files: fileResults,
        summary: summarizeMerge(fileResults),
        getProposedFileBytes(relativePath) {
            const normalizedPath = normalizePosixPath(relativePath);
            const fileResult = fileResultsByPath.get(normalizedPath);

            if (!fileResult || !canExposeProposedBytes(fileResult)) {
                return null;
            }

            const stored = proposedByteStore.get(normalizedPath);

            if (stored === undefined) {
                return null;
            }

            return Buffer.from(stored);
        }
    };

    return preview;
}

module.exports = {
    buildLwcBundleMergePreview,
    mergeLwcFile,
    loadRefContent,
    applyPostResolutionMetadata,
    buildResultMetadata,
    LwcMergeFileError,
    MERGE_ERROR,
    RESOLUTION_STATUS,
    RESOLUTION_STRATEGY,
    PROPOSED_ACTION,
    PROPOSED_DESTINATION_IMPACT,
    CONFLICT_KIND,
    isMainComponentJavaScript,
    detectPathStructureConflicts,
    resolveProposedGitMode,
    canExposeProposedBytes
};