'use strict';

const crypto = require('crypto');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);

const METADATA_TYPE = 'LightningComponentBundle';

const INVENTORY_ERROR = {
    INVALID_INPUT: 'LWC_INVENTORY_INVALID_INPUT',
    INVALID_COMMIT: 'LWC_INVENTORY_INVALID_COMMIT',
    INVALID_BUNDLE_DIRECTORY: 'LWC_INVENTORY_INVALID_BUNDLE_DIRECTORY',
    INVALID_MERGE_BASE: 'LWC_INVENTORY_INVALID_MERGE_BASE',
    BUNDLE_NOT_FOUND: 'LWC_INVENTORY_BUNDLE_NOT_FOUND',
    UNSUPPORTED_GIT_ENTRY: 'LWC_INVENTORY_UNSUPPORTED_GIT_ENTRY',
    GIT_ERROR: 'LWC_INVENTORY_GIT_ERROR'
};

const CHANGE_CLASSIFICATION = {
    UNCHANGED: 'UNCHANGED',
    SOURCE_MODIFIED: 'SOURCE_MODIFIED',
    DESTINATION_MODIFIED: 'DESTINATION_MODIFIED',
    BOTH_MODIFIED_IDENTICALLY: 'BOTH_MODIFIED_IDENTICALLY',
    BOTH_MODIFIED_DIFFERENTLY: 'BOTH_MODIFIED_DIFFERENTLY',
    SOURCE_ADDED: 'SOURCE_ADDED',
    DESTINATION_ADDED: 'DESTINATION_ADDED',
    BOTH_ADDED_IDENTICALLY: 'BOTH_ADDED_IDENTICALLY',
    BOTH_ADDED_DIFFERENTLY: 'BOTH_ADDED_DIFFERENTLY',
    SOURCE_DELETED: 'SOURCE_DELETED',
    DESTINATION_DELETED: 'DESTINATION_DELETED',
    SOURCE_DELETED_DESTINATION_MODIFIED: 'SOURCE_DELETED_DESTINATION_MODIFIED',
    DESTINATION_DELETED_SOURCE_MODIFIED: 'DESTINATION_DELETED_SOURCE_MODIFIED',
    BOTH_DELETED: 'BOTH_DELETED'
};

class LwcMergeInventoryError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     * @param {object} [details]
     */
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'LwcMergeInventoryError';
        this.code = code;
        this.details = details;
    }
}

const GIT_EXEC_OPTS = {
    maxBuffer: 64 * 1024 * 1024
};

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function assertNonEmptyString(value, fieldName) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_INPUT,
            `${fieldName} is required.`
        );
    }
}

function validateCommitSha(sha, fieldName) {
    assertNonEmptyString(sha, fieldName);
    const normalized = sha.trim().toLowerCase();

    if (!COMMIT_SHA_PATTERN.test(normalized)) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_COMMIT,
            `${fieldName} must be a 40-character Git commit SHA.`,
            { fieldName, sha }
        );
    }

    return normalized;
}

function validateBundleDirectory(bundleDirectory, metadataName) {
    assertNonEmptyString(bundleDirectory, 'bundleDirectory');
    assertNonEmptyString(metadataName, 'metadataName');

    const normalized = normalizePosixPath(bundleDirectory).replace(/\/$/, '');

    if (path.isAbsolute(normalized) || /^[a-zA-Z]:\//.test(normalized)) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY,
            'bundleDirectory must be a repository-relative path.'
        );
    }

    if (normalized.includes('..') || normalized.split('/').includes('..')) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY,
            'bundleDirectory must not contain parent-directory traversal.'
        );
    }

    if (!normalized.includes('/lwc/')) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY,
            'bundleDirectory must be under an lwc package folder.'
        );
    }

    const lastSegment = normalized.split('/').pop();

    if (lastSegment !== metadataName) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY,
            'bundleDirectory final segment must match metadataName.',
            { bundleDirectory: normalized, metadataName }
        );
    }

    return normalized;
}

async function runGitBuffer(repoPath, args) {
    try {
        const result = await execFileAsync('git', ['-C', repoPath, ...args], {
            ...GIT_EXEC_OPTS,
            encoding: 'buffer'
        });

        return result.stdout;
    } catch (error) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.GIT_ERROR,
            'Git command failed.',
            {
                args,
                stderr: error.stderr?.toString?.() || error.stderr,
                message: error.message
            }
        );
    }
}

async function assertCommitExists(repoPath, sha, fieldName) {
    try {
        await execFileAsync(
            'git',
            ['-C', repoPath, 'cat-file', '-e', `${sha}^{commit}`],
            GIT_EXEC_OPTS
        );
    } catch (error) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_COMMIT,
            `${fieldName} does not resolve to a commit in the repository.`,
            { sha, fieldName }
        );
    }
}

async function assertMergeBaseIsAncestor(repoPath, baseSha, sourceSha, destinationSha) {
    const checks = [
        { ancestor: baseSha, commit: sourceSha, label: 'sourceSha' },
        { ancestor: baseSha, commit: destinationSha, label: 'destinationSha' }
    ];

    for (const { ancestor, commit, label } of checks) {
        try {
            await execFileAsync(
                'git',
                [
                    '-C',
                    repoPath,
                    'merge-base',
                    '--is-ancestor',
                    ancestor,
                    commit
                ],
                GIT_EXEC_OPTS
            );
        } catch (error) {
            throw new LwcMergeInventoryError(
                INVENTORY_ERROR.INVALID_MERGE_BASE,
                `baseSha is not a common ancestor of ${label}.`,
                { baseSha, commit, label }
            );
        }
    }
}

/**
 * Parse `git ls-tree -r -z` output.
 * @param {Buffer} buffer
 * @returns {{ mode: string, type: string, object: string, path: string }[]}
 */
function parseLsTreeEntries(buffer) {
    const entries = [];
    const raw = buffer.toString('binary');
    const records = raw.split('\0').filter(Boolean);

    for (const record of records) {
        const tabIndex = record.indexOf('\t');

        if (tabIndex === -1) {
            continue;
        }

        const meta = record.slice(0, tabIndex);
        const filePath = record.slice(tabIndex + 1);
        const parts = meta.split(/\s+/);

        if (parts.length < 3) {
            continue;
        }

        const [mode, type, object] = parts;

        entries.push({
            mode,
            type,
            object,
            path: normalizePosixPath(filePath)
        });
    }

    return entries;
}

function isPathInsideBundleDirectory(filePath, bundleDirectory) {
    const normalizedPath = normalizePosixPath(filePath);
    const normalizedBundle = normalizePosixPath(bundleDirectory);

    if (normalizedPath === normalizedBundle) {
        return true;
    }

    const prefix = `${normalizedBundle}/`;

    if (!normalizedPath.startsWith(prefix)) {
        return false;
    }

    const remainder = normalizedPath.slice(prefix.length);

    if (!remainder || remainder.startsWith('../') || remainder.includes('/../')) {
        return false;
    }

    return true;
}

function assertSupportedGitEntry(entry) {
    if (entry.type === 'commit') {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.UNSUPPORTED_GIT_ENTRY,
            'Git submodules are not supported inside LWC bundle inventory.',
            { path: entry.path }
        );
    }

    if (entry.mode === '120000') {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.UNSUPPORTED_GIT_ENTRY,
            'Git symlinks are not supported inside LWC bundle inventory.',
            { path: entry.path }
        );
    }

    if (entry.type !== 'blob') {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.UNSUPPORTED_GIT_ENTRY,
            'Unsupported Git tree entry type for bundle file inventory.',
            { path: entry.path, type: entry.type, mode: entry.mode }
        );
    }
}

async function listBundlePathsAtCommit(repoPath, sha, bundleDirectory) {
    const stdout = await runGitBuffer(repoPath, [
        'ls-tree',
        '-r',
        '-z',
        sha,
        '--',
        bundleDirectory
    ]);

    const entries = parseLsTreeEntries(stdout);
    const byPath = new Map();

    for (const entry of entries) {
        if (!isPathInsideBundleDirectory(entry.path, bundleDirectory)) {
            continue;
        }

        assertSupportedGitEntry(entry);
        byPath.set(entry.path, entry);
    }

    return byPath;
}

function classifyContentKind(buffer) {
    if (!buffer || buffer.length === 0) {
        return 'EMPTY';
    }

    if (buffer.includes(0)) {
        return 'BINARY';
    }

    const asUtf8 = buffer.toString('utf8');
    const roundTrip = Buffer.from(asUtf8, 'utf8');

    if (!roundTrip.equals(buffer)) {
        return 'BINARY';
    }

    return 'TEXT';
}

function sha256Buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function readGitBlob(repoPath, blobId, blobCache) {
    if (blobCache.has(blobId)) {
        return blobCache.get(blobId);
    }

    const buffer = await runGitBuffer(repoPath, ['cat-file', 'blob', blobId]);
    const contentKind = classifyContentKind(buffer);
    const digest = {
        blobId,
        sha256: sha256Buffer(buffer),
        byteLength: buffer.length,
        contentKind
    };

    blobCache.set(blobId, digest);

    return digest;
}

function inferFileType(bundleRelativePath) {
    const baseName = path.posix.basename(bundleRelativePath);
    const extension = baseName.includes('.')
        ? baseName.slice(baseName.lastIndexOf('.') + 1).toLowerCase()
        : '';

    const map = {
        js: 'javascript',
        html: 'html',
        css: 'css',
        xml: 'xml',
        svg: 'svg',
        json: 'json',
        md: 'markdown',
        txt: 'text',
        png: 'png',
        jpg: 'image',
        jpeg: 'image',
        gif: 'image',
        woff: 'font',
        woff2: 'font',
        ttf: 'font'
    };

    return map[extension] || (extension ? extension : 'unknown');
}

function contentEqual(a, b) {
    if (!a.exists || !b.exists) {
        return false;
    }

    return a.sha256 === b.sha256 && a.mode === b.mode;
}

function classifyFileChange(base, source, destination) {
    const b = base.exists;
    const s = source.exists;
    const d = destination.exists;

    if (b && s && d) {
        if (
            base.sha256 === source.sha256 &&
            source.sha256 === destination.sha256 &&
            base.mode === source.mode &&
            source.mode === destination.mode
        ) {
            return CHANGE_CLASSIFICATION.UNCHANGED;
        }

        if (base.sha256 === source.sha256 && base.mode === source.mode) {
            return CHANGE_CLASSIFICATION.DESTINATION_MODIFIED;
        }

        if (base.sha256 === destination.sha256 && base.mode === destination.mode) {
            return CHANGE_CLASSIFICATION.SOURCE_MODIFIED;
        }

        if (
            source.sha256 === destination.sha256 &&
            source.mode === destination.mode
        ) {
            return CHANGE_CLASSIFICATION.BOTH_MODIFIED_IDENTICALLY;
        }

        return CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY;
    }

    if (!b && s && !d) {
        return CHANGE_CLASSIFICATION.SOURCE_ADDED;
    }

    if (!b && !s && d) {
        return CHANGE_CLASSIFICATION.DESTINATION_ADDED;
    }

    if (!b && s && d) {
        return contentEqual(source, destination)
            ? CHANGE_CLASSIFICATION.BOTH_ADDED_IDENTICALLY
            : CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY;
    }

    if (b && !s && !d) {
        return CHANGE_CLASSIFICATION.BOTH_DELETED;
    }

    if (b && !s && d) {
        return contentEqual(base, destination)
            ? CHANGE_CLASSIFICATION.SOURCE_DELETED
            : CHANGE_CLASSIFICATION.SOURCE_DELETED_DESTINATION_MODIFIED;
    }

    if (b && s && !d) {
        return contentEqual(base, source)
            ? CHANGE_CLASSIFICATION.DESTINATION_DELETED
            : CHANGE_CLASSIFICATION.DESTINATION_DELETED_SOURCE_MODIFIED;
    }

    return CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY;
}

function missingRefSnapshot() {
    return { exists: false };
}

async function buildRefSnapshot(repoPath, entry, blobCache) {
    if (!entry) {
        return missingRefSnapshot();
    }

    const blobMeta = await readGitBlob(repoPath, entry.object, blobCache);

    return {
        exists: true,
        blobId: blobMeta.blobId,
        sha256: blobMeta.sha256,
        byteLength: blobMeta.byteLength,
        mode: entry.mode,
        contentKind: blobMeta.contentKind
    };
}

function bundleRelativePath(relativePath, bundleDirectory) {
    const prefix = `${normalizePosixPath(bundleDirectory)}/`;

    if (relativePath === bundleDirectory) {
        return '';
    }

    return relativePath.startsWith(prefix)
        ? relativePath.slice(prefix.length)
        : path.posix.basename(relativePath);
}

function resolveSelectionState(relativePath, selectedFilePaths) {
    if (selectedFilePaths === undefined) {
        return null;
    }

    if (!Array.isArray(selectedFilePaths)) {
        return null;
    }

    const normalized = normalizePosixPath(relativePath);
    const selectedSet = new Set(
        selectedFilePaths.map((item) => normalizePosixPath(item))
    );

    return selectedSet.has(normalized);
}

/**
 * Build a complete LightningComponentBundle inventory across pinned Git commits.
 *
 * @param {object} params
 * @param {string} params.repoPath
 * @param {string} params.baseSha
 * @param {string} params.sourceSha
 * @param {string} params.destinationSha
 * @param {string} params.metadataName
 * @param {string} params.bundleDirectory
 * @param {string[]|undefined} params.selectedFilePaths
 */
async function buildLwcBundleInventory({
    repoPath,
    baseSha,
    sourceSha,
    destinationSha,
    metadataName,
    bundleDirectory,
    selectedFilePaths
} = {}) {
    assertNonEmptyString(repoPath, 'repoPath');

    const normalizedBaseSha = validateCommitSha(baseSha, 'baseSha');
    const normalizedSourceSha = validateCommitSha(sourceSha, 'sourceSha');
    const normalizedDestinationSha = validateCommitSha(
        destinationSha,
        'destinationSha'
    );
    const normalizedBundleDirectory = validateBundleDirectory(
        bundleDirectory,
        metadataName
    );

    await Promise.all([
        assertCommitExists(repoPath, normalizedBaseSha, 'baseSha'),
        assertCommitExists(repoPath, normalizedSourceSha, 'sourceSha'),
        assertCommitExists(repoPath, normalizedDestinationSha, 'destinationSha')
    ]);

    await assertMergeBaseIsAncestor(
        repoPath,
        normalizedBaseSha,
        normalizedSourceSha,
        normalizedDestinationSha
    );

    const [baseMap, sourceMap, destinationMap] = await Promise.all([
        listBundlePathsAtCommit(repoPath, normalizedBaseSha, normalizedBundleDirectory),
        listBundlePathsAtCommit(
            repoPath,
            normalizedSourceSha,
            normalizedBundleDirectory
        ),
        listBundlePathsAtCommit(
            repoPath,
            normalizedDestinationSha,
            normalizedBundleDirectory
        )
    ]);

    const unionPaths = new Set([
        ...baseMap.keys(),
        ...sourceMap.keys(),
        ...destinationMap.keys()
    ]);

    if (unionPaths.size === 0) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.BUNDLE_NOT_FOUND,
            'Bundle directory contains no tracked files at base, source, or destination commits.',
            { bundleDirectory: normalizedBundleDirectory }
        );
    }

    const sortedPaths = [...unionPaths].sort((a, b) => a.localeCompare(b));
    const blobCache = new Map();
    const files = [];

    for (const relativePath of sortedPaths) {
        const [baseSnapshot, sourceSnapshot, destinationSnapshot] =
            await Promise.all([
                buildRefSnapshot(repoPath, baseMap.get(relativePath), blobCache),
                buildRefSnapshot(repoPath, sourceMap.get(relativePath), blobCache),
                buildRefSnapshot(
                    repoPath,
                    destinationMap.get(relativePath),
                    blobCache
                )
            ]);

        files.push({
            relativePath,
            bundleRelativePath: bundleRelativePath(
                relativePath,
                normalizedBundleDirectory
            ),
            fileType: inferFileType(
                bundleRelativePath(relativePath, normalizedBundleDirectory)
            ),
            selectedForDeployment: resolveSelectionState(
                relativePath,
                selectedFilePaths
            ),
            changeClassification: classifyFileChange(
                baseSnapshot,
                sourceSnapshot,
                destinationSnapshot
            ),
            base: baseSnapshot,
            source: sourceSnapshot,
            destination: destinationSnapshot
        });
    }

    return {
        metadataType: METADATA_TYPE,
        metadataName,
        bundleDirectory: normalizedBundleDirectory,
        gitPins: {
            baseSha: normalizedBaseSha,
            sourceSha: normalizedSourceSha,
            destinationSha: normalizedDestinationSha
        },
        files,
        summary: {
            totalFiles: files.length
        }
    };
}

/**
 * Read exact Git blob bytes for merge preview integrity checks.
 * @param {string} repoPath
 * @param {string} blobId
 * @returns {Promise<Buffer>}
 */
async function readBlobBytesById(repoPath, blobId) {
    assertNonEmptyString(repoPath, 'repoPath');
    assertNonEmptyString(blobId, 'blobId');

    return runGitBuffer(repoPath, ['cat-file', 'blob', blobId]);
}

/**
 * @param {Buffer} buffer
 * @param {{ exists?: boolean, sha256?: string, blobId?: string }} snapshot
 */
function verifyBufferMatchesInventorySnapshot(buffer, snapshot) {
    if (!snapshot?.exists) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_INPUT,
            'Cannot verify content for a missing inventory snapshot.',
            { blobId: snapshot?.blobId }
        );
    }

    const actual = sha256Buffer(buffer);

    if (actual !== snapshot.sha256) {
        throw new LwcMergeInventoryError(
            INVENTORY_ERROR.INVALID_INPUT,
            'Retrieved blob bytes do not match inventory SHA-256.',
            {
                blobId: snapshot.blobId,
                expectedSha256: snapshot.sha256,
                actualSha256: actual
            }
        );
    }

    return true;
}

module.exports = {
    buildLwcBundleInventory,
    LwcMergeInventoryError,
    INVENTORY_ERROR,
    CHANGE_CLASSIFICATION,
    // exported for unit tests
    classifyFileChange,
    classifyContentKind,
    parseLsTreeEntries,
    isPathInsideBundleDirectory,
    assertSupportedGitEntry,
    sha256Buffer,
    validateBundleDirectory,
    readBlobBytesById,
    verifyBufferMatchesInventorySnapshot
};