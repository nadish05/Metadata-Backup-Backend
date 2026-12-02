'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const {
    writeGitBlob,
    computeGitBlobObjectId,
    readGitBlobBytes,
    isValidGitObjectId,
    listRecursiveTreeEntryMap,
    parseRecursiveLsTreeZOutput
} = require('./lwcMergePublishGit.util');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

let passCount = 0;
let failCount = 0;

const BINARY_ALL_BYTES = Buffer.alloc(256);

for (let index = 0; index < 256; index += 1) {
    BINARY_ALL_BYTES[index] = index;
}

const PAYLOAD_CASES = [
    { name: 'empty buffer', bytes: Buffer.alloc(0) },
    { name: 'ascii text', bytes: Buffer.from('hello ascii', 'utf8') },
    {
        name: 'utf-8 supplementary character',
        bytes: Buffer.from('𝄞 melody', 'utf8')
    },
    {
        name: 'utf-8 bom prefix',
        bytes: Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('bom', 'utf8')])
    },
    { name: 'lf line endings', bytes: Buffer.from('a\nb\nc\n', 'utf8') },
    { name: 'crlf line endings', bytes: Buffer.from('a\r\nb\r\n', 'utf8') },
    { name: 'no trailing newline', bytes: Buffer.from('no newline', 'utf8') },
    {
        name: 'embedded nul and invalid utf-8',
        bytes: Buffer.from([0x66, 0x00, 0xff, 0xfe, 0xfd])
    },
    { name: 'full byte range 0x00-0xff', bytes: BINARY_ALL_BYTES },
    {
        name: 'large binary async pipe',
        bytes: Buffer.concat([
            BINARY_ALL_BYTES,
            BINARY_ALL_BYTES,
            Buffer.from('tail-chunk', 'utf8')
        ])
    }
];

const EXISTING_WRITE_GIT_BLOB_TESTS = PAYLOAD_CASES.length + 2;
const NEW_COMPUTE_GIT_BLOB_TESTS = 13;
const NEW_LS_TREE_PARSER_TESTS = 10;
const NEW_LS_TREE_DEFENSIVE_TESTS = 12;
const REGISTERED_TEST_COUNT =
    EXISTING_WRITE_GIT_BLOB_TESTS +
    NEW_COMPUTE_GIT_BLOB_TESTS +
    NEW_LS_TREE_PARSER_TESTS +
    NEW_LS_TREE_DEFENSIVE_TESTS;

function runTest(name, fn) {
    return Promise.resolve()
        .then(() => fn())
        .then(() => {
            passCount += 1;
            console.log(`PASS: ${name}`);
        })
        .catch((error) => {
            failCount += 1;
            console.error(`FAIL: ${name}`);
            console.error(error);
            process.exitCode = 1;
        });
}

async function initDisposableRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-publish-git-')
    );

    await execFileAsync('git', ['-C', repoPath, 'init'], {
        maxBuffer: 10 * 1024 * 1024
    });
    await execFileAsync(
        'git',
        ['-C', repoPath, 'config', 'user.email', 'git-blob-test@local'],
        { maxBuffer: 10 * 1024 * 1024 }
    );
    await execFileAsync(
        'git',
        ['-C', repoPath, 'config', 'user.name', 'Git Blob Test'],
        { maxBuffer: 10 * 1024 * 1024 }
    );

    return repoPath;
}

async function assertWriteRoundTrip(repoPath, bytes, testDeadlineMs = 15_000) {
    const startedAt = Date.now();
    const objectId = await writeGitBlob(repoPath, bytes);

    assert.strictEqual(Date.now() - startedAt < testDeadlineMs, true);
    assert.strictEqual(isValidGitObjectId(objectId), true);

    const stored = await readGitBlobBytes(repoPath, objectId);

    assert.ok(Buffer.isBuffer(stored));
    assert.strictEqual(stored.length, bytes.length);
    assert.deepStrictEqual(stored, bytes);
    assert.strictEqual(
        crypto.createHash('sha256').update(stored).digest('hex'),
        crypto.createHash('sha256').update(bytes).digest('hex')
    );

    return objectId;
}

async function assertComputeWithinDeadline(
    repoPath,
    bytes,
    testDeadlineMs = 15_000
) {
    const startedAt = Date.now();
    const objectId = await computeGitBlobObjectId(repoPath, bytes);

    assert.strictEqual(Date.now() - startedAt < testDeadlineMs, true);
    assert.strictEqual(isValidGitObjectId(objectId), true);

    return objectId;
}

async function assertGitObjectAbsent(repoPath, objectId) {
    await assert.rejects(() =>
        execFileAsync('git', ['-C', repoPath, 'cat-file', '-e', objectId], {
            maxBuffer: 10 * 1024 * 1024
        })
    );
}

async function gitCommit(repoPath, message) {
    await execFileAsync('git', ['-C', repoPath, 'commit', '-m', message], {
        maxBuffer: 10 * 1024 * 1024
    });
}

async function gitHead(repoPath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-parse', 'HEAD'],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
    );

    return String(stdout || '').trim();
}

async function authoritativeLsTreeLine(repoPath, ref, entryPath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'ls-tree', ref, '--', entryPath],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
    );

    const line = String(stdout || '').trim();

    if (!line) {
        return null;
    }

    const match = line.match(/^(\d+)\s+(\S+)\s+([0-9a-f]+)\s+(.+)$/i);

    return match
        ? {
              mode: match[1],
              type: match[2],
              gitObjectId: match[3].toLowerCase(),
              path: match[4]
          }
        : null;
}

async function withDisposableParserRepo(testFn) {
    const repoPath = await initDisposableRepo();

    try {
        await testFn(repoPath);
    } finally {
        await fs.promises.rm(repoPath, { recursive: true, force: true });
    }
}

function syntheticLsTreeBuffer(records) {
    return Buffer.concat(
        records.map((record) => {
            const pathPart = Buffer.isBuffer(record.path)
                ? record.path
                : Buffer.from(record.path, 'utf8');

            return Buffer.concat([
                Buffer.from(
                    `${record.mode} ${record.type} ${record.gitObjectId}`,
                    'utf8'
                ),
                Buffer.from([0x09]),
                pathPart,
                Buffer.from([0x00])
            ]);
        })
    );
}

function validObjectId(seed = 'a') {
    return `${seed.repeat(40)}`.slice(0, 40);
}

function assertPublishGitError(error) {
    return (
        error instanceof LwcMergeSessionError &&
        error.code === LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
    );
}

async function main() {
    const repoPath = await initDisposableRepo();

    try {
        for (const payload of PAYLOAD_CASES) {
            await runTest(`writeGitBlob round-trip: ${payload.name}`, async () => {
                await assertWriteRoundTrip(repoPath, payload.bytes);
            });
        }

        await runTest('writeGitBlob returns stable object id for identical bytes', async () => {
            const sample = Buffer.from('idempotent-bytes', 'utf8');
            const first = await writeGitBlob(repoPath, sample);
            const second = await writeGitBlob(repoPath, sample);

            assert.strictEqual(first, second);
        });

        await runTest('writeGitBlob rejects missing repository', async () => {
            const missingPath = path.join(
                os.tmpdir(),
                `lwc-missing-repo-${Date.now()}`
            );

            await assert.rejects(
                () => writeGitBlob(missingPath, Buffer.from('x')),
                (error) => error instanceof LwcMergeSessionError &&
                    error.code === LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
            );
        });

        await runTest('computeGitBlobObjectId: empty Buffer', async () => {
            const bytes = Buffer.alloc(0);
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest('computeGitBlobObjectId: ASCII text', async () => {
            const bytes = PAYLOAD_CASES[1].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest('computeGitBlobObjectId: UTF-8 supplementary characters', async () => {
            const bytes = PAYLOAD_CASES[2].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest('computeGitBlobObjectId: UTF-8 BOM', async () => {
            const bytes = PAYLOAD_CASES[3].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest(
            'computeGitBlobObjectId: LF and CRLF exact identity differ',
            async () => {
                const lf = PAYLOAD_CASES[4].bytes;
                const crlf = PAYLOAD_CASES[5].bytes;
                const lfId = await assertComputeWithinDeadline(repoPath, lf);
                const crlfId = await assertComputeWithinDeadline(repoPath, crlf);

                assert.notStrictEqual(lfId, crlfId);
            }
        );

        await runTest('computeGitBlobObjectId: no trailing newline', async () => {
            const bytes = PAYLOAD_CASES[6].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest(
            'computeGitBlobObjectId: embedded NUL and invalid UTF-8',
            async () => {
                const bytes = PAYLOAD_CASES[7].bytes;
                const computed = await assertComputeWithinDeadline(repoPath, bytes);
                const written = await writeGitBlob(repoPath, bytes);

                assert.strictEqual(computed, written);
            }
        );

        await runTest('computeGitBlobObjectId: full binary byte range', async () => {
            const bytes = PAYLOAD_CASES[8].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest('computeGitBlobObjectId: large binary input', async () => {
            const bytes = PAYLOAD_CASES[9].bytes;
            const computed = await assertComputeWithinDeadline(repoPath, bytes);
            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
        });

        await runTest(
            'computeGitBlobObjectId matches writeGitBlob for unique payload',
            async () => {
                const bytes = Buffer.from(
                    `compute-write-match-${Date.now()}-${Math.random()}`,
                    'utf8'
                );
                const computed = await assertComputeWithinDeadline(repoPath, bytes);

                await assertGitObjectAbsent(repoPath, computed);

                const written = await writeGitBlob(repoPath, bytes);

                assert.strictEqual(computed, written);
                assert.deepStrictEqual(await readGitBlobBytes(repoPath, written), bytes);
            }
        );

        await runTest(
            'computeGitBlobObjectId returns the same object id when repeated',
            async () => {
                const bytes = Buffer.from(
                    `compute-repeat-${Date.now()}-${Math.random()}`,
                    'utf8'
                );
                const first = await assertComputeWithinDeadline(repoPath, bytes);
                const second = await assertComputeWithinDeadline(repoPath, bytes);

                assert.strictEqual(first, second);
            }
        );

        await runTest('computeGitBlobObjectId does not write the Git object', async () => {
            const bytes = Buffer.from(
                `compute-no-write-${Date.now()}-${Math.random()}`,
                'utf8'
            );
            const computed = await assertComputeWithinDeadline(repoPath, bytes);

            await assertGitObjectAbsent(repoPath, computed);

            const written = await writeGitBlob(repoPath, bytes);

            assert.strictEqual(computed, written);
            assert.deepStrictEqual(await readGitBlobBytes(repoPath, written), bytes);
        });

        await runTest('computeGitBlobObjectId rejects missing repository', async () => {
            const missingPath = path.join(
                os.tmpdir(),
                `lwc-missing-repo-compute-${Date.now()}`
            );

            await assert.rejects(
                () => computeGitBlobObjectId(missingPath, Buffer.from('x')),
                (error) => error instanceof LwcMergeSessionError &&
                    error.code === LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
            );
        });
    } finally {
        await fs.promises.rm(repoPath, { recursive: true, force: true });
    }

    await runTest(
        'listRecursiveTreeEntryMap returns every committed path',
        async () => {
            await withDisposableParserRepo(async (repoPath) => {
                const paths = ['a.txt', 'nested/b.txt', 'nested/deep/c.txt', 'z.txt'];

                for (const relativePath of paths) {
                    const blobId = await writeGitBlob(
                        repoPath,
                        Buffer.from(`content:${relativePath}\n`, 'utf8')
                    );

                    await execFileAsync(
                        'git',
                        [
                            '-C',
                            repoPath,
                            'update-index',
                            '--add',
                            '--cacheinfo',
                            `100644,${blobId},${relativePath}`
                        ],
                        { maxBuffer: 10 * 1024 * 1024 }
                    );
                }

                await gitCommit(repoPath, 'multi-file');
                const head = await gitHead(repoPath);
                const map = await listRecursiveTreeEntryMap(repoPath, head);

                assert.strictEqual(map.size, paths.length);

                for (const relativePath of paths) {
                    assert.ok(map.has(relativePath));
                }
            });
        }
    );

    await runTest('listRecursiveTreeEntryMap preserves nested paths', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            const nestedPath = 'bundle/nested/leaf.js';
            const blobId = await writeGitBlob(
                repoPath,
                Buffer.from('nested', 'utf8')
            );

            await execFileAsync(
                'git',
                [
                    '-C',
                    repoPath,
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `100644,${blobId},${nestedPath}`
                ],
                { maxBuffer: 10 * 1024 * 1024 }
            );
            await gitCommit(repoPath, 'nested');
            const map = await listRecursiveTreeEntryMap(repoPath, await gitHead(repoPath));

            assert.deepStrictEqual(map.get(nestedPath), {
                mode: '100644',
                type: 'blob',
                gitObjectId: blobId
            });
        });
    });

    await runTest(
        'listRecursiveTreeEntryMap retains first and last NUL records',
        async () => {
            await withDisposableParserRepo(async (repoPath) => {
                const ordered = ['aaa-first.txt', 'middle.txt', 'zzz-last.txt'];

                for (const relativePath of ordered) {
                    const blobId = await writeGitBlob(
                        repoPath,
                        Buffer.from(relativePath, 'utf8')
                    );

                    await execFileAsync(
                        'git',
                        [
                            '-C',
                            repoPath,
                            'update-index',
                            '--add',
                            '--cacheinfo',
                            `100644,${blobId},${relativePath}`
                        ],
                        { maxBuffer: 10 * 1024 * 1024 }
                    );
                }

                await gitCommit(repoPath, 'ordered');
                const map = await listRecursiveTreeEntryMap(
                    repoPath,
                    await gitHead(repoPath)
                );

                assert.strictEqual(map.size, ordered.length);
                assert.ok(map.has('aaa-first.txt'));
                assert.ok(map.has('zzz-last.txt'));
            });
        }
    );

    await runTest('listRecursiveTreeEntryMap returns empty Map for empty tree', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            await execFileAsync(
                'git',
                ['-C', repoPath, 'commit', '--allow-empty', '-m', 'empty'],
                { maxBuffer: 10 * 1024 * 1024 }
            );

            const map = await listRecursiveTreeEntryMap(repoPath, await gitHead(repoPath));

            assert.strictEqual(map.size, 0);
        });
    });

    await runTest('listRecursiveTreeEntryMap preserves spaced paths', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            const spacedPath = 'path with spaces.txt';
            const blobId = await writeGitBlob(
                repoPath,
                Buffer.from('spaces', 'utf8')
            );

            await execFileAsync(
                'git',
                [
                    '-C',
                    repoPath,
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `100644,${blobId},${spacedPath}`
                ],
                { maxBuffer: 10 * 1024 * 1024 }
            );
            await gitCommit(repoPath, 'spaces');
            const map = await listRecursiveTreeEntryMap(repoPath, await gitHead(repoPath));

            assert.ok(map.has(spacedPath));
        });
    });

    await runTest('listRecursiveTreeEntryMap preserves multibyte UTF-8 paths', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            const utf8Path = 'ドキュメント/ファイル.txt';
            const blobId = await writeGitBlob(
                repoPath,
                Buffer.from('utf8', 'utf8')
            );

            await execFileAsync(
                'git',
                [
                    '-C',
                    repoPath,
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `100644,${blobId},${utf8Path}`
                ],
                { maxBuffer: 10 * 1024 * 1024 }
            );
            await gitCommit(repoPath, 'utf8-path');
            const map = await listRecursiveTreeEntryMap(repoPath, await gitHead(repoPath));

            assert.ok(map.has(utf8Path));
        });
    });

    await runTest(
        'listRecursiveTreeEntryMap mode and object id match Git ls-tree',
        async () => {
            await withDisposableParserRepo(async (repoPath) => {
                const relativePath = 'verify/me.txt';
                const bytes = Buffer.from('verify', 'utf8');
                const blobId = await writeGitBlob(repoPath, bytes);

                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'update-index',
                        '--add',
                        '--cacheinfo',
                        `100644,${blobId},${relativePath}`
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );
                await gitCommit(repoPath, 'verify');
                const head = await gitHead(repoPath);
                const map = await listRecursiveTreeEntryMap(repoPath, head);
                const authoritative = await authoritativeLsTreeLine(
                    repoPath,
                    head,
                    relativePath
                );

                assert.ok(authoritative);
                assert.deepStrictEqual(map.get(relativePath), {
                    mode: authoritative.mode,
                    type: authoritative.type,
                    gitObjectId: authoritative.gitObjectId
                });
            });
        }
    );

    await runTest('listRecursiveTreeEntryMap preserves executable mode', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            const relativePath = 'bin/run.js';
            const bytes = Buffer.from('#!/usr/bin/env node\n', 'utf8');
            const blobId = await writeGitBlob(repoPath, bytes);

            await execFileAsync(
                'git',
                [
                    '-C',
                    repoPath,
                    'update-index',
                    '--add',
                    '--cacheinfo',
                    `100755,${blobId},${relativePath}`
                ],
                { maxBuffer: 10 * 1024 * 1024 }
            );
            await gitCommit(repoPath, 'exec');
            const head = await gitHead(repoPath);
            const map = await listRecursiveTreeEntryMap(repoPath, head);

            assert.strictEqual(map.get(relativePath)?.mode, '100755');
            assert.strictEqual(
                (await authoritativeLsTreeLine(repoPath, head, relativePath))?.mode,
                '100755'
            );
        });
    });

    await runTest(
        'listRecursiveTreeEntryMap preserves symlink and submodule records',
        async () => {
            await withDisposableParserRepo(async (repoPath) => {
                const symlinkPath = 'links/symlink';
                const symlinkTarget = 'targets/destination';
                const symlinkBlobId = await writeGitBlob(
                    repoPath,
                    Buffer.from(symlinkTarget, 'utf8')
                );

                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'update-index',
                        '--add',
                        '--cacheinfo',
                        `120000,${symlinkBlobId},${symlinkPath}`
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );

                const trackedPath = 'targets/destination.txt';
                const trackedBlobId = await writeGitBlob(
                    repoPath,
                    Buffer.from('tracked', 'utf8')
                );

                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'update-index',
                        '--add',
                        '--cacheinfo',
                        `100644,${trackedBlobId},${trackedPath}`
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );
                await gitCommit(repoPath, 'gitlink-target');
                const gitlinkSha = await gitHead(repoPath);
                const submodulePath = 'modules/child';

                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'rm',
                        '--cached',
                        '-f',
                        trackedPath,
                        symlinkPath
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );
                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'update-index',
                        '--add',
                        '--cacheinfo',
                        `120000,${symlinkBlobId},${symlinkPath}`
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );
                await execFileAsync(
                    'git',
                    [
                        '-C',
                        repoPath,
                        'update-index',
                        '--add',
                        '--cacheinfo',
                        `160000,${gitlinkSha},${submodulePath}`
                    ],
                    { maxBuffer: 10 * 1024 * 1024 }
                );

                await gitCommit(repoPath, 'link-types');
                const head = await gitHead(repoPath);
                const map = await listRecursiveTreeEntryMap(repoPath, head);
                const symlinkAuth = await authoritativeLsTreeLine(
                    repoPath,
                    head,
                    symlinkPath
                );
                const submoduleAuth = await authoritativeLsTreeLine(
                    repoPath,
                    head,
                    submodulePath
                );

                assert.ok(symlinkAuth);
                assert.ok(submoduleAuth);
                assert.deepStrictEqual(map.get(symlinkPath), {
                    mode: symlinkAuth.mode,
                    type: symlinkAuth.type,
                    gitObjectId: symlinkAuth.gitObjectId
                });
                assert.deepStrictEqual(map.get(submodulePath), {
                    mode: submoduleAuth.mode,
                    type: submoduleAuth.type,
                    gitObjectId: submoduleAuth.gitObjectId
                });
            });
        }
    );

    await runTest('listRecursiveTreeEntryMap rejects invalid commit ref', async () => {
        await withDisposableParserRepo(async (repoPath) => {
            await assert.rejects(
                () =>
                    listRecursiveTreeEntryMap(
                        repoPath,
                        'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
                    ),
                (error) =>
                    error instanceof LwcMergeSessionError &&
                    error.code === LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
            );
        });
    });

    await runTest('parseRecursiveLsTreeZOutput rejects non-Buffer input', async () => {
        assert.throws(
            () => parseRecursiveLsTreeZOutput('not-a-buffer'),
            (error) => assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects missing tab separator', async () => {
        assert.throws(
            () => parseRecursiveLsTreeZOutput(Buffer.from('100644 blob notabpath\0')),
            (error) => assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects truncated final record', async () => {
        const oid = validObjectId('b');
        const buffer = Buffer.from(`100644 blob ${oid}\tpath-without-nul`, 'utf8');

        assert.throws(() => parseRecursiveLsTreeZOutput(buffer), (error) =>
            assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects duplicate paths', async () => {
        const oid = validObjectId('c');

        assert.throws(
            () =>
                parseRecursiveLsTreeZOutput(
                    syntheticLsTreeBuffer([
                        { mode: '100644', type: 'blob', gitObjectId: oid, path: 'dup.txt' },
                        { mode: '100644', type: 'blob', gitObjectId: oid, path: 'dup.txt' }
                    ])
                ),
            (error) => assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects invalid object id', async () => {
        assert.throws(
            () =>
                parseRecursiveLsTreeZOutput(
                    syntheticLsTreeBuffer([
                        {
                            mode: '100644',
                            type: 'blob',
                            gitObjectId: 'not-a-git-object-id',
                            path: 'bad-oid.txt'
                        }
                    ])
                ),
            (error) => assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects invalid mode', async () => {
        assert.throws(
            () =>
                parseRecursiveLsTreeZOutput(
                    syntheticLsTreeBuffer([
                        {
                            mode: '12',
                            type: 'blob',
                            gitObjectId: validObjectId('d'),
                            path: 'bad-mode.txt'
                        }
                    ])
                ),
            (error) => assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects empty path', async () => {
        const buffer = Buffer.concat([
            Buffer.from(`100644 blob ${validObjectId('e')}`, 'utf8'),
            Buffer.from([0x09, 0x00])
        ]);

        assert.throws(() => parseRecursiveLsTreeZOutput(buffer), (error) =>
            assertPublishGitError(error)
        );
    });

    await runTest('parseRecursiveLsTreeZOutput rejects invalid UTF-8 path bytes', async () => {
        const buffer = Buffer.concat([
            Buffer.from(`100644 blob ${validObjectId('f')}`, 'utf8'),
            Buffer.from([0x09]),
            Buffer.from([0xff, 0xfe, 0xfd]),
            Buffer.from([0x00])
        ]);

        assert.throws(() => parseRecursiveLsTreeZOutput(buffer), (error) =>
            assertPublishGitError(error)
        );
    });

    await runTest(
        'parseRecursiveLsTreeZOutput preserves replacement character paths',
        async () => {
            const pathBytes = Buffer.from('prefix\uFFFDsuffix', 'utf8');
            const oid = validObjectId('0');
            const map = parseRecursiveLsTreeZOutput(
                syntheticLsTreeBuffer([
                    { mode: '100644', type: 'blob', gitObjectId: oid, path: pathBytes }
                ])
            );

            assert.strictEqual(map.size, 1);
            assert.strictEqual(map.has('prefix\uFFFDsuffix'), true);
        }
    );

    await runTest('parseRecursiveLsTreeZOutput preserves BOM bytes in paths', async () => {
        const pathBytes = Buffer.from('\uFEFFbom-name.txt', 'utf8');
        const oid = validObjectId('1');
        const map = parseRecursiveLsTreeZOutput(
            syntheticLsTreeBuffer([
                { mode: '100644', type: 'blob', gitObjectId: oid, path: pathBytes }
            ])
        );

        assert.strictEqual(map.size, 1);
        assert.strictEqual(map.has('\uFEFFbom-name.txt'), true);
    });

    await runTest('parseRecursiveLsTreeZOutput preserves tab and newline in paths', async () => {
        const pathBytes = Buffer.from('weird\tname\nline', 'utf8');
        const oid = validObjectId('2');
        const map = parseRecursiveLsTreeZOutput(
            syntheticLsTreeBuffer([
                { mode: '100644', type: 'blob', gitObjectId: oid, path: pathBytes }
            ])
        );

        assert.strictEqual(map.has('weird\tname\nline'), true);
    });

    await runTest('parseRecursiveLsTreeZOutput accepts empty buffer', async () => {
        const map = parseRecursiveLsTreeZOutput(Buffer.alloc(0));

        assert.strictEqual(map.size, 0);
    });

    console.log(
        `\nLWC publish Git tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered: ${EXISTING_WRITE_GIT_BLOB_TESTS} writeGitBlob + ${NEW_COMPUTE_GIT_BLOB_TESTS} computeGitBlobObjectId + ${NEW_LS_TREE_PARSER_TESTS} integration parser + ${NEW_LS_TREE_DEFENSIVE_TESTS} defensive parser).`
    );

    if (passCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();