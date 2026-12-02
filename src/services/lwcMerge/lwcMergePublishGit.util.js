'use strict';

const fs = require('fs');
const path = require('path');
const util = require('util');
const crypto = require('crypto');
const { spawn } = require('child_process');
const {
    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
    GIT_SUBPROCESS_MAX_BUFFER_BYTES,
    runGitShellInRepo
} = require('./lwcMergeGitSubprocess.util');

const { shellQuote } = require('../apexMerge/apexMergeGit.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    isDisposableGitAuthorizationActive,
    fetchAuthorizedDisposableRemote
} = require('./lwcMergePublishAuth.util');

const execFileAsync = util.promisify(require('child_process').execFile);
const lstat = util.promisify(fs.lstat);

const SUPPORTED_BLOB_MODES = new Set(['100644', '100755', '100664']);
const mkdir = util.promisify(fs.mkdir);
const writeFile = util.promisify(fs.writeFile);
const readFile = util.promisify(fs.readFile);
const unlink = util.promisify(fs.unlink);
const stat = util.promisify(fs.stat);

const GIT_PUBLISH_USER_EMAIL = 'lwc-merge-publish@system.local';
const GIT_PUBLISH_USER_NAME = 'LWC Merge Publish';
/** Wall-clock bound for git hash-object --stdin (sealed artifacts cap at 5 MiB). */
const WRITE_GIT_BLOB_TIMEOUT_MS = 120_000;
const WRITE_GIT_BLOB_MAX_STREAM_BYTES = 50 * 1024 * 1024;

function isValidGitObjectId(objectId) {
    const normalized = String(objectId || '').trim().toLowerCase();

    return (
        /^[0-9a-f]{40}$/.test(normalized) || /^[0-9a-f]{64}$/.test(normalized)
    );
}

async function runGit(repoPath, command, options = {}) {
    const timeoutMs = options.timeoutMs ?? GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS;
    const maxBuffer = options.maxBuffer ?? GIT_SUBPROCESS_MAX_BUFFER_BYTES;

    return runGitShellInRepo(repoPath, command, {
        ...options,
        timeoutMs,
        maxBuffer,
        operation: options.operation || 'runGit'
    });
}

function assertCommandDoesNotForcePush(command) {
    if (/--force\b|--force-with-lease\b|-f\b/.test(String(command))) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Force push is not permitted for LWC publish.'
        );
    }
}

function normalizeBranchRef(branch) {
    return String(branch || '').replace(/^origin\//, '');
}

function normalizePosixRelativePath(relativePath) {
    const normalized = String(relativePath || '')
        .trim()
        .replace(/\\/g, '/');

    if (
        !normalized ||
        normalized.startsWith('/') ||
        normalized.includes('..') ||
        path.posix.isAbsolute(normalized)
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_PATH_NOT_ALLOWED,
            `Path is not allowed for publication: ${relativePath}`
        );
    }

    return normalized;
}

function assertPathWithinBundleDirectory(relativePath, bundleDirectory) {
    const normalizedPath = normalizePosixRelativePath(relativePath);
    const normalizedBundle = normalizePosixRelativePath(bundleDirectory);

    if (
        normalizedPath !== normalizedBundle &&
        !normalizedPath.startsWith(`${normalizedBundle}/`)
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_PATH_NOT_ALLOWED,
            `Path ${relativePath} is outside bundle directory ${bundleDirectory}.`
        );
    }

    return normalizedPath;
}

async function configureLocalGitIdentity(repoPath, git = runGit) {
    await git(repoPath, `config user.email ${shellQuote(GIT_PUBLISH_USER_EMAIL)}`);
    await git(repoPath, `config user.name ${shellQuote(GIT_PUBLISH_USER_NAME)}`);
    await git(repoPath, 'config core.autocrlf false');
}

async function revParseHead(repoPath, ref, git = runGit) {
    return String(
        await git(repoPath, `rev-parse ${shellQuote(ref)}`)
    ).trim();
}

async function sha256File(filePath) {
    const buffer = await readFile(filePath);
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function isAncestor(repoPath, ancestorSha, descendantSha, git = runGit) {
    try {
        await git(
            repoPath,
            `merge-base --is-ancestor ${shellQuote(ancestorSha)} ${shellQuote(descendantSha)}`
        );
        return true;
    } catch (error) {
        return false;
    }
}

function assertSupportedGitMode(mode) {
    const normalized = String(mode || '100644');

    if (!SUPPORTED_BLOB_MODES.has(normalized)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_UNSUPPORTED_GIT_MODE,
            `Unsupported Git file mode: ${normalized}.`,
            { mode: normalized }
        );
    }

    return normalized;
}

async function readGitBlobBytes(repoPath, objectId) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'cat-file', '-p', objectId],
        { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
    );

    return Buffer.from(stdout);
}

function hashObjectFromStdin(repoPath, bytes, { write = false, operation = 'hashObjectFromStdin' } = {}) {
    const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const args = ['-C', repoPath, 'hash-object'];

    if (write) {
        args.push('-w');
    }

    args.push('--stdin');

    return new Promise((resolve, reject) => {
        let settled = false;
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timeoutHandle = null;

        const settle = (fn) => {
            if (settled) {
                return;
            }

            settled = true;

            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
            }

            fn();
        };

        const rejectGitError = (message, details = {}) => {
            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        message,
                        { operation, ...details }
                    )
                )
            );
        };

        const child = spawn('git', args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });

        timeoutHandle = setTimeout(() => {
            child.kill();
            rejectGitError('Git hash-object timed out during LWC publish.', {
                timeoutMs: WRITE_GIT_BLOB_TIMEOUT_MS,
                cause: 'timeout'
            });
        }, WRITE_GIT_BLOB_TIMEOUT_MS);

        const appendStreamChunk = (chunks, chunk, getLength, setLength, label) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

            setLength(getLength() + buffer.length);

            if (getLength() > WRITE_GIT_BLOB_MAX_STREAM_BYTES) {
                child.kill();
                rejectGitError('Git hash-object output exceeded allowed size.', {
                    stream: label
                });
                return;
            }

            chunks.push(buffer);
        };

        child.stdout.on('data', (chunk) => {
            appendStreamChunk(
                stdoutChunks,
                chunk,
                () => stdoutBytes,
                (next) => {
                    stdoutBytes = next;
                },
                'stdout'
            );
        });

        child.stderr.on('data', (chunk) => {
            appendStreamChunk(
                stderrChunks,
                chunk,
                () => stderrBytes,
                (next) => {
                    stderrBytes = next;
                },
                'stderr'
            );
        });

        child.on('error', (error) => {
            rejectGitError('Git hash-object failed to spawn.', {
                cause: String(error.message || error).slice(0, 500)
            });
        });

        child.stdin.on('error', (error) => {
            if (error && error.code === 'EPIPE') {
                return;
            }

            rejectGitError('Git hash-object stdin error.', {
                cause: String(error?.message || error).slice(0, 500)
            });
        });

        child.on('close', (code, signal) => {
            const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
            const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();

            if (code !== 0 || signal) {
                rejectGitError('Git command failed during LWC publish.', {
                    cause: String(
                        stderr || `exit code ${code ?? 'null'} signal ${signal ?? 'null'}`
                    ).slice(0, 500)
                });
                return;
            }

            if (!isValidGitObjectId(stdout)) {
                rejectGitError('Git hash-object returned an invalid object id.', {
                    objectIdPreview: stdout.slice(0, 80)
                });
                return;
            }

            settle(() => resolve(stdout));
        });

        try {
            child.stdin.end(payload);
        } catch (error) {
            rejectGitError('Git hash-object stdin write failed.', {
                cause: String(error.message || error).slice(0, 500)
            });
        }
    });
}

async function computeGitBlobObjectId(repoPath, bytes) {
    return hashObjectFromStdin(repoPath, bytes, {
        write: false,
        operation: 'computeGitBlobObjectId'
    });
}

const LS_TREE_PATH_DECODER = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true
});

function decodeLosslessUtf8Path(pathBytes) {
    let entryPath;

    try {
        entryPath = LS_TREE_PATH_DECODER.decode(pathBytes);
    } catch (error) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Malformed git ls-tree record: path is not valid UTF-8.',
            { cause: String(error?.message || error).slice(0, 200) }
        );
    }

    const roundTrip = Buffer.from(entryPath, 'utf8');

    if (roundTrip.length !== pathBytes.length || !roundTrip.equals(pathBytes)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Malformed git ls-tree record: path is not losslessly representable as UTF-8.',
            { byteLength: pathBytes.length }
        );
    }

    return entryPath;
}

function parseRecursiveLsTreeZOutput(stdout) {
    if (!Buffer.isBuffer(stdout)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Git ls-tree output was not returned as a binary buffer.',
            { typeofStdout: typeof stdout }
        );
    }

    if (stdout.length === 0) {
        return new Map();
    }

    const map = new Map();
    let start = 0;
    let sawNonNulByte = false;

    const parseRecord = (recordBuf) => {
        if (recordBuf.length === 0) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: empty entry.',
                {}
            );
        }

        sawNonNulByte = true;

        const tabIndex = recordBuf.indexOf(0x09);

        if (tabIndex < 0) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: missing path separator.',
                {}
            );
        }

        const meta = recordBuf.subarray(0, tabIndex).toString('utf8');
        const entryPath = decodeLosslessUtf8Path(recordBuf.subarray(tabIndex + 1));

        if (!entryPath) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: missing path.',
                {}
            );
        }

        if (entryPath.includes('\u0000')) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: path contains a NUL byte.',
                { pathPreview: entryPath.slice(0, 120) }
            );
        }

        const parts = meta.split(/\s+/);

        if (parts.length < 3) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: incomplete metadata.',
                { meta }
            );
        }

        const mode = parts[0];
        const type = parts[1];
        const gitObjectId = parts[2];

        if (!/^\d{6}$/.test(mode)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: invalid mode.',
                { mode, path: entryPath }
            );
        }

        if (!type) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: missing object type.',
                { path: entryPath }
            );
        }

        if (!isValidGitObjectId(gitObjectId)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree record: invalid Git object id.',
                { path: entryPath, gitObjectId }
            );
        }

        if (map.has(entryPath)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                'Malformed git ls-tree output: duplicate tree path.',
                { path: entryPath }
            );
        }

        map.set(entryPath, {
            mode: String(mode),
            type: String(type),
            gitObjectId: String(gitObjectId).toLowerCase()
        });
    };

    for (let index = 0; index < stdout.length; index += 1) {
        if (stdout[index] !== 0) {
            continue;
        }

        parseRecord(stdout.subarray(start, index));
        start = index + 1;
    }

    if (start < stdout.length) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Truncated git ls-tree output: final record is missing a NUL delimiter.',
            { trailingBytes: stdout.length - start }
        );
    }

    if (sawNonNulByte && map.size === 0) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Git ls-tree output could not be parsed into tree entries.',
            { byteLength: stdout.length }
        );
    }

    return map;
}

async function listRecursiveTreeEntryMap(repoPath, ref, git = runGit) {
    const normalizedRef = String(ref || '').trim();

    if (!normalizedRef) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Git ls-tree requires a commit or tree ref.',
            {}
        );
    }

    let stdout;

    try {
        ({ stdout } = await execFileAsync(
            'git',
            ['-C', repoPath, 'ls-tree', '-r', '-z', '--full-name', normalizedRef],
            { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
        ));
    } catch (error) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
            'Git ls-tree failed during recursive tree listing.',
            { cause: String(error.stderr || error.message || '').slice(0, 500) }
        );
    }

    return parseRecursiveLsTreeZOutput(stdout);
}

async function writeGitBlob(repoPath, bytes) {
    return hashObjectFromStdin(repoPath, bytes, {
        write: true,
        operation: 'writeGitBlob'
    });
}

async function readTreeEntryAtRef(repoPath, ref, filePath, git = runGit) {
    const normalizedPath = normalizePosixRelativePath(filePath);

    try {
        const output = String(
            await git(
                repoPath,
                `ls-tree ${shellQuote(ref)} ${shellQuote(normalizedPath)}`
            )
        ).trim();

        const match = output.match(/^(\d+)\s+blob\s+([0-9a-f]{40})\s+/);

        if (!match) {
            return { exists: false, sha256: null, byteLength: 0, mode: null, gitBlobId: null };
        }

        const mode = match[1];
        const gitBlobId = match[2];
        const bytes = await readGitBlobBytes(repoPath, gitBlobId);

        return {
            exists: true,
            mode,
            gitBlobId,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
            byteLength: bytes.length
        };
    } catch (error) {
        return { exists: false, sha256: null, byteLength: 0, mode: null, gitBlobId: null };
    }
}

async function showBlobSha256AtRef(repoPath, ref, filePath, git = runGit) {
    return readTreeEntryAtRef(repoPath, ref, filePath, git);
}

async function readIndexEntry(repoPath, relativePath, git = runGit) {
    const normalizedPath = normalizePosixRelativePath(relativePath);

    const output = String(
        await git(repoPath, `ls-files -s -- ${shellQuote(normalizedPath)}`)
    ).trim();

    if (!output) {
        return { exists: false };
    }

    const parts = output.split(/\s+/);

    if (parts.length < 4) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
            `Unable to parse index entry for ${relativePath}.`
        );
    }

    if (parts[2] !== '0') {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
            `Unmerged index entry for ${relativePath}.`,
            { stage: parts[2] }
        );
    }

    return {
        exists: true,
        mode: parts[0],
        gitBlobId: parts[1],
        stage: parts[2],
        path: parts.slice(3).join(' ').replace(/\\/g, '/')
    };
}

async function readStagedBlobBytes(repoPath, relativePath, git = runGit) {
    const normalizedPath = normalizePosixRelativePath(relativePath);

    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-C', repoPath, 'show', `:${normalizedPath}`],
            { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
        );

        return Buffer.from(stdout);
    } catch (error) {
        return null;
    }
}

async function stageBlobAtPath(
    repoPath,
    relativePath,
    bytes,
    mode,
    git = runGit
) {
    const normalizedPath = normalizePosixRelativePath(relativePath);
    const gitMode = assertSupportedGitMode(mode);
    const gitBlobId = await writeGitBlob(repoPath, bytes);

    await git(
        repoPath,
        `update-index --add --cacheinfo ${gitMode},${gitBlobId},${shellQuote(
            normalizedPath
        )}`
    );

    return gitBlobId;
}

async function stageDeletionAtPath(repoPath, relativePath, git = runGit) {
    const normalizedPath = normalizePosixRelativePath(relativePath);

    await git(
        repoPath,
        `update-index --force-remove -- ${shellQuote(normalizedPath)}`
    );
}

async function assertPathIsNotSymlink(repoPath, relativePath) {
    const absolute = path.join(repoPath, ...relativePath.split('/'));

    try {
        const stats = await lstat(absolute);

        if (stats.isSymbolicLink()) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_PATH_NOT_ALLOWED,
                `Symlink paths are not allowed for publication: ${relativePath}.`
            );
        }
    } catch (error) {
        if (error instanceof LwcMergeSessionError) {
            throw error;
        }

        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
}

async function listStagedPaths(repoPath, git = runGit) {
    const output = String(await git(repoPath, 'diff --cached --name-only')).trim();

    if (!output) {
        return [];
    }

    return output.split('\n').map((entry) => entry.replace(/\\/g, '/'));
}

async function fetchOriginForPublication(repoPath, git = runGit) {
    if (isDisposableGitAuthorizationActive()) {
        await fetchAuthorizedDisposableRemote(repoPath);
        return;
    }

    await git(repoPath, 'fetch origin');
}

async function checkoutSourceAtPin(
    repoPath,
    sourceBranch,
    sourceHeadSha,
    git = runGit
) {
    const branch = normalizeBranchRef(sourceBranch);
    await fetchOriginForPublication(repoPath, git);
    await git(
        repoPath,
        `checkout -B ${shellQuote(branch)} ${shellQuote(sourceHeadSha)}`
    );
}

async function stageExplicitPaths(repoPath, paths, git = runGit) {
    if (!paths.length) {
        return;
    }

    const quoted = paths.map((entry) => shellQuote(entry)).join(' ');
    await git(repoPath, `add -- ${quoted}`);
}

async function listStagedPathStatuses(repoPath, git = runGit) {
    const output = String(
        await git(repoPath, 'diff --cached --name-status')
    ).trim();

    if (!output) {
        return [];
    }

    return output.split('\n').map((line) => {
        const [status, ...rest] = line.split('\t');
        return { status, path: rest.join('\t') };
    });
}

module.exports = {
    runGit,
    fetchOriginForPublication,
    computeGitBlobObjectId,
    listRecursiveTreeEntryMap,
    parseRecursiveLsTreeZOutput,
    assertCommandDoesNotForcePush,
    normalizeBranchRef,
    normalizePosixRelativePath,
    assertPathWithinBundleDirectory,
    configureLocalGitIdentity,
    revParseHead,
    sha256File,
    isAncestor,
    showBlobSha256AtRef,
    readTreeEntryAtRef,
    readIndexEntry,
    readStagedBlobBytes,
    readGitBlobBytes,
    writeGitBlob,
    stageBlobAtPath,
    stageDeletionAtPath,
    assertSupportedGitMode,
    assertPathIsNotSymlink,
    checkoutSourceAtPin,
    stageExplicitPaths,
    listStagedPathStatuses,
    listStagedPaths,
    mkdir,
    writeFile,
    readFile,
    unlink,
    stat,
    SUPPORTED_BLOB_MODES,
    WRITE_GIT_BLOB_TIMEOUT_MS,
    WRITE_GIT_BLOB_MAX_STREAM_BYTES,
    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
    GIT_SUBPROCESS_MAX_BUFFER_BYTES,
    isValidGitObjectId
};