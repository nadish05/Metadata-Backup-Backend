'use strict';

const path = require('path');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('../lwcMerge/lwcMergeSession.errors');
const { ApexMergeError, MERGE_ERROR } = require('../apexMerge/apexMerge.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');
const { assertLwcRepositoryWriteAuthorized } = require('../lwcMerge/lwcMergePublishAuth.util');
const { withLwcMergeRepository } = require('../lwcMerge/lwcMergeSessionGit.util');
const {
    readTreeEntryAtRef,
    readGitBlobBytes,
    normalizePosixRelativePath,
    runGit
} = require('../lwcMerge/lwcMergePublishGit.util');
const { MAX_PREVIEW_TEXT_BYTES_PER_SIDE } = require('../lwcMerge/lwcMergeFileContentPreview.service');
const util = require('util');
const { exec } = require('child_process');
const { withFetchedRepository, shellQuote } = require('../apexMerge/apexMergeGit.service');

const execAsync = util.promisify(exec);

const REVIEW_MODE = Object.freeze({
    LIST: 'list',
    CONTENT: 'content'
});

function assertSafeRelativePath(relativePath) {
    const normalized = normalizePosixRelativePath(relativePath);

    if (!normalized || normalized.includes('..') || path.isAbsolute(normalized)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'File path is not allowed for published-file review.',
            { relativePath }
        );
    }

    return normalized;
}

function resolveLwcReviewCommit(session, request = {}) {
    const publication = session.publication || {};
    const target = String(request.target || 'PUBLISH').toUpperCase();
    const isRevert = target === 'REVERT';

    if (isRevert) {
        if (publication.revertState !== LWC_REVERT_STATE.REVERTED) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'Revert publication review requires a reverted session.',
                { revertState: publication.revertState }
            );
        }
    } else if (
        ![LWC_PUBLISH_STATE.PUBLISHED, LWC_PUBLISH_STATE.NO_CHANGES].includes(
            publication.publishState
        )
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Published-file review requires a successful publication.',
            { publishState: publication.publishState }
        );
    }

    const authoritativeSha = isRevert
        ? publication.revertCommitSha || publication.observedRemoteHeadSha
        : publication.publishedCommitSha ||
          publication.observedRemoteHeadSha ||
          session.gitPins?.sourceHeadSha;

    const requestedSha = String(request.commitSha || '').trim() || authoritativeSha;

    if (!requestedSha) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Published commit SHA is not available for review.'
        );
    }

    if (
        authoritativeSha &&
        requestedSha.toLowerCase() !== String(authoritativeSha).toLowerCase()
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'Requested commitSha does not match the session publication record.',
            { requestedSha, authoritativeSha, target }
        );
    }

    return {
        target,
        commitSha: requestedSha,
        pathInventory:
            (isRevert
                ? publication.revertAttemptEvidence?.pathInventory
                : null) ||
            publication.pathInventory ||
            publication.attemptEvidence?.pathInventory ||
            []
    };
}

function mapInventoryRowToReviewEntry(row) {
    let changeStatus = 'unchanged';

    if (row.deleted || row.proposedAction === 'DELETE') {
        changeStatus = 'deleted';
    } else if (row.proposedAction === 'ADD' || row.prePublishExists === false) {
        changeStatus = 'added';
    } else if (
        row.postPublishSha256 &&
        row.prePublishSha256 &&
        row.postPublishSha256 !== row.prePublishSha256
    ) {
        changeStatus = 'modified';
    } else if (row.proposedAction && row.proposedAction !== 'NO_CHANGE') {
        changeStatus = 'modified';
    }

    return {
        relativePath: row.relativePath,
        changeStatus,
        deleted: changeStatus === 'deleted',
        bundleIdentity: null,
        gitBlobId: row.postPublishGitBlobId || row.prePublishGitBlobId || null,
        sha256: row.postPublishSha256 || row.prePublishSha256 || null,
        byteLength: row.postPublishByteLength || row.prePublishByteLength || 0
    };
}

function attachBundleIdentity(session, entries) {
    const bundleByPathPrefix = new Map();

    for (const bundle of session.manifest?.bundles || []) {
        const dir = String(bundle.bundleDirectory || '').replace(/\\/g, '/');

        if (!dir) {
            continue;
        }

        bundleByPathPrefix.set(dir.endsWith('/') ? dir : `${dir}/`, bundle.bundleIdentity);
    }

    return entries.map((entry) => {
        let bundleIdentity = null;

        for (const [prefix, identity] of bundleByPathPrefix) {
            if (entry.relativePath.startsWith(prefix)) {
                bundleIdentity = identity;
                break;
            }
        }

        return { ...entry, bundleIdentity };
    });
}

async function performLwcPublishedFileReview(session, request = {}) {
    assertLwcRepositoryWriteAuthorized({ session });

    const mode = String(request.mode || REVIEW_MODE.LIST).toLowerCase();
    const context = resolveLwcReviewCommit(session, request);

    if (!context.pathInventory.length) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Publication path inventory is not available for review.'
        );
    }

    const base = {
        mergeKind: 'LWC',
        target: context.target,
        repository: {
            repoUrl: session.repoUrl,
            sourceBranch: session.sourceBranch
        },
        commitSha: context.commitSha,
        publicationId: session.publication?.publicationId || null
    };

    if (mode === REVIEW_MODE.LIST) {
        const files = attachBundleIdentity(
            session,
            context.pathInventory.map(mapInventoryRowToReviewEntry)
        );

        return {
            publishedFileReview: {
                ...base,
                mode: REVIEW_MODE.LIST,
                fileCount: files.length,
                files
            }
        };
    }

    if (mode !== REVIEW_MODE.CONTENT) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'publishedFileReview.mode must be list or content.'
        );
    }

    const relativePath = assertSafeRelativePath(request.relativePath);
    const allowed = context.pathInventory.find(
        (row) => normalizePosixRelativePath(row.relativePath) === relativePath
    );

    if (!allowed) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Requested path is outside the published publication scope.',
            { relativePath }
        );
    }

    return withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        const mapped = mapInventoryRowToReviewEntry(allowed);

        if (mapped.deleted) {
            return {
                publishedFileReview: {
                    ...base,
                    mode: REVIEW_MODE.CONTENT,
                    file: {
                        ...attachBundleIdentity(session, [mapped])[0],
                        exists: false,
                        content: null,
                        encoding: null,
                        truncated: false
                    }
                }
            };
        }

        const atCommit = await readTreeEntryAtRef(
            repoPath,
            context.commitSha,
            relativePath,
            runGit
        );

        if (!atCommit.exists) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.INVALID_REQUEST,
                'Published file is absent at the confirmed commit.',
                { relativePath, commitSha: context.commitSha }
            );
        }

        const bytes = await readGitBlobBytes(repoPath, atCommit.gitBlobId);
        const truncated = bytes.length > MAX_PREVIEW_TEXT_BYTES_PER_SIDE;
        const slice = truncated
            ? bytes.subarray(0, MAX_PREVIEW_TEXT_BYTES_PER_SIDE)
            : bytes;

        return {
            publishedFileReview: {
                ...base,
                mode: REVIEW_MODE.CONTENT,
                file: {
                    ...attachBundleIdentity(session, [mapped])[0],
                    exists: true,
                    gitBlobId: atCommit.gitBlobId,
                    sha256: atCommit.sha256,
                    byteLength: atCommit.byteLength,
                    encoding: 'utf-8',
                    content: slice.toString('utf8'),
                    truncated
                }
            }
        };
    });
}

function resolveApexReviewCommit(session, request = {}) {
    const target = String(request.target || 'PUBLISH').toUpperCase();
    const publish = session.publish || {};
    const revert = session.revert || {};
    const isRevert = target === 'REVERT';

    const authoritativeSha = isRevert
        ? revert.revertCommitSha || publish.publishedCommitSha
        : publish.publishedCommitSha;

    const requestedSha = String(request.commitSha || '').trim() || authoritativeSha;

    if (!requestedSha) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'Published commit SHA is not available for Apex review.'
        );
    }

    if (
        authoritativeSha &&
        requestedSha.toLowerCase() !== String(authoritativeSha).toLowerCase()
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH,
            'Requested commitSha does not match session publish state.',
            { requestedSha, authoritativeSha }
        );
    }

    const classes = isRevert
        ? revert.revertedClasses || []
        : publish.publishedClasses || [];

    return { target, commitSha: requestedSha, classes };
}

async function apexGitShowBytes(repoPath, commitSha, filePath) {
    const normalized = assertSafeRelativePath(filePath);

    try {
        const { stdout } = await execAsync(
            `git -C ${shellQuote(repoPath)} show ${shellQuote(`${commitSha}:${normalized}`)}`,
            { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 }
        );

        return Buffer.from(stdout);
    } catch (error) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'Unable to read Apex file at published commit.',
            { filePath: normalized, commitSha, cause: error.message }
        );
    }
}

async function performApexPublishedFileReview(session, request = {}) {
    const mode = String(request.mode || REVIEW_MODE.LIST).toLowerCase();
    const context = resolveApexReviewCommit(session, request);

    if (!context.classes.length) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'No published Apex classes are recorded for review.'
        );
    }

    const base = {
        mergeKind: 'APEX',
        target: context.target,
        repository: {
            repoUrl: session.repoUrl,
            sourceBranch: session.sourceBranch
        },
        commitSha: context.commitSha,
        mergeManifestId: session.manifest?.mergeManifestId || null
    };

    const files = context.classes.flatMap((entry) => {
        const paths = [{ relativePath: entry.filePath, metadataName: entry.metadataName }];

        const metaPath = entry.filePath.endsWith('.cls')
            ? `${entry.filePath}-meta.xml`
            : `${entry.filePath}-meta.xml`;

        paths.push({
            relativePath: metaPath,
            metadataName: entry.metadataName,
            companionMetadata: true
        });

        return paths;
    });

    if (mode === REVIEW_MODE.LIST) {
        return {
            publishedFileReview: {
                ...base,
                mode: REVIEW_MODE.LIST,
                fileCount: files.length,
                files: files.map((file) => ({
                    ...file,
                    changeStatus: 'modified',
                    deleted: false
                }))
            }
        };
    }

    const relativePath = assertSafeRelativePath(request.relativePath);
    const allowed = files.find((file) => file.relativePath === relativePath);

    if (!allowed) {
        throw new ApexMergeError(
            MERGE_ERROR.INVALID_REQUEST,
            'Requested path is outside published Apex scope.',
            { relativePath }
        );
    }

    return withFetchedRepository(session.repoUrl, async ({ repoPath }) => {
        const bytes = await apexGitShowBytes(
            repoPath,
            context.commitSha,
            relativePath
        );
        const truncated = bytes.length > MAX_PREVIEW_TEXT_BYTES_PER_SIDE;
        const slice = truncated
            ? bytes.subarray(0, MAX_PREVIEW_TEXT_BYTES_PER_SIDE)
            : bytes;

        return {
            publishedFileReview: {
                ...base,
                mode: REVIEW_MODE.CONTENT,
                file: {
                    ...allowed,
                    exists: true,
                    byteLength: bytes.length,
                    encoding: 'utf-8',
                    content: slice.toString('utf8'),
                    truncated
                }
            }
        };
    });
}

async function readLwcPublishedFileBytes(session, commitSha, relativePath) {
    assertLwcRepositoryWriteAuthorized({ session });
    const normalized = assertSafeRelativePath(relativePath);

    return withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        const atCommit = await readTreeEntryAtRef(repoPath, commitSha, normalized);

        if (!atCommit.exists) {
            return null;
        }

        return readGitBlobBytes(repoPath, atCommit.gitBlobId);
    });
}

async function readApexPublishedFileBytes(session, commitSha, relativePath) {
    return withFetchedRepository(session.repoUrl, async ({ repoPath }) => {
        try {
            return await apexGitShowBytes(repoPath, commitSha, relativePath);
        } catch {
            return null;
        }
    });
}

module.exports = {
    REVIEW_MODE,
    performLwcPublishedFileReview,
    performApexPublishedFileReview,
    resolveLwcReviewCommit,
    resolveApexReviewCommit,
    mapInventoryRowToReviewEntry,
    readLwcPublishedFileBytes,
    readApexPublishedFileBytes
};