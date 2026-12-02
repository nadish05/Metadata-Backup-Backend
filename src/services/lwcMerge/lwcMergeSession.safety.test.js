'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);
const rm = util.promisify(require('fs').rm);

const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    readSessionRaw,
    resetLimitsForTests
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
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');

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

const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';
const COMPONENT = 'customerDashboard';

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00D000000000MOCK',
        comparisonId: 'cmp-safety',
        deploymentPlanId: 'plan-safety',
        ...overrides
    };
}

async function seedDeletionOnlyRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-del-safety-')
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
    await write(
        'customerDashboard.js',
        "export default class CustomerDashboard {}\n"
    );

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = (await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.unlink(path.join(repoPath, ...`${BUNDLE_ROOT}/legacy.js`.split('/')));
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = (await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();

    await git(repoPath, ['reset', '--hard', baseSha]);
    await write('legacy.js', 'export const legacy = "destination";\n');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = (await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();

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

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest('rejects client-supplied gitPins at create', async () => {
        setLwcMergeRepositoryAccessForTests({
            mode: 'direct',
            repoPath: os.tmpdir()
        });

        await assert.rejects(
            () =>
                createLwcMergeSession({
                    ...authContext(),
                    repoUrl: 'direct-local',
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    gitPins: { sourceHeadSha: 'a'.repeat(40) },
                    bundles: [
                        {
                            metadataName: COMPONENT,
                            bundleDirectory: BUNDLE_ROOT,
                            selectedFilePaths: []
                        }
                    ]
                }),
            (error) => error.code === LWC_MERGE_ERROR.INVALID_REQUEST
        );
        resetLwcMergeRepositoryAccessForTests();
    });

    await runTest('seal fails when file deletion approval is missing', async () => {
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
                        selectedFilePaths: [`${BUNDLE_ROOT}/customerDashboard.js`]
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

            assert.ok(legacy);
            assert.ok(
                legacy.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
                    legacy.conflict?.kind === 'DELETE_VS_MODIFY'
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

            const pending = resolved.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            assert.strictEqual(pending.requiresDeletionConfirmation, true);

            await assert.rejects(
                () =>
                    sealLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: resolved.revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('destination branch movement after create rejects preview', async () => {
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

            await git(repo.repoPath, ['checkout', 'destination']);
            const jsPath = path.join(
                repo.repoPath,
                ...`${BUNDLE_ROOT}/customerDashboard.js`.split('/')
            );
            await fs.promises.writeFile(
                jsPath,
                'export default class CustomerDashboard { moved() {} }\n',
                'utf8'
            );
            await git(repo.repoPath, ['add', '-A']);
            await git(repo.repoPath, ['commit', '-m', 'destination-moved']);

            await assert.rejects(
                () =>
                    previewLwcMergeSession(
                        created.lwcMergeSessionId,
                        authContext()
                    ),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('stale git pins reject preview', async () => {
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

            const metaPath = path.join(
                repo.repoPath,
                ...`${BUNDLE_ROOT}/customerDashboard.js-meta.xml`.split('/')
            );
            await fs.promises.writeFile(
                metaPath,
                '<LightningComponentBundle Version="2"/>',
                'utf8'
            );
            await git(repo.repoPath, ['checkout', 'source']);
            await git(repo.repoPath, ['add', '-A']);
            await git(repo.repoPath, ['commit', '-m', 'moved-source']);

            await assert.rejects(
                () =>
                    previewLwcMergeSession(
                        created.lwcMergeSessionId,
                        authContext()
                    ),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('resolve invalid batch does not commit session revision', async () => {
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
            const before = readSessionRaw(created.lwcMergeSessionId).revision;

            await assert.rejects(
                () =>
                    resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision,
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

            const after = readSessionRaw(created.lwcMergeSessionId).revision;
            assert.strictEqual(after, before);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    await runTest('re-preview clears stale scope approvals', async () => {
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

            const approved = await approveLwcMergeSession(
                created.lwcMergeSessionId,
                {
                    ...authContext(),
                    expectedRevision: resolved.revision,
                    deletionApprovals: [
                        {
                            bundleIdentity: repo.bundleIdentity,
                            relativePath: legacy.relativePath,
                            kind: 'FILE_DELETION'
                        }
                    ]
                }
            );

            assert.ok(approved.bundles[0].deletionApprovals.length >= 1);

            const repreviewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            assert.strictEqual(
                repreviewed.bundles[0].deletionApprovals.length,
                0
            );
            assert.strictEqual(repreviewed.bundles[0].scopeApprovals.length, 0);
        } finally {
            await repo.cleanup();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
        }
    });

    console.log(
        `\nLWC session safety tests: ${passCount} passed, ${failCount} failed`
    );
}

main();