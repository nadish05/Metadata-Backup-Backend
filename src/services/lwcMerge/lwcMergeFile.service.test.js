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
    CHANGE_CLASSIFICATION,
    sha256Buffer,
    classifyContentKind,
    LwcMergeInventoryError
} = require('./lwcMergeInventory.service');

const {
    buildLwcBundleMergePreview,
    mergeLwcFile,
    isMainComponentJavaScript,
    RESOLUTION_STATUS,
    RESOLUTION_STRATEGY,
    PROPOSED_ACTION,
    PROPOSED_DESTINATION_IMPACT,
    CONFLICT_KIND,
    detectPathStructureConflicts,
    resolveProposedGitMode,
    MERGE_ERROR
} = require('./lwcMergeFile.service');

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

async function seedThreeWayRepo(overrides = {}) {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-merge-')
    );

    await initRepo(repoPath);

    const defaultBaseFiles = overrides.baseFiles || {
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>'
    };

    await applyBundleState(repoPath, defaultBaseFiles);
    await commitAll(repoPath, 'base');
    const baseSha = await revParse(repoPath);

    const sourceFiles = overrides.sourceFiles || defaultBaseFiles;

    await git(repoPath, ['reset', '--hard', baseSha]);
    await applyBundleState(repoPath, sourceFiles, overrides.removeInSource || []);
    await commitAll(repoPath, 'source');
    const sourceSha = await revParse(repoPath);

    const destinationFiles = overrides.destinationFiles || defaultBaseFiles;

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

function loadedFromText(text, mode = '100644', encoding = 'utf8') {
    const buffer = Buffer.from(text, encoding);

    return {
        exists: true,
        buffer,
        mode,
        contentKind: classifyContentKind(buffer),
        sha256: sha256Buffer(buffer),
        blobId: sha256Buffer(buffer).slice(0, 40),
        byteLength: buffer.length
    };
}

function loadedFromBinary(buffer, mode = '100644') {
    return {
        exists: true,
        buffer,
        mode,
        contentKind: classifyContentKind(buffer),
        sha256: sha256Buffer(buffer),
        blobId: sha256Buffer(buffer).slice(0, 40),
        byteLength: buffer.length
    };
}

function missingRef() {
    return { exists: false, buffer: null };
}

function makeFileInventory(overrides = {}) {
    return {
        relativePath:
            overrides.relativePath ||
            `${BUNDLE_ROOT}/${overrides.bundleRelativePath || 'helper.js'}`,
        bundleRelativePath: overrides.bundleRelativePath || 'helper.js',
        fileType: overrides.fileType || 'javascript',
        selectedForDeployment:
            overrides.selectedForDeployment === undefined
                ? null
                : overrides.selectedForDeployment,
        changeClassification:
            overrides.changeClassification || CHANGE_CLASSIFICATION.UNCHANGED,
        base: overrides.base || missingRef(),
        source: overrides.source || missingRef(),
        destination: overrides.destination || missingRef()
    };
}

async function mergePreviewFromRepo(repo, options = {}) {
    const inventory = await buildLwcBundleInventory({
        repoPath: repo.repoPath,
        baseSha: repo.baseSha,
        sourceSha: repo.sourceSha,
        destinationSha: repo.destinationSha,
        metadataName: COMPONENT,
        bundleDirectory: BUNDLE_ROOT,
        ...options
    });

    return buildLwcBundleMergePreview({ repoPath: repo.repoPath, inventory });
}

const BASE_HTML = `<template>
    <header>
        <h1>Customer Dashboard</h1>
    </header>

    <footer class="content">
        Customer information
    </footer>
</template>`;

const BASE_CSS = 'block1\nblock2\nblock3\n';

const BASE_JS = `export default class CustomerDashboard {
    loadCustomers() {}
}`;

async function main() {
    await runTest('main component javascript detection', async () => {
        assert.strictEqual(
            isMainComponentJavaScript('customerDashboard', 'customerDashboard.js'),
            true
        );
        assert.strictEqual(
            isMainComponentJavaScript('customerDashboard', 'helper.js'),
            false
        );
        assert.strictEqual(
            isMainComponentJavaScript(
                'customerDashboard',
                '__tests__/customerDashboard.test.js'
            ),
            false
        );
    });

    await runTest('decision matrix resolves one-sided and unchanged files', async () => {
        const same = loadedFromText('same');
        const sourceOnly = loadedFromText('source');
        const destOnly = loadedFromText('dest');

        const unchanged = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.UNCHANGED
            }),
            baseLoaded: same,
            sourceLoaded: same,
            destinationLoaded: same,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            unchanged.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(
            unchanged.publicResult.proposedAction,
            PROPOSED_ACTION.NO_CHANGE
        );

        const sourceModified = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: same,
            sourceLoaded: sourceOnly,
            destinationLoaded: same,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            sourceModified.publicResult.resolutionStrategy,
            RESOLUTION_STRATEGY.SOURCE_BYTES
        );

        const destModified = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: same,
            sourceLoaded: same,
            destinationLoaded: destOnly,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            destModified.publicResult.resolutionStrategy,
            RESOLUTION_STRATEGY.DESTINATION_BYTES
        );
    });

    await runTest('deletion classifications require confirmation and delete-vs-modify conflicts', async () => {
        const base = loadedFromText('gone');
        const modified = loadedFromText('changed');

        const sourceDeleted = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_DELETED
            }),
            baseLoaded: base,
            sourceLoaded: missingRef(),
            destinationLoaded: base,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            sourceDeleted.publicResult.resolutionStatus,
            RESOLUTION_STATUS.DELETION_PENDING
        );
        assert.strictEqual(
            sourceDeleted.publicResult.requiresDeletionConfirmation,
            true
        );

        const deleteModify = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                changeClassification:
                    CHANGE_CLASSIFICATION.SOURCE_DELETED_DESTINATION_MODIFIED
            }),
            baseLoaded: base,
            sourceLoaded: missingRef(),
            destinationLoaded: modified,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            deleteModify.publicResult.conflict.kind,
            CONFLICT_KIND.DELETE_VS_MODIFY
        );
    });

    await runTest('main javascript divergent edits require method merge', async () => {
        const base = loadedFromText(BASE_JS);
        const source = loadedFromText(`${BASE_JS}\n// source`);
        const dest = loadedFromText(`${BASE_JS}\n// dest`);

        const result = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            }),
            baseLoaded: base,
            sourceLoaded: source,
            destinationLoaded: dest,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            result.publicResult.resolutionStatus,
            RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
        );
        assert.strictEqual(result.publicResult.requiresMethodMerge, true);
        assert.strictEqual(
            result.publicResult.conflict.kind,
            CONFLICT_KIND.METHOD_MERGE_REQUIRED
        );
    });

    await runTest('helper javascript divergent edits may three-way text merge when non-overlapping', async () => {
        const base = loadedFromText('header\nfooter\n');
        const source = loadedFromText('header\nsource-middle\nfooter\n');
        const dest = loadedFromText('header\nfooter\ndest-tail\n');

        const result = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'helper.js',
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            }),
            baseLoaded: base,
            sourceLoaded: source,
            destinationLoaded: dest,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            result.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(
            result.publicResult.resolutionStrategy,
            RESOLUTION_STRATEGY.THREE_WAY_TEXT
        );
        assert.ok(result.proposedBytes.toString('utf8').includes('source-middle'));
        assert.ok(result.proposedBytes.toString('utf8').includes('dest-tail'));
    });

    await runTest('binary divergent modifications produce binary conflict', async () => {
        const base = loadedFromBinary(Buffer.from([1, 2, 3]));
        const source = loadedFromBinary(Buffer.from([1, 2, 9]));
        const dest = loadedFromBinary(Buffer.from([1, 9, 3]));

        const result = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'icon',
                fileType: 'png',
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            }),
            baseLoaded: base,
            sourceLoaded: source,
            destinationLoaded: dest,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            result.publicResult.conflict.kind,
            CONFLICT_KIND.BINARY_CONFLICT
        );
    });

    await runTest('scope approval covers source and destination deployment deltas', async () => {
        const versionA = loadedFromText('version-a');
        const versionB = loadedFromText('version-b');

        const sourceOnlyModificationUnselected = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionB,
            destinationLoaded: versionA,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            sourceOnlyModificationUnselected.publicResult.proposedAction,
            PROPOSED_ACTION.NO_CHANGE
        );
        assert.strictEqual(
            sourceOnlyModificationUnselected.publicResult.changedRelativeToDestination,
            true
        );
        assert.strictEqual(
            sourceOnlyModificationUnselected.publicResult.requiresScopeApproval,
            true
        );
        assert.strictEqual(
            sourceOnlyModificationUnselected.publicResult.proposedDestinationImpact,
            PROPOSED_DESTINATION_IMPACT.DESTINATION_CONTENT_MODIFICATION
        );

        const sourceAdded = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_ADDED
            }),
            baseLoaded: missingRef(),
            sourceLoaded: versionB,
            destinationLoaded: missingRef(),
            metadataName: COMPONENT
        });

        assert.strictEqual(sourceAdded.publicResult.requiresScopeApproval, true);
        assert.strictEqual(
            sourceAdded.publicResult.proposedDestinationImpact,
            PROPOSED_DESTINATION_IMPACT.DESTINATION_CONTENT_ADDITION
        );

        const sourceDeleted = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_DELETED
            }),
            baseLoaded: versionA,
            sourceLoaded: missingRef(),
            destinationLoaded: versionA,
            metadataName: COMPONENT
        });

        assert.strictEqual(sourceDeleted.publicResult.requiresScopeApproval, true);
        assert.strictEqual(
            sourceDeleted.publicResult.requiresDeletionConfirmation,
            true
        );

        const destModified = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionA,
            destinationLoaded: versionB,
            metadataName: COMPONENT
        });

        assert.strictEqual(destModified.publicResult.requiresScopeApproval, true);

        const destAdded = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_ADDED
            }),
            baseLoaded: missingRef(),
            sourceLoaded: missingRef(),
            destinationLoaded: versionB,
            metadataName: COMPONENT
        });

        assert.strictEqual(destAdded.publicResult.requiresScopeApproval, true);

        const unchanged = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification: CHANGE_CLASSIFICATION.UNCHANGED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionA,
            destinationLoaded: versionA,
            metadataName: COMPONENT
        });

        assert.strictEqual(unchanged.publicResult.requiresScopeApproval, false);

        const selectedChanged = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: true,
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionA,
            destinationLoaded: versionB,
            metadataName: COMPONENT
        });

        assert.strictEqual(selectedChanged.publicResult.requiresScopeApproval, false);

        const unknownDestinationChange = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: null,
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionA,
            destinationLoaded: versionB,
            metadataName: COMPONENT
        });

        assert.strictEqual(unknownDestinationChange.publicResult.requiresScopeApproval, true);

        const unknownSourceChange = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: null,
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: versionA,
            sourceLoaded: versionB,
            destinationLoaded: versionA,
            metadataName: COMPONENT
        });

        assert.strictEqual(unknownSourceChange.publicResult.requiresScopeApproval, true);

        const unresolved = await mergeLwcFile({
            fileInventory: makeFileInventory({
                selectedForDeployment: false,
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY
            }),
            baseLoaded: missingRef(),
            sourceLoaded: versionA,
            destinationLoaded: versionB,
            metadataName: COMPONENT
        });

        assert.strictEqual(unresolved.publicResult.requiresScopeApproval, true);
        assert.strictEqual(
            unresolved.publicResult.proposedDestinationImpact,
            PROPOSED_DESTINATION_IMPACT.DESTINATION_IMPACT_UNRESOLVED
        );
    });

    await runTest('customerDashboard synthetic bundle preview example', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.html': BASE_HTML,
                'customerDashboard.css': BASE_CSS,
                'customerDashboard.js': BASE_JS,
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'logo.svg': '<svg version="base"></svg>'
            },
            sourceFiles: {
                'customerDashboard.html': BASE_HTML.replace(
                    '</header>',
                    '    <button>Refresh</button>\n    </header>'
                ),
                'customerDashboard.css':
                    'block1\nsource-edit\nblock2\nblock3\n',
                'customerDashboard.js': `${BASE_JS}\n    handleRefresh() {}`,
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'logo.svg': '<svg version="source"></svg>',
                '__tests__/customerDashboard.test.js': "test('src', () => {});"
            },
            destinationFiles: {
                'customerDashboard.html': BASE_HTML.replace(
                    '</footer>',
                    '        <span>Loading</span>\n    </footer>'
                ),
                'customerDashboard.css':
                    'block1\nblock2\nblock3\ndest-edit\n',
                'customerDashboard.js': BASE_JS.replace(
                    'loadCustomers() {}',
                    'loadCustomers(force) {}'
                ),
                'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
                'helper.js': 'export const helper = 1;',
                'logo.svg': '<svg version="destination"></svg>',
                'icon': Buffer.from([9, 9, 9])
            }
        });

        try {
            const preview = await mergePreviewFromRepo(repo, {
                selectedFilePaths: [
                    bundleFile('customerDashboard.html'),
                    bundleFile('customerDashboard.js')
                ]
            });

            const byBundle = new Map(
                preview.files.map((file) => [file.bundleRelativePath, file])
            );

            const html = byBundle.get('customerDashboard.html');
            const css = byBundle.get('customerDashboard.css');
            const mainJs = byBundle.get('customerDashboard.js');
            const helper = byBundle.get('helper.js');
            const jestFile = byBundle.get('__tests__/customerDashboard.test.js');
            const meta = byBundle.get('customerDashboard.js-meta.xml');
            const logo = byBundle.get('logo.svg');

            assert.strictEqual(html.resolutionStatus, RESOLUTION_STATUS.AUTO_RESOLVED);
            assert.ok(
                preview.getProposedFileBytes(html.relativePath).includes('Refresh')
            );
            assert.ok(
                preview.getProposedFileBytes(html.relativePath).includes('Loading')
            );

            assert.strictEqual(css.resolutionStatus, RESOLUTION_STATUS.AUTO_RESOLVED);
            const cssText = preview
                .getProposedFileBytes(css.relativePath)
                .toString('utf8');
            assert.ok(cssText.includes('source-edit'));
            assert.ok(cssText.includes('dest-edit'));

            assert.strictEqual(
                mainJs.resolutionStatus,
                RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
            );
            assert.strictEqual(mainJs.selectedForDeployment, true);
            assert.strictEqual(helper.requiresScopeApproval, true);
            assert.strictEqual(
                helper.resolutionStatus,
                RESOLUTION_STATUS.AUTO_RESOLVED
            );
            assert.strictEqual(
                jestFile.changeClassification,
                CHANGE_CLASSIFICATION.SOURCE_ADDED
            );
            assert.strictEqual(jestFile.proposedAction, PROPOSED_ACTION.NO_CHANGE);
            assert.strictEqual(helper.proposedAction, PROPOSED_ACTION.ADD);
            assert.strictEqual(meta.proposedAction, PROPOSED_ACTION.NO_CHANGE);
            assert.strictEqual(
                logo.resolutionStatus,
                RESOLUTION_STATUS.UNRESOLVED_CONFLICT
            );

            const inventory = await buildLwcBundleInventory({
                repoPath: repo.repoPath,
                baseSha: repo.baseSha,
                sourceSha: repo.sourceSha,
                destinationSha: repo.destinationSha,
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT,
                selectedFilePaths: [
                    bundleFile('customerDashboard.html'),
                    bundleFile('customerDashboard.js')
                ]
            });

            assert.strictEqual(preview.files.length, inventory.files.length);
            assert.ok(preview.summary.methodMergeRequiredFiles >= 1);
            assert.ok(preview.summary.scopeApprovalRequiredFiles >= 1);
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('inventory integrity mismatch is rejected during preview build', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'helper.js': 'const x = 1;',
                'customerDashboard.js-meta.xml': '<x/>'
            },
            sourceFiles: {
                'helper.js': 'const x = 1;',
                'customerDashboard.js-meta.xml': '<x/>'
            },
            destinationFiles: {
                'helper.js': 'const x = 2;',
                'customerDashboard.js-meta.xml': '<x/>'
            }
        });

        try {
            const inventory = await buildLwcBundleInventory({
                repoPath: repo.repoPath,
                baseSha: repo.baseSha,
                sourceSha: repo.sourceSha,
                destinationSha: repo.destinationSha,
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT
            });

            const helper = inventory.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );
            const tampered = JSON.parse(JSON.stringify(inventory));
            const tamperedHelper = tampered.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );
            tamperedHelper.destination.sha256 = helper.base.sha256;

            await assert.rejects(
                () =>
                    buildLwcBundleMergePreview({
                        repoPath: repo.repoPath,
                        inventory: tampered
                    }),
                (error) =>
                    error instanceof LwcMergeInventoryError ||
                    error.code === MERGE_ERROR.INVENTORY_INTEGRITY
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('both added differently and overlapping text edits stay unresolved', async () => {
        const sourceA = loadedFromText('source-version');
        const destB = loadedFromText('destination-version');

        const bothAdded = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY
            }),
            baseLoaded: missingRef(),
            sourceLoaded: sourceA,
            destinationLoaded: destB,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            bothAdded.publicResult.conflict.kind,
            CONFLICT_KIND.BOTH_ADDED_DIFFERENTLY
        );

        const overlapBase = loadedFromText('alpha\nbeta\n');
        const overlapSource = loadedFromText('alpha\nSOURCE\nbeta\n');
        const overlapDest = loadedFromText('alpha\nDEST\nbeta\n');

        const overlap = await mergeLwcFile({
            fileInventory: makeFileInventory({
                fileType: 'html',
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            }),
            baseLoaded: overlapBase,
            sourceLoaded: overlapSource,
            destinationLoaded: overlapDest,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            overlap.publicResult.resolutionStatus,
            RESOLUTION_STATUS.UNRESOLVED_CONFLICT
        );
        assert.strictEqual(
            overlap.publicResult.conflict.kind,
            CONFLICT_KIND.TEXT_CONFLICT
        );
    });

    await runTest('main javascript one-sided modification preserves exact source bytes', async () => {
        const base = loadedFromText(BASE_JS);
        const source = loadedFromText(`${BASE_JS}\n// only source`);

        const result = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: base,
            sourceLoaded: source,
            destinationLoaded: base,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            result.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(
            result.proposedBytes.toString('utf8'),
            source.buffer.toString('utf8')
        );
    });

    await runTest('git mode handling preserves one-sided changes and resolves shared modes', async () => {
        const content = loadedFromText('same-content');
        const base644 = { ...content, mode: '100644' };
        const source755 = { ...content, mode: '100755' };
        const dest644 = { ...content, mode: '100644' };

        const sourceModeChange = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: base644,
            sourceLoaded: source755,
            destinationLoaded: base644,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            sourceModeChange.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(sourceModeChange.publicResult.proposedMode, '100755');

        const destModeChange = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: base644,
            sourceLoaded: base644,
            destinationLoaded: {
                ...content,
                mode: '100755'
            },
            metadataName: COMPONENT
        });

        assert.strictEqual(destModeChange.publicResult.proposedMode, '100755');

        const identicalMode = resolveProposedGitMode(
            base644,
            { ...content, mode: '100755' },
            { ...content, mode: '100755' }
        );

        assert.strictEqual(identicalMode.conflict, false);
        assert.strictEqual(identicalMode.mode, '100755');

        const identicalContentModeConflict = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            }),
            baseLoaded: base644,
            sourceLoaded: source755,
            destinationLoaded: {
                ...content,
                mode: '100664'
            },
            metadataName: COMPONENT
        });

        assert.strictEqual(
            identicalContentModeConflict.publicResult.conflict.kind,
            CONFLICT_KIND.FILE_MODE_CONFLICT
        );
    });

    await runTest('structural conflict preview removes stale bytes and blocks accessors', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>'
            },
            sourceFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                utils: 'source-file'
            },
            destinationFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'utils/helper.js': 'export const h = 1;'
            }
        });

        try {
            const preview = await mergePreviewFromRepo(repo);
            const utilsFile = preview.files.find(
                (file) => file.bundleRelativePath === 'utils'
            );
            const nestedHelper = preview.files.find(
                (file) => file.bundleRelativePath === 'utils/helper.js'
            );

            assert.strictEqual(
                utilsFile.conflict?.kind || nestedHelper.conflict?.kind,
                CONFLICT_KIND.PATH_STRUCTURE_CONFLICT
            );
            assert.strictEqual(
                preview.getProposedFileBytes(utilsFile.relativePath),
                null
            );
            assert.strictEqual(
                preview.getProposedFileBytes(nestedHelper.relativePath),
                null
            );

            const meta = preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js-meta.xml'
            );
            const bytes = preview.getProposedFileBytes(meta.relativePath);
            assert.ok(bytes);
            assert.strictEqual(bytes.toString('utf8'), '<x/>');

            const copied = preview.getProposedFileBytes(meta.relativePath);
            copied[0] = 0x58;
            const again = preview.getProposedFileBytes(meta.relativePath);
            assert.notStrictEqual(again[0], 0x58);
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('complete bundle removal review excludes unresolved bundles', async () => {
        const allDeleted = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.BOTH_DELETED
            }),
            baseLoaded: loadedFromText('gone'),
            sourceLoaded: missingRef(),
            destinationLoaded: missingRef(),
            metadataName: COMPONENT
        });

        assert.strictEqual(
            allDeleted.publicResult.resolutionStatus,
            RESOLUTION_STATUS.DELETION_PENDING
        );
        assert.strictEqual(
            allDeleted.publicResult.requiresDeletionConfirmation,
            true
        );

        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>'
            },
            sourceFiles: {},
            removeInSource: ['customerDashboard.js-meta.xml'],
            destinationFiles: {},
            removeInDestination: ['customerDashboard.js-meta.xml']
        });

        try {
            const preview = await mergePreviewFromRepo(repo);
            assert.strictEqual(preview.summary.requiresBundleRemovalReview, true);
            assert.strictEqual(
                preview.summary.deletionConfirmationRequiredFiles,
                preview.files.length
            );
            assert.strictEqual(
                preview.getProposedFileBytes(
                    bundleFile('customerDashboard.js-meta.xml')
                ),
                null
            );
        } finally {
            await repo.cleanup();
        }

        const unresolvedRepo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'logo.svg': '<svg base/>'
            },
            sourceFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'logo.svg': '<svg source/>'
            },
            destinationFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'logo.svg': '<svg destination/>'
            }
        });

        try {
            const preview = await mergePreviewFromRepo(unresolvedRepo);
            assert.strictEqual(preview.summary.requiresBundleRemovalReview, false);
        } finally {
            await unresolvedRepo.cleanup();
        }
    });

    await runTest('branch-selected bytes preserve encoding fixtures exactly', async () => {
        const crlf = loadedFromText('alpha\r\nbeta\r\n', '100644');
        const result = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED
            }),
            baseLoaded: loadedFromText('alpha\nbeta\n'),
            sourceLoaded: crlf,
            destinationLoaded: loadedFromText('alpha\nbeta\n'),
            metadataName: COMPONENT
        });

        assert.ok(result.proposedBytes.equals(crlf.buffer));
        assert.strictEqual(
            result.publicResult.result.sha256,
            sha256Buffer(crlf.buffer)
        );

        const bomText = '\uFEFF<?xml version="1.0"?>\n';
        const bom = loadedFromText(bomText);
        const bomResult = await mergeLwcFile({
            fileInventory: makeFileInventory({
                fileType: 'xml',
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: loadedFromText('plain'),
            sourceLoaded: loadedFromText('plain'),
            destinationLoaded: bom,
            metadataName: COMPONENT
        });

        assert.ok(bomResult.proposedBytes.equals(bom.buffer));
        assert.strictEqual(bomResult.proposedBytes.length, bom.buffer.length);

        const empty = loadedFromText('');
        const emptyResult = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.UNCHANGED
            }),
            baseLoaded: empty,
            sourceLoaded: empty,
            destinationLoaded: empty,
            metadataName: COMPONENT
        });

        assert.strictEqual(emptyResult.proposedBytes.length, 0);
        assert.strictEqual(
            previewEmptyLength(emptyResult.proposedBytes),
            0
        );
    });

    await runTest('trusted inventory validation rejects duplicate and out-of-scope paths', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: { 'customerDashboard.js-meta.xml': '<x/>' }
        });

        try {
            const inventory = await buildLwcBundleInventory({
                repoPath: repo.repoPath,
                baseSha: repo.baseSha,
                sourceSha: repo.sourceSha,
                destinationSha: repo.destinationSha,
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT
            });

            const duplicate = JSON.parse(JSON.stringify(inventory));
            duplicate.files.push({ ...duplicate.files[0] });

            await assert.rejects(
                () =>
                    buildLwcBundleMergePreview({
                        repoPath: repo.repoPath,
                        inventory: duplicate
                    }),
                (error) => error.code === MERGE_ERROR.INVALID_INPUT
            );

            const outside = JSON.parse(JSON.stringify(inventory));
            outside.files[0].relativePath =
                'force-app/main/default/lwc/other/component.js';

            await assert.rejects(
                () =>
                    buildLwcBundleMergePreview({
                        repoPath: repo.repoPath,
                        inventory: outside
                    }),
                (error) => error.code === MERGE_ERROR.INVALID_INPUT
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('classification matrix covers remaining change types', async () => {
        const base = loadedFromText('base');
        const changed = loadedFromText('changed');
        const identical = loadedFromText('same-addition');

        const bothModifiedIdentical = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_IDENTICALLY
            }),
            baseLoaded: base,
            sourceLoaded: changed,
            destinationLoaded: changed,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            bothModifiedIdentical.publicResult.resolutionStrategy,
            RESOLUTION_STRATEGY.IDENTICAL_BYTES
        );

        const bothAddedIdentical = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification: CHANGE_CLASSIFICATION.BOTH_ADDED_IDENTICALLY
            }),
            baseLoaded: missingRef(),
            sourceLoaded: identical,
            destinationLoaded: identical,
            metadataName: COMPONENT
        });

        assert.strictEqual(
            bothAddedIdentical.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );

        const destDeletedSourceModified = await mergeLwcFile({
            fileInventory: makeFileInventory({
                changeClassification:
                    CHANGE_CLASSIFICATION.DESTINATION_DELETED_SOURCE_MODIFIED
            }),
            baseLoaded: base,
            sourceLoaded: changed,
            destinationLoaded: missingRef(),
            metadataName: COMPONENT
        });

        assert.strictEqual(
            destDeletedSourceModified.publicResult.conflict.kind,
            CONFLICT_KIND.DELETE_VS_MODIFY
        );

        const binaryDest = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'icon',
                fileType: 'png',
                changeClassification: CHANGE_CLASSIFICATION.DESTINATION_MODIFIED
            }),
            baseLoaded: loadedFromBinary(Buffer.from([1, 2, 3])),
            sourceLoaded: loadedFromBinary(Buffer.from([1, 2, 3])),
            destinationLoaded: loadedFromBinary(Buffer.from([9, 9, 9])),
            metadataName: COMPONENT
        });

        assert.ok(binaryDest.proposedBytes.equals(Buffer.from([9, 9, 9])));
    });

    await runTest('path structure conflict detection flags incompatible proposed paths', async () => {
        const results = [
            {
                relativePath: `${BUNDLE_ROOT}/utils`,
                proposedExists: true
            },
            {
                relativePath: `${BUNDLE_ROOT}/utils/helper.js`,
                proposedExists: true
            }
        ];

        const conflicts = detectPathStructureConflicts(results);
        assert.strictEqual(conflicts.size, 2);
    });

    await runTest('merge preview does not mutate git repository state', async () => {
        const repo = await seedThreeWayRepo({
            baseFiles: {
                'customerDashboard.js-meta.xml': '<x/>',
                'customerDashboard.html': BASE_HTML,
                'customerDashboard.css': BASE_CSS,
                'customerDashboard.js': BASE_JS
            }
        });

        try {
            const headBefore = await revParse(repo.repoPath);
            const statusBefore = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'status', '--porcelain'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout;

            await mergePreviewFromRepo(repo);

            const headAfter = await revParse(repo.repoPath);
            const statusAfter = (
                await execFileAsync(
                    'git',
                    ['-C', repo.repoPath, 'status', '--porcelain'],
                    { maxBuffer: 10 * 1024 * 1024 }
                )
            ).stdout;

            assert.strictEqual(headBefore, headAfter);
            assert.strictEqual(statusBefore, statusAfter);
        } finally {
            await repo.cleanup();
        }
    });

    console.log(
        `\nLWC file merge tests finished. Passed: ${passCount}, Failed: ${failCount}`
    );
}

function previewEmptyLength(buffer) {
    return buffer ? buffer.length : -1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});