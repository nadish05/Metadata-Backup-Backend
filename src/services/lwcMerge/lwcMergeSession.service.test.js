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
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    getLwcMergeSession,
    getLwcMergeArtifact
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    setLimitsForTests,
    resetLimitsForTests,
    SESSION_STATUS
} = require('./lwcMergeSession.store');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');
const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { sha256Buffer } = require('./lwcMergeInventory.service');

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

const BASE_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    customers = [];

    loadCustomers() {
        return this.customers;
    }

    calculateTotal() {
        return 0;
    }
}`;

async function seedPhase4Repo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-phase4-')
    );

    await initRepo(repoPath);

    const baseFiles = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': BASE_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': 'export const helper = "base";',
        'legacy.js': 'export const legacy = true;'
    };

    await applyBundleState(repoPath, baseFiles);
    await commitAll(repoPath, 'base');
    const baseSha = await revParse(repoPath);

    const sourceFiles = {
        ...baseFiles,
        'customerDashboard.js': BASE_JS.replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.length;\n    }\n\n    handleRefresh() {\n        this.loadCustomers();\n    }'
        ),
        'customerDashboard.css': 'h1 { color: red; }\n',
        'customerDashboard.html':
            '<template><h1>Dashboard</h1><button>Refresh</button></template>',
        'helper.js': 'export const helper = "source-change";'
    };

    await git(repoPath, ['reset', '--hard', baseSha]);
    await applyBundleState(repoPath, sourceFiles, ['legacy.js']);
    await commitAll(repoPath, 'source');
    const sourceSha = await revParse(repoPath);

    const destinationFiles = {
        ...baseFiles,
        'customerDashboard.js': BASE_JS.replace(
            'loadCustomers() {\n        return this.customers;\n    }',
            'loadCustomers(force) {\n        return force ? [] : this.customers;\n    }'
        ).replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
        ),
        'customerDashboard.css': 'h1 { color: green; }\n',
        'helper.js': 'export const helper = "destination-change";'
    };

    await git(repoPath, ['reset', '--hard', baseSha]);
    await applyBundleState(repoPath, destinationFiles);
    await commitAll(repoPath, 'destination');
    const destinationSha = await revParse(repoPath);

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);

    return {
        repoPath,
        baseSha,
        sourceSha,
        destinationSha,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            resetLwcMergeRepositoryAccessForTests();
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

const MOCK_ORG_ID = '00D000000000MOCK';

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: MOCK_ORG_ID,
        comparisonId: 'cmp-test-1',
        deploymentPlanId: 'plan-test-1',
        ...overrides
    };
}

function sessionBody(repo, overrides = {}) {
    return {
        ...authContext(),
        repoUrl: 'direct-local-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT,
                selectedFilePaths: [
                    bundleFile('customerDashboard.js'),
                    bundleFile('customerDashboard.html')
                ]
            }
        ],
        ...overrides
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest('missing OAuth credentials are rejected on create', async () => {
        await assert.rejects(
            () =>
                createLwcMergeSession({
                    repoUrl: 'direct-local',
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    comparisonId: 'cmp-test-1',
                    deploymentPlanId: 'plan-test-1',
                    bundles: [
                        {
                            metadataName: COMPONENT,
                            bundleDirectory: BUNDLE_ROOT,
                            selectedFilePaths: []
                        }
                    ]
                }),
            (error) => error.code === LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED
        );
    });

    await runTest('rejects client-supplied inventory on session create', async () => {
        await assert.rejects(
            () =>
                createLwcMergeSession({
                    ...sessionBody({ repoPath: 'x' }),
                    inventory: { tampered: true }
                }),
            (error) => error.code === LWC_MERGE_ERROR.INVALID_REQUEST
        );
    });

    await runTest('session ownership binding via comparison and deployment plan', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            assert.ok(created.lwcMergeSessionId.startsWith('lwc_merge_'));

            await assert.rejects(
                () =>
                    getLwcMergeSession(
                        created.lwcMergeSessionId,
                        authContext({ comparisonId: 'other-comparison' })
                    ),
                (error) => error.code === LWC_MERGE_ERROR.CORRELATION_MISMATCH
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
        }
    });

    await runTest('customerDashboard integration flow create preview resolve approve seal', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            assert.strictEqual(created.status, SESSION_STATUS.CREATED);
            assert.strictEqual(created.gitPins.sourceHeadSha, repo.sourceSha);
            assert.strictEqual(created.gitPins.destinationHeadSha, repo.destinationSha);

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            assert.ok(previewed.previewIdentity);
            assert.ok(previewed.bundles[0].preview.summary.methodMergeRequiredFiles >= 1);

            const mainJs = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );
            const css = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );
            const helper = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );
            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            assert.strictEqual(
                mainJs.resolutionStatus,
                RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
            );
            assert.strictEqual(css.resolutionStatus, RESOLUTION_STATUS.UNRESOLVED_CONFLICT);
            assert.strictEqual(helper.requiresScopeApproval, true);
            const resolveRevision = previewed.revision;

            const declarationChoices = (
                mainJs.methodMergePreview?.declarations || []
            )
                .filter((entry) =>
                    ['CONFLICT', 'DELETION_PENDING'].includes(entry.status)
                )
                .map((entry) => {
                    let strategy = 'ACCEPT_SOURCE';

                    if (entry.declarationId.includes('calculateTotal')) {
                        strategy = 'ACCEPT_SOURCE';
                    } else if (entry.sourceText != null && entry.destText == null) {
                        strategy = 'ACCEPT_SOURCE';
                    } else if (entry.destText != null && entry.sourceText == null) {
                        strategy = 'ACCEPT_DESTINATION';
                    } else if (entry.destText != null) {
                        strategy = 'ACCEPT_DESTINATION';
                    }

                    return {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: mainJs.relativePath,
                        declarationId: entry.declarationId,
                        strategy
                    };
                });

            assert.ok(declarationChoices.length >= 1);

            const initialFileChoices = [
                {
                    bundleIdentity: repo.bundleIdentity,
                    relativePath: css.relativePath,
                    strategy: 'ACCEPT_DESTINATION'
                }
            ];

            for (const file of previewed.bundles[0].preview.files) {
                if (
                    file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT &&
                    file.bundleRelativePath !== 'customerDashboard.css'
                ) {
                    initialFileChoices.push({
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: file.relativePath,
                        strategy:
                            file.conflict?.kind === 'DELETE_VS_MODIFY'
                                ? 'ACCEPT_SOURCE'
                                : 'ACCEPT_DESTINATION'
                    });
                }
            }

            const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: resolveRevision,
                declarationChoices,
                fileChoices: initialFileChoices
            });

            assert.strictEqual(resolved.revision, resolveRevision + 1);

            const refreshedBundle = resolved.bundles[0];
            const deletionRequiredFiles = refreshedBundle.preview.files.filter(
                (file) => file.requiresDeletionConfirmation
            );
            const declarationDeletionApprovals = [];

            for (const file of refreshedBundle.preview.files) {
                for (const entry of file.methodMergePreview?.declarations || []) {
                    if (entry.status === 'DELETION_PENDING') {
                        declarationDeletionApprovals.push({
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: file.relativePath,
                            declarationId: entry.declarationId,
                            kind: 'DECLARATION_DELETION'
                        });
                    }
                }
            }

            const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: resolved.revision,
                    scopeApprovals: refreshedBundle.preview.files
                        .filter((file) => file.requiresScopeApproval)
                        .map((file) => ({
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: file.relativePath
                        })),
                    deletionApprovals: [
                        ...deletionRequiredFiles.map((file) => ({
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: file.relativePath,
                            kind: 'FILE_DELETION'
                        })),
                        ...declarationDeletionApprovals
                    ]
                }
            );

            assert.strictEqual(
                approved.readiness.readyToSeal,
                true,
                JSON.stringify(approved.readiness.requirements, null, 2)
            );

            const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: approved.revision
            });

            assert.strictEqual(sealed.status, SESSION_STATUS.SEALED);
            assert.ok(sealed.manifest.integrityDigest);
            const manifestForDigest = { ...sealed.manifest };
            delete manifestForDigest.sealedAt;
            delete manifestForDigest.integrityDigest;
            assert.strictEqual(
                computeManifestDigest(manifestForDigest),
                sealed.manifest.integrityDigest
            );

            const artifactEntry = sealed.manifest.bundles[0].files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );
            assert.ok(artifactEntry.artifactId);

            const artifact = await getLwcMergeArtifact(
                created.lwcMergeSessionId,
                artifactEntry.artifactId,
                authContext()
            );

            assert.strictEqual(artifact.sha256, artifactEntry.finalArtifactSha256);

            await assert.rejects(
                () =>
                    resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: sealed.revision,
                        fileChoices: [
                            {
                                bundleIdentity: repo.bundleIdentity,
                                relativePath: css.relativePath,
                                strategy: 'ACCEPT_SOURCE'
                            }
                        ]
                    }),
                (error) => error.code === LWC_MERGE_ERROR.SESSION_SEALED
            );

            const sealedAgain = await sealLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            assert.strictEqual(sealedAgain.idempotent, true);
        } finally {
            await repo.cleanup();
            clearAllSessions();
        }
    });

    await runTest('stale revision is rejected', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            await assert.rejects(
                () =>
                    resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision - 1,
                        fileChoices: [
                            {
                                bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                                relativePath: `${BUNDLE_ROOT}/customerDashboard.css`,
                                strategy: 'ACCEPT_DESTINATION'
                            }
                        ]
                    }),
                (error) => error.code === LWC_MERGE_ERROR.STALE_REVISION
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
        }
    });

    await runTest('duplicate bundle selection is rejected', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            await assert.rejects(
                () =>
                    createLwcMergeSession({
                        ...sessionBody(repo),
                        bundles: [
                            {
                                metadataName: COMPONENT,
                                bundleDirectory: BUNDLE_ROOT,
                                selectedFilePaths: []
                            },
                            {
                                metadataName: COMPONENT,
                                bundleDirectory: BUNDLE_ROOT,
                                selectedFilePaths: []
                            }
                        ]
                    }),
                (error) => error.code === LWC_MERGE_ERROR.DUPLICATE_BUNDLE
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('seal blocked while unresolved file conflicts remain', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            await assert.rejects(
                () =>
                    sealLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
        }
    });

    console.log(`\nLWC session tests: ${passCount} passed, ${failCount} failed`);
}

main();