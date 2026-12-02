'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const rm = util.promisify(fs.rm);

const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    getLwcMergeSession,
    getLwcMergeManifest,
    getLwcMergeArtifact
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    readSessionRaw,
    resetLimitsForTests,
    setLimitsForTests,
    purgeExpiredSessions,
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
const {
    acquireSessionMutationGuard,
    releaseSessionMutationGuard,
    withSessionMutationGuard,
    resetMutationGuardsForTests
} = require('./lwcMergeSessionMutation.util');
const {
    setSessionLimitsForTests,
    resetSessionLimitsForTests,
    measureBundlesRetainedBytes
} = require('./lwcMergeSessionLimits.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const { listMissingApprovals } = require('./lwcMergeResolution.service');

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

async function revParse(repoPath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-parse', 'HEAD'],
        { maxBuffer: 50 * 1024 * 1024 }
    );
    return stdout.trim();
}

const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';
const COMPONENT = 'customerDashboard';
const LOAD_CUSTOMERS_METHOD_DECLARATION_ID =
    'class:CustomerDashboard:instance:method:loadCustomers';

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00D000000000MOCK',
        comparisonId: 'cmp-phase42',
        deploymentPlanId: 'plan-phase42',
        ...overrides
    };
}

async function seedDeletionOnlyRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-p42-del-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    const write = async (rel, content) => {
        const absolute = path.join(repoPath, ...`${BUNDLE_ROOT}/${rel}`.split('/'));
        await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
        await fs.promises.writeFile(absolute, content, 'utf8');
    };

    await write('customerDashboard.js-meta.xml', '<LightningComponentBundle/>');
    await write('legacy.js', 'export const legacy = true;');
    await write('customerDashboard.js', 'export default class CustomerDashboard {}\n');

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = await revParse(repoPath);

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/legacy.js`.split('/'))
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = await revParse(repoPath);

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('legacy.js', 'export const legacy = "destination";\n');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = await revParse(repoPath);

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);

    return {
        repoPath,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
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
        path.join(os.tmpdir(), 'lwc-p42-phase4-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    const write = async (rel, content) => {
        const absolute = path.join(
            repoPath,
            ...`${BUNDLE_ROOT}/${rel}`.split('/')
        );
        await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
        await fs.promises.writeFile(absolute, content, 'utf8');
    };

    const baseFiles = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': BASE_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': 'export const helper = "base";',
        'legacy.js': 'export const legacy = true;'
    };

    for (const [name, content] of Object.entries(baseFiles)) {
        await write(name, content);
    }

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = await revParse(repoPath);

    const sourceJs = BASE_JS.replace(
        'calculateTotal() {\n        return 0;\n    }',
        'calculateTotal() {\n        return this.customers.length;\n    }\n\n    handleRefresh() {\n        this.loadCustomers();\n    }'
    );

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('customerDashboard.js', sourceJs);
    await write('customerDashboard.css', 'h1 { color: red; }\n');
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/legacy.js`.split('/'))
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = await revParse(repoPath);

    const destJs = BASE_JS.replace(
        'loadCustomers() {\n        return this.customers;\n    }',
        'loadCustomers(force) {\n        return force ? [] : this.customers;\n    }'
    ).replace(
        'calculateTotal() {\n        return 0;\n    }',
        'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
    );

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('customerDashboard.js', destJs);
    await write('customerDashboard.css', 'h1 { color: green; }\n');
    await write('helper.js', 'export const helper = "destination-change";');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = await revParse(repoPath);

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);

    return {
        repoPath,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

const SOURCE_JS_DECLARATION_DELETION = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    calculateTotal() {
        return 0;
    }
}`;

async function seedDeclarationDeletionRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-p42-decl-del-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    const write = async (rel, content) => {
        const absolute = path.join(
            repoPath,
            ...`${BUNDLE_ROOT}/${rel}`.split('/')
        );
        await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
        await fs.promises.writeFile(absolute, content, 'utf8');
    };

    const baseFiles = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': BASE_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>'
    };

    for (const [name, content] of Object.entries(baseFiles)) {
        await write(name, content);
    }

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = await revParse(repoPath);

    const destJs = BASE_JS.replace(
        'calculateTotal() {\n        return 0;\n    }',
        'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
    );

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('customerDashboard.js', SOURCE_JS_DECLARATION_DELETION);
    await write('customerDashboard.css', 'h1 { color: red; }\n');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = await revParse(repoPath);

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('customerDashboard.js', destJs);
    await write('customerDashboard.css', 'h1 { color: green; }\n');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = await revParse(repoPath);

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);

    return {
        repoPath,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

async function seedBundleRemovalRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-p42-bundle-rm-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    const write = async (rel, content) => {
        const absolute = path.join(repoPath, ...`${BUNDLE_ROOT}/${rel}`.split('/'));
        await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
        await fs.promises.writeFile(absolute, content, 'utf8');
    };

    await write('customerDashboard.js-meta.xml', '<LightningComponentBundle/>');
    await write(
        'customerDashboard.js',
        'export default class CustomerDashboard {}\n'
    );

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = await revParse(repoPath);

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/customerDashboard.js-meta.xml`.split('/'))
    );
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/customerDashboard.js`.split('/'))
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = await revParse(repoPath);

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/customerDashboard.js-meta.xml`.split('/'))
    );
    await fs.promises.unlink(
        path.join(repoPath, ...`${BUNDLE_ROOT}/customerDashboard.js`.split('/'))
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = await revParse(repoPath);

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);

    return {
        repoPath,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

function integrationSelectedFiles() {
    return [
        `${BUNDLE_ROOT}/customerDashboard.js`,
        `${BUNDLE_ROOT}/customerDashboard.html`
    ];
}

function buildDeclarationChoices(mainJs, bundleIdentity) {
    return (mainJs.methodMergePreview?.declarations || [])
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
                bundleIdentity,
                relativePath: mainJs.relativePath,
                declarationId: entry.declarationId,
                strategy
            };
        });
}

function buildConflictFileChoices(previewed, bundleIdentity) {
    const choices = [];

    for (const file of previewed.bundles[0].preview.files) {
        if (file.resolutionStatus !== RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
            continue;
        }

        choices.push({
            bundleIdentity,
            relativePath: file.relativePath,
            strategy:
                file.conflict?.kind === 'DELETE_VS_MODIFY'
                    ? 'ACCEPT_SOURCE'
                    : 'ACCEPT_DESTINATION'
        });
    }

    return choices;
}

function assertReadinessReadyToSeal(readiness, label = '') {
    assert.strictEqual(readiness.requirements.unresolvedFiles, 0, label);
    assert.strictEqual(readiness.requirements.missingScopeApprovals, 0, label);
    assert.strictEqual(readiness.requirements.missingDeletionApprovals, 0, label);
    assert.strictEqual(readiness.requirements.bundleRemovalReviews, 0, label);
    assert.strictEqual(readiness.requirements.structuralBlockers, 0, label);
    assert.strictEqual(readiness.requirements.orderingBlockers, 0, label);
    assert.strictEqual(readiness.readyToSeal, true, label);
}

async function driveCustomerDashboardToSealed(sessionId, repo, auth, previewed) {
    const bundle = previewed.bundles[0];
    const mainJs = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.js'
    );
    const css = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.css'
    );

    const declarationChoices = buildDeclarationChoices(
        mainJs,
        repo.bundleIdentity
    );

    const fileChoices = [
        {
            bundleIdentity: repo.bundleIdentity,
            relativePath: css.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        },
        ...buildConflictFileChoices(previewed, repo.bundleIdentity)
    ];

    const resolved = await resolveLwcMergeSession(sessionId, {
        ...auth,
        expectedRevision: previewed.revision,
        declarationChoices,
        fileChoices
    });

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

    const approved = await approveLwcMergeSession(sessionId, {
        ...auth,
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
    });

    assertReadinessReadyToSeal(
        approved.readiness,
        JSON.stringify(approved.readiness.requirements, null, 2)
    );

    const sealed = await sealLwcMergeSession(sessionId, {
        ...auth,
        expectedRevision: approved.revision
    });

    assert.strictEqual(sealed.status, SESSION_STATUS.SEALED);

    return { sealed, approved, resolved };
}

function snapshotBundleState(session, readiness = null) {
    const bundle = session.bundles[0];
    const proposedHashes = {};

    if (bundle.proposedByteStore instanceof Map) {
        for (const [key, buffer] of bundle.proposedByteStore.entries()) {
            proposedHashes[key] = buffer.toString('utf8');
        }
    }

    return {
        revision: session.revision,
        status: session.status,
        readiness: readiness ? JSON.stringify(readiness.requirements) : null,
        scopeApprovals: JSON.stringify(bundle.scopeApprovals || []),
        deletionApprovals: JSON.stringify(bundle.deletionApprovals || []),
        declarationLogs: JSON.stringify(bundle.declarationResolutionLogByPath || {}),
        proposedHashes,
        fileStatuses: (bundle.preview?.files || []).map((file) => ({
            path: file.bundleRelativePath,
            status: file.resolutionStatus
        }))
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetSessionLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest('mutation guard blocks second concurrent acquisition', async () => {
        const sessionId = 'lwc_merge_guard_unit';
        acquireSessionMutationGuard(sessionId);

        await assert.rejects(
            () =>
                withSessionMutationGuard(sessionId, async () => {
                    return 'unused';
                }),
            (error) => error.code === LWC_MERGE_ERROR.MUTATION_IN_PROGRESS
        );

        releaseSessionMutationGuard(sessionId);
        await withSessionMutationGuard(sessionId, async () => true);
    });

    await runTest('held mutation guard rejects resolve until released', async () => {
        const repo = await seedDeletionOnlyRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: []
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            acquireSessionMutationGuard(created.lwcMergeSessionId);

            const blocked = await resolveLwcMergeSession(
                created.lwcMergeSessionId,
                {
                    ...authContext(),
                    expectedRevision: previewed.revision,
                    fileChoices: [
                        {
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: `${BUNDLE_ROOT}/customerDashboard.js-meta.xml`,
                            strategy: 'ACCEPT_SOURCE'
                        }
                    ]
                }
            ).catch((error) => error);

            assert.ok(blocked instanceof Error);
            assert.strictEqual(blocked.code, LWC_MERGE_ERROR.MUTATION_IN_PROGRESS);

            releaseSessionMutationGuard(created.lwcMergeSessionId);

            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            const resolved = await resolveLwcMergeSession(
                created.lwcMergeSessionId,
                {
                    ...authContext(),
                    expectedRevision: previewed.revision,
                    fileChoices: [
                        {
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: legacy.relativePath,
                            strategy: 'ACCEPT_SOURCE'
                        }
                    ]
                }
            );

            assert.strictEqual(resolved.revision, previewed.revision + 1);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetMutationGuardsForTests();
        }
    });

    await runTest('atomic resolve after partial file work rolls back all session fields', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [
                            `${BUNDLE_ROOT}/customerDashboard.js`,
                            `${BUNDLE_ROOT}/customerDashboard.css`
                        ]
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const rawBefore = readSessionRaw(created.lwcMergeSessionId);
            const before = snapshotBundleState(rawBefore);
            const css = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );
            const mainJs = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );

            await assert.rejects(
                () =>
                    resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision,
                        fileChoices: [
                            {
                                bundleIdentity: repo.bundleIdentity,
                                relativePath: css.relativePath,
                                strategy: 'ACCEPT_DESTINATION'
                            }
                        ],
                        declarationChoices: [
                            {
                                bundleIdentity: repo.bundleIdentity,
                                relativePath: mainJs.relativePath,
                                declarationId: 'declaration-does-not-exist',
                                strategy: 'ACCEPT_SOURCE'
                            }
                        ]
                    }),
                (error) => error.code === LWC_MERGE_ERROR.INVALID_RESOLUTION
            );

            const rawAfter = readSessionRaw(created.lwcMergeSessionId);
            const after = snapshotBundleState(rawAfter);
            assert.deepStrictEqual(after, before);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('failed resolve preserves existing scope approvals', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: integrationSelectedFiles()
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const helper = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );

            assert.strictEqual(helper.requiresScopeApproval, true);

            const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                scopeApprovals: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: helper.relativePath
                    }
                ]
            });

            assert.strictEqual(approved.bundles[0].scopeApprovals.length, 1);

            const stateAfterApproval = snapshotBundleState(
                readSessionRaw(created.lwcMergeSessionId)
            );

            await assert.rejects(
                () =>
                    resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: approved.revision,
                        fileChoices: [
                            {
                                bundleIdentity: repo.bundleIdentity,
                                relativePath: `${BUNDLE_ROOT}/missing.js`,
                                strategy: 'ACCEPT_SOURCE'
                            }
                        ]
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNKNOWN_FILE
            );

            const raw = readSessionRaw(created.lwcMergeSessionId);
            assert.strictEqual(raw.bundles[0].scopeApprovals.length, 1);
            assert.deepStrictEqual(
                snapshotBundleState(raw),
                stateAfterApproval
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('successful resolve clears scope and deletion approvals', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: integrationSelectedFiles()
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const helper = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );
            const css = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );
            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            assert.strictEqual(helper.requiresScopeApproval, true);

            const interim = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: legacy.relativePath,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            });

            const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: interim.revision,
                scopeApprovals: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: helper.relativePath
                    }
                ],
                deletionApprovals: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: legacy.relativePath,
                        kind: 'FILE_DELETION'
                    }
                ]
            });

            const rawBeforeResolve = readSessionRaw(created.lwcMergeSessionId);
            assert.strictEqual(rawBeforeResolve.bundles[0].scopeApprovals.length, 1);
            assert.strictEqual(rawBeforeResolve.bundles[0].deletionApprovals.length, 1);

            await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: approved.revision,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: css.relativePath,
                        strategy: 'ACCEPT_DESTINATION'
                    }
                ]
            });

            const raw = readSessionRaw(created.lwcMergeSessionId);
            assert.strictEqual(raw.bundles[0].scopeApprovals.length, 0);
            assert.strictEqual(raw.bundles[0].deletionApprovals.length, 0);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('declaration deletion approval required before seal', async () => {
        const repo = await seedDeclarationDeletionRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: integrationSelectedFiles()
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const mainJs = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );
            const loadCustomersDeletion = (
                mainJs.methodMergePreview?.declarations || []
            ).find(
                (entry) =>
                    entry.declarationId === LOAD_CUSTOMERS_METHOD_DECLARATION_ID &&
                    entry.status === 'DELETION_PENDING'
            );

            assert.ok(loadCustomersDeletion, 'expected loadCustomers deletion pending');

            const css = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );

            const declarationChoices = buildDeclarationChoices(
                mainJs,
                repo.bundleIdentity
            ).map((choice) =>
                choice.declarationId === LOAD_CUSTOMERS_METHOD_DECLARATION_ID
                    ? { ...choice, strategy: 'ACCEPT_SOURCE' }
                    : choice
            );

            assert.ok(
                declarationChoices.some(
                    (choice) =>
                        choice.declarationId === LOAD_CUSTOMERS_METHOD_DECLARATION_ID &&
                        choice.strategy === 'ACCEPT_SOURCE'
                ),
                'expected loadCustomers deletion resolved from source side'
            );

            const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                declarationChoices,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: css.relativePath,
                        strategy: 'ACCEPT_DESTINATION'
                    },
                    ...buildConflictFileChoices(previewed, repo.bundleIdentity)
                ]
            });

            const resolvedMainJs = resolved.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );

            assert.strictEqual(
                resolvedMainJs.resolutionStatus,
                RESOLUTION_STATUS.AUTO_RESOLVED
            );
            assert.strictEqual(
                resolvedMainJs.methodMergePreview?.structuralVerification?.verified,
                true
            );
            assert.strictEqual(
                resolvedMainJs.methodMergePreview?.fullyResolved,
                true
            );

            const loadCustomersDeclarationId = loadCustomersDeletion.declarationId;

            const loadCustomersApprovalTarget =
                resolvedMainJs.methodMergePreview.declarations.find(
                    (entry) => entry.declarationId === loadCustomersDeclarationId
                );

            assert.ok(loadCustomersApprovalTarget);
            assert.strictEqual(loadCustomersApprovalTarget.status, 'RESOLVED');
            assert.strictEqual(loadCustomersApprovalTarget.included, false);
            assert.strictEqual(
                loadCustomersApprovalTarget.requiresDeletionApproval,
                true
            );
            assert.ok(
                !resolvedMainJs.methodMergePreview.composedContent.includes(
                    'loadCustomers()'
                )
            );
            assert.ok(
                resolvedMainJs.methodMergePreview.composedContent.includes(
                    'calculateTotal()'
                )
            );

            const resolvedCss = resolved.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );

            assert.strictEqual(
                loadCustomersDeclarationId,
                LOAD_CUSTOMERS_METHOD_DECLARATION_ID
            );

            const declarationDeletionApproval = {
                bundleIdentity: repo.bundleIdentity,
                relativePath: resolvedMainJs.relativePath,
                declarationId: loadCustomersDeclarationId,
                kind: 'DECLARATION_DELETION'
            };

            assert.strictEqual(
                resolved.readiness.requirements.unresolvedFiles,
                0
            );
            assert.strictEqual(
                resolved.readiness.requirements.missingScopeApprovals,
                1
            );
            assert.strictEqual(
                resolved.readiness.requirements.missingDeletionApprovals,
                1
            );
            assert.strictEqual(
                resolved.readiness.requirements.bundleRemovalReviews,
                0
            );
            assert.strictEqual(
                resolved.readiness.requirements.structuralBlockers,
                0
            );
            assert.strictEqual(
                resolved.readiness.requirements.orderingBlockers,
                0
            );

            const missingAfterResolve = listMissingApprovals(
                readSessionRaw(created.lwcMergeSessionId).bundles[0],
                readSessionRaw(created.lwcMergeSessionId).previewIdentity
            );

            assert.strictEqual(missingAfterResolve.missingScope.length, 1);
            assert.strictEqual(
                missingAfterResolve.missingScope[0].relativePath,
                resolvedCss.relativePath
            );
            assert.strictEqual(missingAfterResolve.missingDeletion.length, 1);
            assert.strictEqual(
                missingAfterResolve.missingDeletion[0].kind,
                'DECLARATION_DELETION'
            );
            assert.strictEqual(
                missingAfterResolve.missingDeletion[0].declarationId,
                LOAD_CUSTOMERS_METHOD_DECLARATION_ID
            );

            const scopeApproved = await approveLwcMergeSession(
                created.lwcMergeSessionId,
                {
                    ...authContext(),
                    expectedRevision: resolved.revision,
                    scopeApprovals: [
                        {
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: resolvedCss.relativePath
                        }
                    ]
                }
            );

            assert.strictEqual(
                scopeApproved.readiness.requirements.unresolvedFiles,
                0
            );
            assert.strictEqual(
                scopeApproved.readiness.requirements.missingScopeApprovals,
                0
            );
            assert.strictEqual(
                scopeApproved.readiness.requirements.missingDeletionApprovals,
                1
            );
            assert.strictEqual(
                scopeApproved.readiness.requirements.bundleRemovalReviews,
                0
            );
            assert.strictEqual(
                scopeApproved.readiness.requirements.structuralBlockers,
                0
            );
            assert.strictEqual(
                scopeApproved.readiness.requirements.orderingBlockers,
                0
            );
            assert.strictEqual(scopeApproved.readiness.readyToSeal, false);

            const missingAfterScope = listMissingApprovals(
                readSessionRaw(created.lwcMergeSessionId).bundles[0],
                readSessionRaw(created.lwcMergeSessionId).previewIdentity
            );

            assert.strictEqual(missingAfterScope.missingScope.length, 0);
            assert.strictEqual(missingAfterScope.missingDeletion.length, 1);
            assert.strictEqual(
                missingAfterScope.missingDeletion[0].declarationId,
                LOAD_CUSTOMERS_METHOD_DECLARATION_ID
            );

            const stateAfterScopeApproval = snapshotBundleState(
                readSessionRaw(created.lwcMergeSessionId)
            );

            let negativeSealError = null;

            await assert.rejects(
                async () => {
                    try {
                        await sealLwcMergeSession(created.lwcMergeSessionId, {
                            ...authContext(),
                            expectedRevision: scopeApproved.revision
                        });
                    } catch (error) {
                        negativeSealError = error;
                        throw error;
                    }
                },
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );

            assert.ok(
                String(negativeSealError?.message || '').length > 0,
                'seal rejection must remain a controlled unresolved readiness failure'
            );

            const rawAfterFailedSeal = readSessionRaw(created.lwcMergeSessionId);
            assert.deepStrictEqual(
                snapshotBundleState(rawAfterFailedSeal),
                stateAfterScopeApproval
            );
            assert.strictEqual(rawAfterFailedSeal.bundles[0].scopeApprovals.length, 1);

            const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: scopeApproved.revision,
                deletionApprovals: [declarationDeletionApproval]
            });

            assert.strictEqual(approved.bundles[0].scopeApprovals.length, 1);
            assert.strictEqual(approved.bundles[0].deletionApprovals.length, 1);

            const missingAfterAllApprovals = listMissingApprovals(
                readSessionRaw(created.lwcMergeSessionId).bundles[0],
                readSessionRaw(created.lwcMergeSessionId).previewIdentity
            );

            assert.strictEqual(missingAfterAllApprovals.missingScope.length, 0);
            assert.strictEqual(missingAfterAllApprovals.missingDeletion.length, 0);

            assertReadinessReadyToSeal(
                approved.readiness,
                JSON.stringify(approved.readiness.requirements, null, 2)
            );

            const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: approved.revision
            });

            assert.strictEqual(sealed.status, SESSION_STATUS.SEALED);

            const jsArtifact = sealed.manifest.bundles[0].files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.js'
            );

            assert.ok(jsArtifact?.artifactId);

            const artifact = await getLwcMergeArtifact(
                created.lwcMergeSessionId,
                jsArtifact.artifactId,
                authContext()
            );

            const jsText = Buffer.from(
                artifact.contentBase64,
                'base64'
            ).toString('utf8');

            assert.ok(!jsText.includes('loadCustomers()'));
            assert.ok(jsText.includes('calculateTotal()'));
            assert.strictEqual(artifact.sha256, jsArtifact.finalArtifactSha256);
            assert.strictEqual(
                artifact.byteLength,
                jsArtifact.finalArtifactByteLength
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('bundle removal approval required before seal', async () => {
        const repo = await seedBundleRemovalRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: []
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            assert.strictEqual(
                previewed.bundles[0].preview.summary.requiresBundleRemovalReview,
                true
            );

            await assert.rejects(
                () =>
                    sealLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );

            const fileDeletionApprovals = previewed.bundles[0].preview.files
                .filter((file) => file.requiresDeletionConfirmation)
                .map((file) => ({
                    bundleIdentity: repo.bundleIdentity,
                    relativePath: file.relativePath,
                    kind: 'FILE_DELETION'
                }));

            assert.ok(
                previewed.readiness.requirements.missingDeletionApprovals >= 1 ||
                    previewed.bundles[0].preview.summary.requiresBundleRemovalReview,
                'expected bundle removal approval still outstanding'
            );

            const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                deletionApprovals: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        kind: 'BUNDLE_REMOVAL'
                    },
                    ...fileDeletionApprovals
                ]
            });

            assertReadinessReadyToSeal(
                approved.readiness,
                JSON.stringify(approved.readiness.requirements, null, 2)
            );

            const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: approved.revision
            });

            assert.strictEqual(sealed.status, SESSION_STATUS.SEALED);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('delete versus modify retain destination does not require deletion approval', async () => {
        const repo = await seedDeletionOnlyRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [`${BUNDLE_ROOT}/legacy.js`]
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: legacy.relativePath,
                        strategy: 'ACCEPT_DESTINATION'
                    }
                ]
            });

            const retained = resolved.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            assert.strictEqual(retained.requiresDeletionConfirmation, false);
            assert.notStrictEqual(
                retained.resolutionStatus,
                RESOLUTION_STATUS.DELETION_PENDING
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('seal rejects stale destination git pin after branch movement', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [`${BUNDLE_ROOT}/customerDashboard.css`]
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const css = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );

            const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...authContext(),
                expectedRevision: previewed.revision,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: css.relativePath,
                        strategy: 'ACCEPT_DESTINATION'
                    }
                ]
            });

            await git(repo.repoPath, ['checkout', 'destination']);
            await fs.promises.writeFile(
                path.join(
                    repo.repoPath,
                    ...`${BUNDLE_ROOT}/customerDashboard.css`.split('/')
                ),
                'h1 { color: black; }\n',
                'utf8'
            );
            await git(repo.repoPath, ['add', '-A']);
            await git(repo.repoPath, ['commit', '-m', 'moved-destination']);

            await assert.rejects(
                () =>
                    sealLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: resolved.revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );

            const raw = readSessionRaw(created.lwcMergeSessionId);
            assert.notStrictEqual(raw.status, SESSION_STATUS.SEALED);
            assert.strictEqual(raw.manifest, null);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('manifest and artifact defensive copies resist client mutation', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: integrationSelectedFiles()
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const { sealed } = await driveCustomerDashboardToSealed(
                created.lwcMergeSessionId,
                repo,
                authContext(),
                previewed
            );

            const manifestResponse = await getLwcMergeManifest(
                created.lwcMergeSessionId,
                authContext()
            );

            const storedDigest = readSessionRaw(created.lwcMergeSessionId).manifest
                .integrityDigest;

            if (manifestResponse.manifest.bundles[0].files[0]) {
                manifestResponse.manifest.bundles[0].files[0].finalArtifactSha256 =
                    'deadbeef';
            }

            assert.strictEqual(
                readSessionRaw(created.lwcMergeSessionId).manifest.integrityDigest,
                storedDigest
            );

            const artifactEntry = sealed.manifest.bundles[0].files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            );

            const artifact = await getLwcMergeArtifact(
                created.lwcMergeSessionId,
                artifactEntry.artifactId,
                authContext()
            );

            const decoded = Buffer.from(artifact.contentBase64, 'base64');
            decoded[0] ^= 0xff;

            const raw = readSessionRaw(created.lwcMergeSessionId);
            const stored = raw.sealedArtifacts.get(artifactEntry.artifactId);
            assert.notStrictEqual(stored[0], decoded[0]);

            stored[0] ^= 0xff;

            await assert.rejects(
                () =>
                    getLwcMergeArtifact(
                        created.lwcMergeSessionId,
                        artifactEntry.artifactId,
                        authContext()
                    ),
                (error) => error.code === LWC_MERGE_ERROR.INVALID_MANIFEST
            );

            await assert.rejects(
                () =>
                    getLwcMergeArtifact(
                        created.lwcMergeSessionId,
                        'artifact_missing',
                        authContext()
                    ),
                (error) => error.code === LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND
            );

            const copyForDigest = { ...sealed.manifest };
            delete copyForDigest.sealedAt;
            delete copyForDigest.integrityDigest;
            assert.strictEqual(
                computeManifestDigest(copyForDigest),
                sealed.manifest.integrityDigest
            );

            const sealedAgain = await sealLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );
            assert.strictEqual(sealedAgain.idempotent, true);
            assert.strictEqual(
                sealedAgain.manifest.integrityDigest,
                sealed.manifest.integrityDigest
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('cross-session artifact access is rejected', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const sessionBody = {
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: integrationSelectedFiles()
                    }
                ]
            };

            const createdA = await createLwcMergeSession({
                ...sessionBody,
                comparisonId: 'cmp-a',
                deploymentPlanId: 'plan-a'
            });
            const createdB = await createLwcMergeSession({
                ...sessionBody,
                comparisonId: 'cmp-b',
                deploymentPlanId: 'plan-b'
            });

            const previewA = await previewLwcMergeSession(createdA.lwcMergeSessionId, {
                ...authContext(),
                comparisonId: 'cmp-a',
                deploymentPlanId: 'plan-a'
            });
            const previewB = await previewLwcMergeSession(createdB.lwcMergeSessionId, {
                ...authContext(),
                comparisonId: 'cmp-b',
                deploymentPlanId: 'plan-b'
            });

            const sealedA = (
                await driveCustomerDashboardToSealed(
                    createdA.lwcMergeSessionId,
                    repo,
                    {
                        ...authContext(),
                        comparisonId: 'cmp-a',
                        deploymentPlanId: 'plan-a'
                    },
                    previewA
                )
            ).sealed;

            await driveCustomerDashboardToSealed(
                createdB.lwcMergeSessionId,
                repo,
                {
                    ...authContext(),
                    comparisonId: 'cmp-b',
                    deploymentPlanId: 'plan-b'
                },
                previewB
            );

            const artifactId =
                sealedA.manifest.bundles[0].files[0].artifactId;

            await assert.rejects(
                () =>
                    getLwcMergeArtifact(
                        createdB.lwcMergeSessionId,
                        artifactId,
                        {
                            ...authContext(),
                            comparisonId: 'cmp-b',
                            deploymentPlanId: 'plan-b'
                        }
                    ),
                (error) => error.code === LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('parallel resolve attempts cannot both succeed', async () => {
        const repo = await seedDeletionOnlyRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: []
                    }
                ]
            });

            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            const choice = {
                ...authContext(),
                expectedRevision: previewed.revision,
                fileChoices: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        relativePath: legacy.relativePath,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            };

            const [first, second] = await Promise.allSettled([
                resolveLwcMergeSession(created.lwcMergeSessionId, choice),
                resolveLwcMergeSession(created.lwcMergeSessionId, choice)
            ]);

            const codes = [first, second].map((result) => {
                if (result.status === 'fulfilled') {
                    return 'ok';
                }

                return result.reason?.code || 'error';
            });

            assert.ok(codes.includes('ok'));
            assert.ok(
                codes.includes(LWC_MERGE_ERROR.MUTATION_IN_PROGRESS) ||
                    codes.includes(LWC_MERGE_ERROR.STALE_REVISION)
            );

            assert.strictEqual(
                readSessionRaw(created.lwcMergeSessionId).revision,
                previewed.revision + 1
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetMutationGuardsForTests();
        }
    });

    await runTest('unsealed session cannot fetch manifest or finalized artifacts', async () => {
        const repo = await seedPhase4Repo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [`${BUNDLE_ROOT}/customerDashboard.css`]
                    }
                ]
            });

            await previewLwcMergeSession(created.lwcMergeSessionId, authContext());

            await assert.rejects(
                () => getLwcMergeManifest(created.lwcMergeSessionId, authContext()),
                (error) => error.code === LWC_MERGE_ERROR.INVALID_REQUEST
            );

            await assert.rejects(
                () =>
                    getLwcMergeArtifact(
                        created.lwcMergeSessionId,
                        'artifact_x',
                        authContext()
                    ),
                (error) => error.code === LWC_MERGE_ERROR.INVALID_REQUEST
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('retained byte limit enforced on proposed stores', async () => {
        setSessionLimitsForTests({
            maxSessionRetainedBytes: 32,
            maxArtifactBytes: 1024
        });

        const bundles = [
            {
                proposedByteStore: new Map([['a', Buffer.alloc(20)]]),
                sealedArtifacts: new Map()
            }
        ];

        assert.strictEqual(measureBundlesRetainedBytes(bundles), 20);

        bundles[0].proposedByteStore.set('b', Buffer.alloc(20));

        const { assertSessionRetainedWithinLimit } = require('./lwcMergeSessionLimits.util');

        assert.throws(
            () => assertSessionRetainedWithinLimit(bundles),
            (error) => error.code === LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED
        );

        resetSessionLimitsForTests();
    });

    await runTest('expired session is purged and cannot be read', async () => {
        setLimitsForTests({ maxAgeMs: 5 });

        const repo = await seedDeletionOnlyRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authContext(),
                repoUrl: 'direct-local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: []
                    }
                ]
            });

            await new Promise((resolve) => setTimeout(resolve, 10));
            purgeExpiredSessions();

            await assert.rejects(
                () => getLwcMergeSession(created.lwcMergeSessionId, authContext()),
                (error) => error.code === LWC_MERGE_ERROR.SESSION_NOT_FOUND
            );
        } finally {
            resetLimitsForTests();
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    console.log(
        `\nLWC session phase 4.2 tests: ${passCount} passed, ${failCount} failed`
    );
}

main();