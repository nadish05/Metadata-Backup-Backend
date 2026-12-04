'use strict';

const {
    readBlobBytesById,
    verifyBufferMatchesInventorySnapshot,
    classifyContentKind,
    sha256Buffer
} = require('./lwcMergeInventory.service');
const { loadRefContent } = require('./lwcMergeFile.service');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { isPathInsideBundleDirectory } = require('./lwcMergeInventory.service');
const {
    INSPECTION_SCOPE,
    resolveContentInspectionScope,
    findManifestFileEntry
} = require('./lwcMergeHistoricalInspection.util');

const CONTENT_AVAILABILITY = Object.freeze({
    PRESENT: 'PRESENT',
    EMPTY: 'EMPTY',
    ABSENT: 'ABSENT',
    BINARY: 'BINARY',
    TOO_LARGE: 'TOO_LARGE',
    UNRESOLVED: 'UNRESOLVED',
    DELETED: 'DELETED',
    CONTENT_UNAVAILABLE: 'CONTENT_UNAVAILABLE',
    OMITTED: 'OMITTED',
    INVALID_ENCODING: 'INVALID_ENCODING'
});

/** Salesforce-oriented inline preview limits (not artifact/deployment limits). */
const MAX_PREVIEW_TEXT_BYTES_PER_SIDE = 64 * 1024;
const MAX_PREVIEW_OBJECT_BYTES = 512 * 1024;

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function isPathTraversalAttempt(relativePath) {
    if (!relativePath || relativePath.includes('..')) {
        return true;
    }

    return relativePath.split('/').some((segment) => segment === '..');
}

function validateContentRequest(contentRequest) {
    const bundleId = String(
        contentRequest?.bundleId || contentRequest?.bundleIdentity || ''
    ).trim();
    const relativePath = normalizePosixPath(contentRequest?.relativePath);
    const expectedRevision = Number(contentRequest?.expectedRevision);

    if (!bundleId || !relativePath) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'contentRequest requires bundleId and relativePath.'
        );
    }

    if (isPathTraversalAttempt(relativePath)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'contentRequest relativePath is not allowed.'
        );
    }

    if (!Number.isFinite(expectedRevision) || expectedRevision < 1) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'contentRequest.expectedRevision is required.'
        );
    }

    return { bundleId, relativePath, expectedRevision };
}

function branchSideFromBuffer(buffer, snapshot) {
    if (!snapshot?.exists) {
        return {
            availability: CONTENT_AVAILABILITY.ABSENT,
            encoding: null,
            text: null,
            byteLength: null,
            sha256: null
        };
    }

    const byteLength = snapshot.byteLength ?? buffer?.length ?? 0;
    const sha256 = snapshot.sha256 || null;

    if (!buffer || buffer.length === 0) {
        return {
            availability: CONTENT_AVAILABILITY.EMPTY,
            encoding: 'utf-8',
            text: '',
            byteLength: 0,
            sha256
        };
    }

    const contentKind = snapshot.contentKind || classifyContentKind(buffer);

    if (contentKind === 'BINARY') {
        return {
            availability: CONTENT_AVAILABILITY.BINARY,
            encoding: null,
            text: null,
            byteLength,
            sha256
        };
    }

    if (buffer.length > MAX_PREVIEW_TEXT_BYTES_PER_SIDE) {
        return {
            availability: CONTENT_AVAILABILITY.TOO_LARGE,
            encoding: null,
            text: null,
            byteLength,
            sha256
        };
    }

    const decoded = buffer.toString('utf8');

    if (decoded.includes('\uFFFD')) {
        const roundTrip = Buffer.from(decoded, 'utf8');

        if (!buffer.equals(roundTrip)) {
            return {
                availability: CONTENT_AVAILABILITY.INVALID_ENCODING,
                encoding: null,
                text: null,
                byteLength,
                sha256
            };
        }
    }

    return {
        availability: CONTENT_AVAILABILITY.PRESENT,
        encoding: 'utf-8',
        text: decoded,
        byteLength,
        sha256
    };
}

function buildProposedSide(file, proposedBytes) {
    if (file.resolutionStatus === RESOLUTION_STATUS.DELETION_PENDING) {
        return {
            availability: CONTENT_AVAILABILITY.DELETED,
            encoding: null,
            text: null,
            byteLength: file.result?.byteLength ?? 0,
            sha256: file.result?.sha256 ?? null
        };
    }

    if (
        file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
        file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    ) {
        return {
            availability: CONTENT_AVAILABILITY.UNRESOLVED,
            encoding: null,
            text: null,
            byteLength: null,
            sha256: null
        };
    }

    if (!proposedBytes) {
        if (file.resolutionStatus === RESOLUTION_STATUS.AUTO_RESOLVED) {
            return {
                availability: CONTENT_AVAILABILITY.CONTENT_UNAVAILABLE,
                encoding: null,
                text: null,
                byteLength: file.result?.byteLength ?? null,
                sha256: file.result?.sha256 ?? null
            };
        }

        return {
            availability: CONTENT_AVAILABILITY.OMITTED,
            encoding: null,
            text: null,
            byteLength: null,
            sha256: null
        };
    }

    if (file.result?.sha256) {
        const actualSha = sha256Buffer(proposedBytes);

        if (actualSha.toLowerCase() !== String(file.result.sha256).toLowerCase()) {
            return {
                availability: CONTENT_AVAILABILITY.CONTENT_UNAVAILABLE,
                encoding: null,
                text: null,
                byteLength: file.result.byteLength ?? null,
                sha256: file.result.sha256
            };
        }
    }

  const snapshot = {
        exists: true,
        sha256: file.result?.sha256,
        byteLength: proposedBytes.length,
        contentKind: file.result?.contentKind || classifyContentKind(proposedBytes),
        mode: file.proposedMode
    };

    return branchSideFromBuffer(proposedBytes, snapshot);
}

function resolveAuthoritativeProposedBytes({
    session,
    bundle,
    relativePath,
    filePreview,
    historicalInspection
}) {
    if (!historicalInspection) {
        return bundle.proposedByteStore instanceof Map
            ? bundle.proposedByteStore.get(relativePath) || null
            : null;
    }

    const manifestFile = findManifestFileEntry(
        session,
        bundle.bundleIdentity,
        relativePath
    );

    if (!manifestFile) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Sealed manifest has no entry for requested file.',
            { relativePath, bundleId: bundle.bundleIdentity }
        );
    }

    if (manifestFile.deleted) {
        return null;
    }

    if (!manifestFile.artifactId) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Sealed manifest file is missing artifact identity.',
            { relativePath }
        );
    }

    const store = session.sealedArtifacts;

    if (!store?.has(manifestFile.artifactId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
            'Sealed artifact bytes are not available for historical inspection.',
            { artifactId: manifestFile.artifactId, relativePath }
        );
    }

    const proposedBytes = Buffer.from(store.get(manifestFile.artifactId));
    const actualSha = sha256Buffer(proposedBytes);

    if (
        manifestFile.finalArtifactSha256 &&
        actualSha.toLowerCase() !==
            String(manifestFile.finalArtifactSha256).toLowerCase()
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Sealed artifact bytes do not match manifest hash.',
            { relativePath, artifactId: manifestFile.artifactId }
        );
    }

    if (
        Number.isFinite(manifestFile.finalArtifactByteLength) &&
        proposedBytes.length !== manifestFile.finalArtifactByteLength
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Sealed artifact bytes do not match manifest byte length.',
            { relativePath, artifactId: manifestFile.artifactId }
        );
    }

    if (bundle.proposedByteStore instanceof Map) {
        const retained = bundle.proposedByteStore.get(relativePath);

        if (retained) {
            const retainedSha = sha256Buffer(retained);

            if (retainedSha.toLowerCase() !== actualSha.toLowerCase()) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.INVALID_MANIFEST,
                    'Retained proposed bytes do not match sealed artifact evidence.',
                    { relativePath }
                );
            }
        }
    }

    if (filePreview.result?.sha256) {
        const previewSha = String(filePreview.result.sha256).toLowerCase();

        if (previewSha !== actualSha.toLowerCase()) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_MANIFEST,
                'Sealed artifact does not match preview file result hash.',
                { relativePath }
            );
        }
    }

    return proposedBytes;
}

function enforcePreviewObjectBudget(previewObject) {
    const serialized = JSON.stringify(previewObject);

    if (Buffer.byteLength(serialized, 'utf8') > MAX_PREVIEW_OBJECT_BYTES) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
            'Selected file content preview exceeds response budget.',
            { maxPreviewObjectBytes: MAX_PREVIEW_OBJECT_BYTES }
        );
    }
}

async function buildSelectedFileContentPreview({
    session,
    bundle,
    relativePath,
    filePreview,
    inventoryFile,
    repoPath,
    historicalInspection = false
}) {
    if (
        !isPathInsideBundleDirectory(
            relativePath,
            bundle.bundleDirectory
        )
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'File path is outside the selected bundle directory.'
        );
    }

    const contentCache = new Map();
    const [baseLoaded, sourceLoaded, destinationLoaded] = await Promise.all([
        loadRefContent(repoPath, inventoryFile.base, contentCache),
        loadRefContent(repoPath, inventoryFile.source, contentCache),
        loadRefContent(repoPath, inventoryFile.destination, contentCache)
    ]);

    const baseBuffer = baseLoaded.exists
        ? await readBlobBytesById(repoPath, inventoryFile.base.blobId)
        : null;
    const sourceBuffer = sourceLoaded.exists
        ? await readBlobBytesById(repoPath, inventoryFile.source.blobId)
        : null;
    const destinationBuffer = destinationLoaded.exists
        ? await readBlobBytesById(repoPath, inventoryFile.destination.blobId)
        : null;

    if (baseBuffer) {
        verifyBufferMatchesInventorySnapshot(baseBuffer, inventoryFile.base);
    }

    if (sourceBuffer) {
        verifyBufferMatchesInventorySnapshot(sourceBuffer, inventoryFile.source);
    }

    if (destinationBuffer) {
        verifyBufferMatchesInventorySnapshot(
            destinationBuffer,
            inventoryFile.destination
        );
    }

    const proposedBytes = resolveAuthoritativeProposedBytes({
        session,
        bundle,
        relativePath,
        filePreview,
        historicalInspection
    });

    const inspectionScope = historicalInspection
        ? INSPECTION_SCOPE.HISTORICAL
        : resolveContentInspectionScope(session);

    const preview = {
        bundleId: bundle.bundleIdentity,
        relativePath,
        revision: session.revision,
        inspectionScope,
        fileType: filePreview.fileType,
        changeClassification: filePreview.changeClassification,
        resolutionStatus: filePreview.resolutionStatus,
        base: branchSideFromBuffer(baseBuffer, baseLoaded),
        source: branchSideFromBuffer(sourceBuffer, sourceLoaded),
        destination: branchSideFromBuffer(destinationBuffer, destinationLoaded),
        proposed: buildProposedSide(filePreview, proposedBytes)
    };

    enforcePreviewObjectBudget(preview);

    return preview;
}

module.exports = {
    CONTENT_AVAILABILITY,
    INSPECTION_SCOPE,
    MAX_PREVIEW_TEXT_BYTES_PER_SIDE,
    MAX_PREVIEW_OBJECT_BYTES,
    validateContentRequest,
    buildSelectedFileContentPreview,
    branchSideFromBuffer,
    resolveAuthoritativeProposedBytes
};