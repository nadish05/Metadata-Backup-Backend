'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const mkdir = util.promisify(fs.mkdir);
const writeFile = util.promisify(fs.writeFile);
const rm = util.promisify(fs.rm);

const {
    buildLwcBundleInventory,
    LwcMergeInventoryError,
    INVENTORY_ERROR,
    CHANGE_CLASSIFICATION,
    classifyFileChange,
    classifyContentKind,
    isPathInsideBundleDirectory,
    assertSupportedGitEntry,
    sha256Buffer,
    validateBundleDirectory
} = require('./lwcMergeInventory.service');

let passCount = 0;
let failCount = 0;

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

async function git(repoPath, args) {
    await execFileAsync('git', ['-C', repoPath, ...args], {
        maxBuffer: 50 * 1024 * 1024
    });
}

async function revParse(repoPath, ref = 'HEAD') {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-parse', ref],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return stdout.trim();
}

async function initRepo(repoPath) {
    await mkdir(repoPath, { recursive: true });
    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);
}

const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';
const COMPONENT = 'customerDashboard';

function bundleFile(relativeName) {
    return `${BUNDLE_ROOT}/${relativeName}`;
}

async function writeBundleFile(repoPath, relativeName, content) {
    const absolute = path.join(repoPath, ...bundleFile(relativeName).split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });

    if (Buffer.isBuffer(content)) {
        await writeFile(absolute, content);
    } else {
        await writeFile(absolute, content ?? '', 'utf8');
    }
}

async function touchFixtureMarker(repoPath, label) {
    await writeFile(
        path.join(repoPath, '.inventory-fixture-marker'),
        `${label}:${Date.now()}\n`,
        'utf8'
    );
}

async function commitAll(repoPath, message) {
    await touchFixtureMarker(repoPath, message);
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', message]);
}

async function removeBundleFile(repoPath, relativeName) {
    const absolute = path.join(repoPath, ...bundleFile(relativeName).split('/'));

    try {
        await fs.promises.unlink(absolute);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
}

async function applyBundleState(repoPath, files = {}, remove = []) {
    for (const relativeName of remove) {
        await removeBundleFile(repoPath, relativeName);
    }

    for (const [name, content] of Object.entries(files)) {
        await writeBundleFile(repoPath, name, content);
    }
}

/**
 * Build a repo with base / source / destination commits for three-way inventory.
 */
async function seedThreeWayRepo(overrides = {}) {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-inventory-')
    );

    await initRepo(repoPath);

    const defaultBaseFiles = {
        'customerDashboard.js': "export default class X {}",
        'customerDashboard.html': '<template></template>',
        'customerDashboard.css': '.x {}',
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>'
    };

    const baseFiles = overrides.baseFiles || defaultBaseFiles;
    await applyBundleState(repoPath, baseFiles);
    await commitAll(repoPath, 'base');
    const baseSha = await revParse(repoPath);

    const sourceFiles = overrides.sourceFiles || {
        ...defaultBaseFiles,
        'customerDashboard.js': "export default class X { method() {} }",
        'customerDashboard.html':
            '<template><div>changed</div></template>'
    };

    await git(repoPath, ['reset', '--hard', baseSha]);
    await applyBundleState(repoPath, sourceFiles, overrides.removeInSource || []);
    await commitAll(repoPath, 'source');
    const sourceSha = await revParse(repoPath);

    const destinationFiles = overrides.destinationFiles || {
        ...defaultBaseFiles,
        'helper.js': 'export function h() {}',
        '__tests__/customerDashboard.test.js': "test('x', () => {});"
    };

    await git(repoPath, ['reset', '--hard', baseSha]);
    await applyBundleState(
        repoPath,
        destinationFiles,
        overrides.removeInDestination || []
    );
    await commitAll(repoPath, 'destination');
    const destinationSha = await revParse(repoPath);

    return {
        repoPath,
        baseSha,
        sourceSha,
        destinationSha,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

async function buildInventory(repo, options = {}) {
    return buildLwcBundleInventory({
        repoPath: repo.repoPath,
        baseSha: repo.baseSha,
        sourceSha: repo.sourceSha,
        destinationSha: repo.destinationSha,
        metadataName: COMPONENT,
        bundleDirectory: BUNDLE_ROOT,
        ...options
    });
}

async function main() {
    await runTest('validateBundleDirectory rejects traversal and mismatched name', async () => {
        assert.throws(
            () => validateBundleDirectory('../lwc/foo', 'foo'),
            (error) => error.code === INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY
        );
        assert.throws(
            () =>
                validateBundleDirectory(
                    'force-app/main/default/lwc/customerDashboard',
                    'otherName'
                ),
            (error) => error.code === INVENTORY_ERROR.INVALID_BUNDLE_DIRECTORY
        );
    });

    await runTest('isPathInsideBundleDirectory excludes sibling bundle prefixes', async () => {
        const bundle = 'force-app/main/default/lwc/customerDashboard';

        assert.strictEqual(
            isPathInsideBundleDirectory(
                'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                bundle
            ),
            true
        );
        assert.strictEqual(
            isPathInsideBundleDirectory(
                'force-app/main/default/lwc/customerDashboardExtended/x.js',
                bundle
            ),
            false
        );
        assert.strictEqual(
            isPathInsideBundleDirectory(
                'force-app/main/default/lwc/anotherComponent/x.js',
                bundle
            ),
            false
        );
    });

    await runTest('classifyFileChange covers delete/modify matrix cases', async () => {
        const base = {
            exists: true,
            sha256: 'a',
            mode: '100644'
        };
        const sourceDeleted = { exists: false };
        const destMod = {
            exists: true,
            sha256: 'b',
            mode: '100644'
        };

        assert.strictEqual(
            classifyFileChange(base, sourceDeleted, destMod),
            CHANGE_CLASSIFICATION.SOURCE_DELETED_DESTINATION_MODIFIED
        );

        assert.strictEqual(
            classifyFileChange(
                base,
                { exists: true, sha256: 'b', mode: '100644' },
                { exists: false }
            ),
            CHANGE_CLASSIFICATION.DESTINATION_DELETED_SOURCE_MODIFIED
        );

        assert.strictEqual(
            classifyFileChange(base, { exists: false }, { exists: false }),
            CHANGE_CLASSIFICATION.BOTH_DELETED
        );

        assert.strictEqual(
            classifyFileChange(
                { exists: false },
                { exists: true, sha256: 'x', mode: '100644' },
                { exists: false }
            ),
            CHANGE_CLASSIFICATION.SOURCE_ADDED
        );
    });

    await runTest('complete inventory unions all bundle files across refs', async () => {
        const repo = await seedThreeWayRepo({
            destinationFiles: {
                'customerDashboard.js': "export default class X {}",
                'customerDashboard.html': '<template></template>',
                'customerDashboard.css': '.x {}',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'helper.js': 'export const h = 1;',
                'icon': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                'weird.ext': 'unknown ext',
                '__tests__/customerDashboard.test.js': "it('works', () => {});"
            }
        });

        try {
            const inventory = await buildInventory(repo, {
                selectedFilePaths: [
                    bundleFile('customerDashboard.js'),
                    bundleFile('customerDashboard.html')
                ]
            });

            assert.strictEqual(inventory.metadataType, 'LightningComponentBundle');
            assert.strictEqual(inventory.bundleDirectory, BUNDLE_ROOT);

            const paths = inventory.files.map((file) => file.relativePath);
            const expected = [
                bundleFile('customerDashboard.css'),
                bundleFile('customerDashboard.html'),
                bundleFile('customerDashboard.js'),
                bundleFile('customerDashboard.js-meta.xml'),
                bundleFile('__tests__/customerDashboard.test.js'),
                bundleFile('helper.js'),
                bundleFile('icon'),
                bundleFile('weird.ext')
            ].sort();

            assert.deepStrictEqual(paths, expected);

            const mainJs = inventory.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );
            const css = inventory.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );
            const icon = inventory.files.find(
                (file) => file.bundleRelativePath === 'icon'
            );

            assert.strictEqual(
                mainJs.changeClassification,
                CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            );
            assert.strictEqual(css.changeClassification, CHANGE_CLASSIFICATION.UNCHANGED);
            assert.strictEqual(mainJs.selectedForDeployment, true);
            assert.strictEqual(css.selectedForDeployment, false);
            assert.strictEqual(icon.destination.contentKind, 'BINARY');
            assert.ok(SHA256_PATTERN.test(icon.destination.sha256));
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('missing file differs from empty file and source-only additions work', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js': "export default class X {}",
                'customerDashboard.html': '<template></template>',
                'empty.txt': '',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>'
            },
            sourceFiles: {
                'customerDashboard.js': "export default class X {}",
                'customerDashboard.html': '<template></template>',
                'empty.txt': '',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'source-only.js': 'export const s = 1;'
            },
            removeInDestination: ['empty.txt'],
            destinationFiles: {
                'customerDashboard.js': "export default class X {}",
                'customerDashboard.html': '<template></template>',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>'
            }
        });

        try {
            const inventory = await buildInventory(repo);
            const empty = inventory.files.find(
                (file) => file.bundleRelativePath === 'empty.txt'
            );
            const sourceOnly = inventory.files.find(
                (file) => file.bundleRelativePath === 'source-only.js'
            );

            assert.strictEqual(empty.base.exists, true);
            assert.strictEqual(empty.base.byteLength, 0);
            assert.strictEqual(empty.base.contentKind, 'EMPTY');
            assert.strictEqual(empty.destination.exists, false);

            assert.strictEqual(
                sourceOnly.changeClassification,
                CHANGE_CLASSIFICATION.SOURCE_ADDED
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('delete-versus-modify is classified as SOURCE_DELETED_DESTINATION_MODIFIED', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js': 'base js',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'customerDashboard.html': '<template></template>'
            },
            sourceFiles: {
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'customerDashboard.html': '<template></template>'
            },
            removeInSource: ['customerDashboard.js'],
            destinationFiles: {
                'customerDashboard.js': 'destination modified js',
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'customerDashboard.html': '<template></template>'
            }
        });

        try {
            const inventory = await buildInventory(repo);
            const mainJs = inventory.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );

            assert.strictEqual(
                mainJs.changeClassification,
                CHANGE_CLASSIFICATION.SOURCE_DELETED_DESTINATION_MODIFIED
            );
            assert.strictEqual(mainJs.source.exists, false);
            assert.strictEqual(mainJs.destination.exists, true);
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('binary and text encoding preservation via content hashes', async () => {
        const utf8 = 'line1\nünicode\r\n';
        const binary = Buffer.from([0x00, 0x01, 0xff]);

        assert.strictEqual(classifyContentKind(Buffer.alloc(0)), 'EMPTY');
        assert.strictEqual(classifyContentKind(binary), 'BINARY');
        assert.strictEqual(classifyContentKind(Buffer.from(utf8, 'utf8')), 'TEXT');

        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'text.js': utf8,
                'data.bin': binary
            },
            sourceFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'text.js': `${utf8}// source`,
                'data.bin': binary
            },
            destinationFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'text.js': `${utf8}// destination`,
                'data.bin': binary
            }
        });

        try {
            const inventory = await buildInventory(repo);
            const text = inventory.files.find(
                (file) => file.bundleRelativePath === 'text.js'
            );
            const bin = inventory.files.find(
                (file) => file.bundleRelativePath === 'data.bin'
            );

            assert.strictEqual(text.base.contentKind, 'TEXT');
            assert.strictEqual(text.base.sha256, sha256Buffer(Buffer.from(utf8, 'utf8')));
            assert.strictEqual(
                text.changeClassification,
                CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            );
            assert.strictEqual(bin.base.contentKind, 'BINARY');
            assert.strictEqual(bin.base.byteLength, 3);
            assert.strictEqual(bin.changeClassification, CHANGE_CLASSIFICATION.UNCHANGED);
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('filenames with spaces and nested paths inventory correctly', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'nested/path with spaces/file name.js': 'const x = 1;'
            },
            sourceFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'nested/path with spaces/file name.js': 'const x = 1;'
            },
            destinationFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'nested/path with spaces/file name.js': 'const x = 2;'
            }
        });

        try {
            const inventory = await buildInventory(repo);
            const match = inventory.files.find((file) =>
                file.bundleRelativePath.includes('file name.js')
            );

            assert.ok(match);
            assert.strictEqual(
                match.changeClassification,
                CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('bundle absent at all refs returns controlled error', async () => {
        const repoPath = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-inventory-empty-')
        );

        try {
            await initRepo(repoPath);
            await writeFile(
                path.join(repoPath, 'README.md'),
                'no bundle here',
                'utf8'
            );
            await commitAll(repoPath, 'only readme');
            const sha = await revParse(repoPath);

            await assert.rejects(
                () =>
                    buildLwcBundleInventory({
                        repoPath,
                        baseSha: sha,
                        sourceSha: sha,
                        destinationSha: sha,
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT
                    }),
                (error) => error.code === INVENTORY_ERROR.BUNDLE_NOT_FOUND
            );
        } finally {
            await rm(repoPath, { recursive: true, force: true });
        }
    });

    await runTest('invalid merge base returns controlled error', async () => {
        const repoPath = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-inventory-unrelated-')
        );

        try {
            await initRepo(repoPath);

            await git(repoPath, ['checkout', '--orphan', 'branch-a']);
            await writeBundleFile(repoPath, 'customerDashboard.js-meta.xml', '<a/>');
            await commitAll(repoPath, 'branch a');
            const aSha = await revParse(repoPath);

            await git(repoPath, ['checkout', '--orphan', 'branch-b']);
            await writeBundleFile(repoPath, 'customerDashboard.js-meta.xml', '<b/>');
            await commitAll(repoPath, 'branch b');
            const bSha = await revParse(repoPath);

            await assert.rejects(
                () =>
                    buildLwcBundleInventory({
                        repoPath,
                        baseSha: aSha,
                        sourceSha: aSha,
                        destinationSha: bSha,
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT
                    }),
                (error) => error.code === INVENTORY_ERROR.INVALID_MERGE_BASE
            );
        } finally {
            await rm(repoPath, { recursive: true, force: true });
        }
    });

    await runTest('selection unknown when selectedFilePaths omitted', async () => {
        const repo = await seedThreeWayRepo();

        try {
            const inventory = await buildInventory(repo);

            for (const file of inventory.files) {
                assert.strictEqual(file.selectedForDeployment, null);
            }
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('pinned commits remain stable when branch HEAD moves afterward', async () => {
        const repo = await seedThreeWayRepo();

        try {
            const before = await buildInventory(repo);
            await writeBundleFile(repo.repoPath, 'customerDashboard.js', 'post-pin');
            await commitAll(repo.repoPath, 'advance head');

            const after = await buildInventory(repo);
            assert.deepStrictEqual(
                before.files.map((file) => ({
                    relativePath: file.relativePath,
                    classification: file.changeClassification,
                    sourceSha: file.source?.sha256,
                    destSha: file.destination?.sha256
                })),
                after.files.map((file) => ({
                    relativePath: file.relativePath,
                    classification: file.changeClassification,
                    sourceSha: file.source?.sha256,
                    destSha: file.destination?.sha256
                }))
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('inventory does not mutate repository state', async () => {
        const repo = await seedThreeWayRepo();

        try {
            const headBefore = await revParse(repo.repoPath);
            const statusBefore = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'status', '--porcelain'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout;
            const branchBefore = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'branch', '--show-current'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout.trim();

            await buildInventory(repo);

            const headAfter = await revParse(repo.repoPath);
            const statusAfter = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'status', '--porcelain'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout;
            const branchAfter = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'branch', '--show-current'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout.trim();

            assert.strictEqual(headBefore, headAfter);
            assert.strictEqual(statusBefore, statusAfter);
            assert.strictEqual(branchBefore, branchAfter);
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('unsupported git entry types are rejected during tree parsing', async () => {
        assert.throws(
            () =>
                assertSupportedGitEntry({
                    mode: '160000',
                    type: 'commit',
                    object: 'abc',
                    path: `${BUNDLE_ROOT}/nested-sub`
                }),
            (error) => error.code === INVENTORY_ERROR.UNSUPPORTED_GIT_ENTRY
        );

        assert.throws(
            () =>
                assertSupportedGitEntry({
                    mode: '120000',
                    type: 'blob',
                    object: 'def',
                    path: `${BUNDLE_ROOT}/unsafe-link`
                }),
            (error) => error.code === INVENTORY_ERROR.UNSUPPORTED_GIT_ENTRY
        );
    });

    console.log(
        `\nInventory tests finished. Passed: ${passCount}, Failed: ${failCount}`
    );
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});