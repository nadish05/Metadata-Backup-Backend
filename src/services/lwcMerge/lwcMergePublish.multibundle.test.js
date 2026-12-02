'use strict';

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const writeFile = util.promisify(require('fs').writeFile);
const readFile = util.promisify(require('fs').readFile);

const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    publishLwcMergeSession,
    revertLwcMergePublication
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    resetLimitsForTests,
    getSession,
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
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { CHANGE_CLASSIFICATION } = require('./lwcMergeInventory.service');
const { LWC_PUBLISH_STATE } = require('./lwcMergePublish.state');
const { publishLwcMergeInRepo } = require('./lwcMergePublish.service');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const { validatePublicationPlan } = require('./lwcMergePublishIntegrity.service');
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { resetDisposableRepositoryWriteAuthorization } = require('./lwcMergePublishAuth.util');
const {
    git,
    revParse,
    branchCommitCount,
    commitAll,
    seedMultiBundlePublishRepo,
    seedDualUnchangedBundlesRepo,
    UNRELATED_CLS_PATH,
    FIXTURE_BIN_SOURCE_BYTES,
    DELETABLE_SOURCE
} = require('./lwcMergePublish.integrationFixture');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 10;

const MOCK_ORG_ID = '00D000000000MBND';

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

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: MOCK_ORG_ID,
        comparisonId: 'cmp-multibundle-1',
        deploymentPlanId: 'plan-multibundle-1',
        ...overrides
    };
}

function publishMutationBody(sessionId) {
    return {
        ...authContext(),
        expectedRevision: getSession(sessionId).revision
    };
}

function recomputeSealedManifestDigest(manifest) {
    const body = { ...manifest };

    delete body.sealedAt;
    delete body.integrityDigest;
    manifest.integrityDigest = computeManifestDigest(body);
}

function orderPathsExcludingHelper(repo) {
    return [
        repo.orderFile('orderManager.html'),
        repo.orderFile('fixture.bin'),
        repo.orderFile('nested/new.txt'),
        repo.orderFile('modeExec.js')
    ];
}

function accountSummarySelectedPaths(repo) {
    return [
        repo.accountFile('accountSummary.js'),
        repo.accountFile('accountSummary.html'),
        repo.accountFile('accountSummary.css'),
        repo.accountFile('bytes-empty.txt'),
        repo.accountFile('legacy.js')
    ];
}

function multiBundleSessionBody(repo, overrides = {}) {
    const dashPaths = [
        repo.dashFile('customerDashboard.js'),
        repo.dashFile('customerDashboard.html'),
        repo.dashFile('customerDashboard.css'),
        repo.dashFile('helper.js'),
        repo.dashFile('deletable.js'),
        repo.dashFile('legacy.js'),
        repo.dashFile('modeTarget.js'),
        repo.dashFile('fixture.bin'),
        repo.dashFile('unaffected-sibling.js')
    ];
    const orderPaths = [
        repo.orderFile('orderManager.html'),
        repo.orderFile('helper.js'),
        repo.orderFile('fixture.bin'),
        repo.orderFile('nested/new.txt'),
        repo.orderFile('modeExec.js')
    ];
    const accountPaths = [
        repo.accountFile('accountSummary.js'),
        repo.accountFile('accountSummary.html'),
        repo.accountFile('accountSummary.css'),
        repo.accountFile('bytes-empty.txt'),
        repo.accountFile('legacy.js')
    ];

    return {
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: repo.dashComponent,
                bundleDirectory: repo.dashRoot,
                selectedFilePaths: dashPaths
            },
            {
                metadataName: repo.orderComponent,
                bundleDirectory: repo.orderRoot,
                selectedFilePaths: orderPaths
            },
            {
                metadataName: repo.accountComponent,
                bundleDirectory: repo.accountRoot,
                selectedFilePaths: accountPaths
            }
        ],
        ...overrides
    };
}

async function gitShowBytes(repoPath, ref, filePath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'show', `${ref}:${filePath}`],
        { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
    );

    return Buffer.from(stdout);
}

async function listCommitChangedPaths(repoPath, commitSha) {
    const { stdout } = await execFileAsync(
        'git',
        [
            '-C',
            repoPath,
            'diff-tree',
            '--no-commit-id',
            '--name-only',
            '-r',
            commitSha
        ],
        { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
    );

    return String(stdout || '')
        .trim()
        .split('\n')
        .map((entry) => entry.replace(/\\/g, '/'))
        .filter(Boolean);
}

function findBundle(previewed, component) {
    return previewed.bundles.find((bundle) => bundle.metadataName === component);
}

function assertReadiness(readiness, expectedRequirements, expectedReadyToSeal) {
    assert.ok(readiness, 'readiness must be present on the public session response');
    assert.ok(readiness.requirements, 'readiness.requirements must be present');

    for (const [key, value] of Object.entries(expectedRequirements)) {
        assert.strictEqual(
            readiness.requirements[key],
            value,
            `readiness.requirements.${key}`
        );
    }

    assert.strictEqual(readiness.readyToSeal, expectedReadyToSeal);
}

function dualUnchangedAccountPaths(repo) {
    return [
        repo.accountFile('accountSummary.js'),
        repo.accountFile('accountSummary.html'),
        repo.accountFile('accountSummary.css'),
        repo.accountFile('bytes-empty.txt'),
        repo.accountFile('legacy.js')
    ];
}

function dualUnchangedReportPaths(repo) {
    return [
        repo.reportFile('reportSummary.js'),
        repo.reportFile('reportSummary.html'),
        repo.reportFile('reportSummary.css'),
        repo.reportFile('bytes-empty.txt'),
        repo.reportFile('legacy.js')
    ];
}

function collectDeletionApprovalsForBundles(bundles) {
    const approvals = [];

    for (const bundle of bundles) {
        for (const file of bundle.preview.files || []) {
            if (file.requiresDeletionConfirmation) {
                approvals.push({
                    bundleIdentity: bundle.bundleIdentity,
                    relativePath: file.relativePath,
                    kind: 'FILE_DELETION'
                });
            }

            for (const entry of file.methodMergePreview?.declarations || []) {
                if (entry.status === 'DELETION_PENDING') {
                    approvals.push({
                        bundleIdentity: bundle.bundleIdentity,
                        relativePath: file.relativePath,
                        declarationId: entry.declarationId,
                        kind: 'DECLARATION_DELETION'
                    });
                }
            }
        }
    }

    return approvals;
}

async function sealMultiBundleSession(repo, options = {}) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const created = await createLwcMergeSession(
        multiBundleSessionBody(repo, options.sessionBody)
    );
    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const dashBundle = findBundle(previewed, repo.dashComponent);
    const orderBundle = findBundle(previewed, repo.orderComponent);
    const accountBundle = findBundle(previewed, repo.accountComponent);

    assert.ok(dashBundle);
    assert.ok(orderBundle);
    assert.ok(accountBundle);

    const mainJs = dashBundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.js'
    );
    const declarationChoices = (mainJs.methodMergePreview?.declarations || [])
        .filter((entry) => ['CONFLICT', 'DELETION_PENDING'].includes(entry.status))
        .map((entry) => ({
            bundleIdentity: repo.dashIdentity,
            relativePath: mainJs.relativePath,
            declarationId: entry.declarationId,
            strategy: entry.declarationId.includes('calculateTotal')
                ? 'ACCEPT_SOURCE'
                : entry.destText != null
                ? 'ACCEPT_DESTINATION'
                : 'ACCEPT_SOURCE'
        }));

    const fileChoices = [
        {
            bundleIdentity: repo.dashIdentity,
            relativePath: dashBundle.preview.files.find(
                (file) => file.bundleRelativePath === 'customerDashboard.css'
            ).relativePath,
            strategy: 'ACCEPT_DESTINATION'
        },
        {
            bundleIdentity: repo.dashIdentity,
            relativePath: dashBundle.preview.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            ).relativePath,
            strategy: 'ACCEPT_DESTINATION'
        },
        {
            bundleIdentity: repo.dashIdentity,
            relativePath: dashBundle.preview.files.find(
                (file) => file.bundleRelativePath === 'fixture.bin'
            ).relativePath,
            strategy: 'ACCEPT_DESTINATION'
        }
    ];

    for (const bundle of [dashBundle, orderBundle, accountBundle]) {
        const legacy = bundle.preview.files.find(
            (file) => file.bundleRelativePath === 'legacy.js'
        );

        if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
            fileChoices.push({
                bundleIdentity: bundle.bundleIdentity,
                relativePath: legacy.relativePath,
                strategy: 'ACCEPT_SOURCE'
            });
        }

        const deletable = bundle.preview.files.find(
            (file) => file.bundleRelativePath === 'deletable.js'
        );

        if (deletable?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
            fileChoices.push({
                bundleIdentity: bundle.bundleIdentity,
                relativePath: deletable.relativePath,
                strategy: 'ACCEPT_DESTINATION'
            });
        }
    }

    const orderHtml = orderBundle.preview.files.find(
        (file) => file.bundleRelativePath === 'orderManager.html'
    );
    const orderHelper = orderBundle.preview.files.find(
        (file) => file.bundleRelativePath === 'helper.js'
    );
    const orderBin = orderBundle.preview.files.find(
        (file) => file.bundleRelativePath === 'fixture.bin'
    );

    assert.strictEqual(orderHelper.conflict?.kind, 'TEXT_CONFLICT');
    assert.strictEqual(
        orderHelper.changeClassification,
        CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
    );

    if (options.skipOrderHtmlResolution !== true) {
        fileChoices.push(
            {
                bundleIdentity: repo.orderIdentity,
                relativePath: orderHtml.relativePath,
                strategy: 'ACCEPT_SOURCE'
            },
            {
                bundleIdentity: repo.orderIdentity,
                relativePath: orderHelper.relativePath,
                strategy: 'ACCEPT_SOURCE'
            },
            {
                bundleIdentity: repo.orderIdentity,
                relativePath: orderBin.relativePath,
                strategy: 'ACCEPT_SOURCE'
            }
        );
    }

    const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: previewed.revision,
        declarationChoices,
        fileChoices
    });

    if (options.stopBeforeApprove) {
        return {
            sessionId: created.lwcMergeSessionId,
            previewed,
            resolved,
            session: getSession(created.lwcMergeSessionId)
        };
    }

    const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: resolved.revision,
        scopeApprovals: options.skipScopeApprovals
            ? []
            : resolved.bundles.flatMap((bundle) =>
                  bundle.preview.files
                      .filter((file) => file.requiresScopeApproval)
                      .map((file) => ({
                          bundleIdentity: bundle.bundleIdentity,
                          relativePath: file.relativePath
                      }))
              ),
        deletionApprovals: options.skipDeletionApprovals
            ? []
            : collectDeletionApprovalsForBundles(resolved.bundles)
    });

    if (options.assertReady !== false) {
        assert.strictEqual(approved.readiness?.readyToSeal, true);
    }

    const sealed = options.stopBeforeSeal
        ? null
        : await sealLwcMergeSession(created.lwcMergeSessionId, {
              ...authContext(),
              expectedRevision: approved.revision
          });

    return {
        sessionId: created.lwcMergeSessionId,
        previewed,
        resolved,
        approved,
        sealed,
        session: getSession(created.lwcMergeSessionId)
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    clearDisposablePublishFixture();
    resetDisposableRepositoryWriteAuthorization();
    resetLwcMergeRepositoryAccessForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest(
        'M01 M02 M13 M14 single commit multi-bundle publish with unchanged bundle C',
        async () => {
            const repo = await seedMultiBundlePublishRepo();

            try {
                const sourceBefore = await revParse(repo.clonePath, 'origin/source');
                const destBefore = await revParse(repo.clonePath, 'origin/destination');
                const sourceCountBefore = await branchCommitCount(
                    repo.barePath,
                    'refs/heads/source'
                );
                const pushBefore = await repo.pushRecorder.readAttemptCount();

                const { sessionId, session, approved } = await sealMultiBundleSession(repo);

                const bundleIdentities = new Set(
                    session.manifest.bundles.map((entry) => entry.bundleIdentity)
                );
                assert.deepStrictEqual(
                    [...bundleIdentities].sort(),
                    [repo.accountIdentity, repo.dashIdentity, repo.orderIdentity].sort()
                );

                const manifestPaths = new Set(
                    session.manifest.bundles.flatMap((bundle) =>
                        bundle.files.map((file) => file.relativePath)
                    )
                );
                const previewPaths = new Set(
                    approved.bundles.flatMap((bundle) =>
                        bundle.preview.files.map((file) => file.relativePath)
                    )
                );

                for (const relativePath of previewPaths) {
                    assert.ok(
                        manifestPaths.has(relativePath),
                        `manifest missing preview path ${relativePath}`
                    );
                }

                assert.ok(
                    !manifestPaths.has(repo.widgetFile('unrelatedWidget.js')),
                    'unselected widget must not appear in manifest'
                );

                const published = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    published.publication.publishState,
                    LWC_PUBLISH_STATE.PUBLISHED
                );
                assert.strictEqual(
                    published.publication.prePublishSourceHeadSha,
                    repo.sourceSha
                );
                assert.ok(published.publication.changedPaths.length > 0);
                assert.ok(
                    !published.publication.changedPaths.some((entry) =>
                        entry.startsWith(repo.accountRoot + '/')
                    ),
                    'bundle C must not produce changed paths'
                );

                const remoteAfter = await revParse(repo.clonePath, 'origin/source');
                assert.notStrictEqual(remoteAfter, sourceBefore);
                assert.strictEqual(
                    await revParse(repo.clonePath, 'origin/destination'),
                    destBefore
                );
                assert.strictEqual(
                    await branchCommitCount(repo.barePath, 'refs/heads/source'),
                    sourceCountBefore + 1
                );
                assert.strictEqual(
                    await repo.pushRecorder.readAttemptCount(),
                    pushBefore + 1
                );

                const changedOnCommit = await listCommitChangedPaths(
                    repo.clonePath,
                    published.publication.publishedCommitSha
                );
                const expectedSubset = new Set(published.publication.changedPaths);

                for (const relativePath of changedOnCommit) {
                    assert.ok(
                        expectedSubset.has(relativePath),
                        `unexpected path in publication commit ${relativePath}`
                    );
                }

                const widgetBefore = await gitShowBytes(
                    repo.clonePath,
                    sourceBefore,
                    repo.widgetFile('unrelatedWidget.js')
                );
                const widgetAfter = await gitShowBytes(
                    repo.clonePath,
                    'origin/source',
                    repo.widgetFile('unrelatedWidget.js')
                );

                assert.deepStrictEqual(widgetBefore, widgetAfter);

                const repeat = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(repeat.idempotent, true);
                assert.strictEqual(
                    await revParse(repo.clonePath, 'origin/source'),
                    remoteAfter
                );
                assert.strictEqual(
                    await branchCommitCount(repo.barePath, 'refs/heads/source'),
                    sourceCountBefore + 1
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'M03 multiple selected unchanged bundles produce NO_CHANGES',
        async () => {
            const repo = await seedDualUnchangedBundlesRepo();

            try {
                bindDisposablePublishFixture(repo.fixtureRoot);
                setLwcMergeRepositoryAccessForTests({
                    mode: 'direct',
                    repoPath: repo.clonePath
                });

                const sourceBefore = await revParse(repo.clonePath, 'origin/source');
                const destBefore = await revParse(repo.clonePath, 'origin/destination');
                const sourceCountBefore = await branchCommitCount(
                    repo.barePath,
                    'refs/heads/source'
                );
                const pushBefore = await repo.pushRecorder.readAttemptCount();

                const created = await createLwcMergeSession({
                    ...authContext(),
                    repoUrl: 'file://local-publish-repo',
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    bundles: [
                        {
                            metadataName: repo.accountComponent,
                            bundleDirectory: repo.accountRoot,
                            selectedFilePaths: dualUnchangedAccountPaths(repo)
                        },
                        {
                            metadataName: repo.reportComponent,
                            bundleDirectory: repo.reportRoot,
                            selectedFilePaths: dualUnchangedReportPaths(repo)
                        }
                    ]
                });

                const previewed = await previewLwcMergeSession(
                    created.lwcMergeSessionId,
                    authContext()
                );

                assert.strictEqual(previewed.bundles.length, 2);

                const fileChoices = [];

                for (const bundle of previewed.bundles) {
                    const legacy = bundle.preview.files.find(
                        (file) => file.bundleRelativePath === 'legacy.js'
                    );

                    if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
                        fileChoices.push({
                            bundleIdentity: bundle.bundleIdentity,
                            relativePath: legacy.relativePath,
                            strategy: 'ACCEPT_SOURCE'
                        });
                    }
                }

                let approveRevision = previewed.revision;
                let bundlesAfterPreview = previewed.bundles;

                if (fileChoices.length) {
                    const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: previewed.revision,
                        declarationChoices: [],
                        fileChoices
                    });

                    approveRevision = resolved.revision;
                    bundlesAfterPreview = resolved.bundles;
                }

                const deletionApprovals =
                    collectDeletionApprovalsForBundles(bundlesAfterPreview);

                const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
                    ...authContext(),
                    expectedRevision: approveRevision,
                    scopeApprovals: [],
                    deletionApprovals
                });

                assertReadiness(
                    approved.readiness,
                    {
                        unresolvedFiles: 0,
                        missingScopeApprovals: 0,
                        missingDeletionApprovals: 0,
                        bundleRemovalReviews: 0,
                        structuralBlockers: 0,
                        orderingBlockers: 0
                    },
                    true
                );

                await sealLwcMergeSession(created.lwcMergeSessionId, {
                    ...authContext(),
                    expectedRevision: approved.revision
                });

                const session = getSession(created.lwcMergeSessionId);

                assert.deepStrictEqual(
                    new Set(session.manifest.bundles.map((bundle) => bundle.bundleIdentity)),
                    new Set([repo.accountIdentity, repo.reportIdentity])
                );

                const authoritativeBundles = approved.bundles;

                for (const bundle of session.manifest.bundles) {
                    const previewBundle = authoritativeBundles.find(
                        (entry) => entry.bundleIdentity === bundle.bundleIdentity
                    );
                    const previewPaths = new Set(
                        previewBundle.preview.files.map((file) => file.relativePath)
                    );
                    const manifestPaths = new Set(
                        bundle.files.map((file) => file.relativePath)
                    );

                    assert.strictEqual(manifestPaths.size, previewPaths.size);

                    for (const relativePath of previewPaths) {
                        assert.ok(
                            manifestPaths.has(relativePath),
                            `manifest missing preview path ${relativePath}`
                        );
                    }
                }

                const published = await publishLwcMergeSession(
                    created.lwcMergeSessionId,
                    publishMutationBody(created.lwcMergeSessionId)
                );

                assert.strictEqual(
                    published.publication.publishState,
                    LWC_PUBLISH_STATE.NO_CHANGES
                );
                assert.strictEqual(published.publication.publishedCommitSha, repo.sourceSha);
                assert.deepStrictEqual(published.publication.changedPaths, []);
                assert.strictEqual(session.manifest.bundles.length, 2);

                const repeat = await publishLwcMergeSession(
                    created.lwcMergeSessionId,
                    publishMutationBody(created.lwcMergeSessionId)
                );
                assert.strictEqual(repeat.idempotent, true);

                assert.strictEqual(await revParse(repo.clonePath, 'origin/source'), sourceBefore);
                assert.strictEqual(
                    await revParse(repo.clonePath, 'origin/destination'),
                    destBefore
                );
                assert.strictEqual(
                    await branchCommitCount(repo.barePath, 'refs/heads/source'),
                    sourceCountBefore
                );
                assert.strictEqual(
                    await repo.pushRecorder.readAttemptCount(),
                    pushBefore
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'M02 changed and unchanged selected bundles coexist in one manifest',
        async () => {
            const repo = await seedMultiBundlePublishRepo();

            try {
                const { session } = await sealMultiBundleSession(repo);

                const dashManifest = session.manifest.bundles.find(
                    (entry) => entry.bundleIdentity === repo.dashIdentity
                );
                const accountManifest = session.manifest.bundles.find(
                    (entry) => entry.bundleIdentity === repo.accountIdentity
                );

                assert.ok(dashManifest.files.some((file) => !file.deleted));
                assert.ok(
                    dashManifest.files.some(
                        (file) => file.proposedAction !== PROPOSED_ACTION.NO_CHANGE
                    )
                );
                assert.ok(
                    accountManifest.files.every(
                        (file) =>
                            file.proposedAction === PROPOSED_ACTION.NO_CHANGE ||
                            (file.deleted && file.proposedAction === PROPOSED_ACTION.NO_CHANGE)
                    )
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest('M04 unresolved conflict in bundle B blocks entire session sealing', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const { approved } = await sealMultiBundleSession(repo, {
                skipOrderHtmlResolution: true,
                stopBeforeSeal: true,
                assertReady: false
            });

            assert.strictEqual(approved.readiness?.readyToSeal, false);
            assert.ok((approved.readiness?.requirements?.unresolvedFiles || 0) >= 1);
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('M05 missing scope approval in one bundle blocks sealing', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const partial = await sealMultiBundleSession(repo, {
                stopBeforeApprove: true,
                sessionBody: {
                    bundles: [
                        {
                            metadataName: repo.dashComponent,
                            bundleDirectory: repo.dashRoot,
                            selectedFilePaths: multiBundleSessionBody(repo).bundles[0]
                                .selectedFilePaths
                        },
                        {
                            metadataName: repo.orderComponent,
                            bundleDirectory: repo.orderRoot,
                            selectedFilePaths: orderPathsExcludingHelper(repo)
                        },
                        {
                            metadataName: repo.accountComponent,
                            bundleDirectory: repo.accountRoot,
                            selectedFilePaths: accountSummarySelectedPaths(repo)
                        }
                    ]
                }
            });

            const session = getSession(partial.sessionId);
            const orderBundleState = session.bundles.find(
                (bundle) => bundle.bundleIdentity === repo.orderIdentity
            );
            const orderHelper = orderBundleState.preview.files.find(
                (file) => file.bundleRelativePath === 'helper.js'
            );

            assert.ok(orderHelper);
            assert.strictEqual(orderHelper.selectedForDeployment, false);
            assert.strictEqual(orderHelper.requiresScopeApproval, true);
            assert.notStrictEqual(
                orderHelper.resolutionStatus,
                RESOLUTION_STATUS.UNRESOLVED_CONFLICT
            );

            const deletionApprovals = collectDeletionApprovalsForBundles(
                partial.resolved.bundles
            );

            assert.strictEqual(deletionApprovals.length, 3);

            assertReadiness(
                partial.resolved.readiness,
                {
                    unresolvedFiles: 0,
                    missingScopeApprovals: 1,
                    missingDeletionApprovals: 3,
                    bundleRemovalReviews: 0,
                    structuralBlockers: 0,
                    orderingBlockers: 0
                },
                false
            );

            const afterDeletionOnly = await approveLwcMergeSession(partial.sessionId, {
                ...authContext(),
                expectedRevision: partial.resolved.revision,
                scopeApprovals: [],
                deletionApprovals
            });

            assertReadiness(
                afterDeletionOnly.readiness,
                {
                    unresolvedFiles: 0,
                    missingScopeApprovals: 1,
                    missingDeletionApprovals: 0,
                    bundleRemovalReviews: 0,
                    structuralBlockers: 0,
                    orderingBlockers: 0
                },
                false
            );

            await assert.rejects(
                () =>
                    sealLwcMergeSession(partial.sessionId, {
                        ...authContext(),
                        expectedRevision: afterDeletionOnly.revision
                    }),
                (error) => {
                    if (error.code !== LWC_MERGE_ERROR.UNRESOLVED_CONFLICT) {
                        return false;
                    }

                    return error.details?.requirements?.missingScopeApprovals === 1;
                }
            );

            assert.notStrictEqual(
                getSession(partial.sessionId).status,
                SESSION_STATUS.SEALED
            );

            const afterScope = await approveLwcMergeSession(partial.sessionId, {
                ...authContext(),
                expectedRevision: afterDeletionOnly.revision,
                scopeApprovals: [
                    {
                        bundleIdentity: repo.orderIdentity,
                        relativePath: orderHelper.relativePath
                    }
                ],
                deletionApprovals: []
            });

            assertReadiness(
                afterScope.readiness,
                {
                    unresolvedFiles: 0,
                    missingScopeApprovals: 0,
                    missingDeletionApprovals: 0,
                    bundleRemovalReviews: 0,
                    structuralBlockers: 0,
                    orderingBlockers: 0
                },
                true
            );

            await sealLwcMergeSession(partial.sessionId, {
                ...authContext(),
                expectedRevision: afterScope.revision
            });

            const sealed = getSession(partial.sessionId);
            const helperManifest = sealed.manifest.bundles
                .find((bundle) => bundle.bundleIdentity === repo.orderIdentity)
                .files.find((file) => file.bundleRelativePath === 'helper.js');

            assert.ok(helperManifest);
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('M07 duplicate manifest paths rejected by publication validation', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const { session } = await sealMultiBundleSession(repo);
            const duplicatePath = session.manifest.bundles[0].files[0].relativePath;
            const plan = session.manifest.bundles.flatMap((bundle) =>
                (bundle.files || []).map((file) => ({
                    relativePath: file.relativePath,
                    bundleDirectory: bundle.bundleDirectory,
                    deleted: file.deleted,
                    artifactId: file.artifactId
                }))
            );

            plan.push({
                relativePath: duplicatePath,
                bundleDirectory: session.manifest.bundles[1].bundleDirectory,
                deleted: false,
                artifactId: 'duplicate-artifact'
            });
            session.sealedArtifacts.set('duplicate-artifact', Buffer.from('dup'));

            assert.throws(
                () => validatePublicationPlan(session, plan),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('M06 missing deletion approval in one bundle blocks sealing', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const partial = await sealMultiBundleSession(repo, {
                stopBeforeApprove: true
            });

            const deletionBlockers =
                partial.session.readiness?.requirements?.missingDeletionApprovals ??
                partial.resolved.readiness?.requirements?.missingDeletionApprovals ??
                0;

            assert.ok(deletionBlockers >= 1, 'expected missing deletion approvals after resolve');

            await assert.rejects(
                () =>
                    sealLwcMergeSession(partial.sessionId, {
                        ...authContext(),
                        expectedRevision: partial.resolved.revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest(
        'M08 M09 M10 M14 multi-bundle compensating revert preserves later changes',
        async () => {
            const repo = await seedMultiBundlePublishRepo();
            const siblingPath = repo.dashFile('unaffected-sibling.js');

            try {
                const { sessionId } = await sealMultiBundleSession(repo);

                const published = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                await git(repo.clonePath, ['fetch', 'origin']);
                await git(repo.clonePath, ['checkout', 'source']);
                await git(repo.clonePath, ['reset', '--hard', 'origin/source']);

                const siblingAbs = path.join(repo.clonePath, ...siblingPath.split('/'));
                await writeFile(siblingAbs, 'export const sibling = 99;\n', 'utf8');

                const unrelatedAbs = path.join(repo.clonePath, ...UNRELATED_CLS_PATH.split('/'));
                await writeFile(
                    unrelatedAbs,
                    'public class Unrelated { Integer later = 3; }',
                    'utf8'
                );

                await git(repo.clonePath, ['add', siblingPath, UNRELATED_CLS_PATH]);
                await git(repo.clonePath, ['commit', '-m', 'later-local']);
                await git(repo.clonePath, ['push', 'origin', 'source']);

                const revert = await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.ok(revert.publication.revertCommitSha);

                assert.deepStrictEqual(
                    await gitShowBytes(repo.clonePath, 'origin/source', siblingPath),
                    Buffer.from('export const sibling = 99;\n', 'utf8')
                );
                assert.deepStrictEqual(
                    await readFile(unrelatedAbs, 'utf8'),
                    'public class Unrelated { Integer later = 3; }'
                );
                assert.deepStrictEqual(
                    await gitShowBytes(
                        repo.clonePath,
                        'origin/source',
                        repo.dashFile('customerDashboard.css')
                    ),
                    Buffer.from('h1 { color: red; }\n', 'utf8')
                );

                const repeatRevert = await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(repeatRevert.idempotent, true);
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest('M11 affected-path drift in one bundle blocks entire revert', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const { sessionId } = await sealMultiBundleSession(repo);

            await publishLwcMergeSession(sessionId, publishMutationBody(sessionId));

            const cssPath = path.join(
                repo.clonePath,
                ...repo.dashFile('customerDashboard.css').split('/')
            );
            await writeFile(cssPath, 'h1 { color: purple; }\n', 'utf8');
            await commitAll(repo.clonePath, 'drift-css');
            await git(repo.clonePath, ['push', 'origin', 'source']);

            const remoteBeforeFail = await revParse(repo.clonePath, 'origin/source');

            await assert.rejects(
                () =>
                    revertLwcMergePublication(
                        sessionId,
                        publishMutationBody(sessionId)
                    ),
                (error) => error.code === LWC_MERGE_ERROR.REVERT_DRIFT_DETECTED
            );

            assert.strictEqual(
                await revParse(repo.clonePath, 'origin/source'),
                remoteBeforeFail
            );
            assert.deepStrictEqual(
                await gitShowBytes(
                    repo.clonePath,
                    'origin/source',
                    repo.orderFile('orderManager.html')
                ),
                Buffer.from(
                    '<template><h1>Orders</h1><button>Save</button></template>',
                    'utf8'
                )
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('M12 pre-push validation failure leaves remote refs unchanged', async () => {
        const repo = await seedMultiBundlePublishRepo();

        try {
            const { sessionId } = await sealMultiBundleSession(repo);
            const sourceBefore = await revParse(repo.clonePath, 'origin/source');
            const destBefore = await revParse(repo.clonePath, 'origin/destination');
            const sourceCountBefore = await branchCommitCount(
                repo.barePath,
                'refs/heads/source'
            );
            const pushAttemptsBefore = await repo.pushRecorder.readAttemptCount();

            const broken = getSession(sessionId);
            const evilPath = 'force-app/main/default/classes/Evil.cls';
            const evilBytes = Buffer.from('x', 'utf8');
            const evilSha = crypto.createHash('sha256').update(evilBytes).digest('hex');

            broken.manifest.bundles[0].files.push({
                bundleRelativePath: 'Evil.cls',
                relativePath: evilPath,
                proposedAction: 'MODIFY',
                deleted: false,
                finalGitMode: '100644',
                finalArtifactSha256: evilSha,
                finalArtifactByteLength: evilBytes.length,
                artifactId: 'evil-artifact'
            });
            broken.sealedArtifacts.set('evil-artifact', evilBytes);
            recomputeSealedManifestDigest(broken.manifest);

            bindDisposablePublishFixture(repo.fixtureRoot);

            const publishOperationId = require('./lwcMergePublishEvidence.util').generateOperationId(
                'lwc_pub_op'
            );

            broken.publication = {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishInProgress: true,
                publishOperationId
            };

            await assert.rejects(
                () =>
                    publishLwcMergeInRepo(broken, {
                        repoPath: repo.clonePath,
                        admittedOperationId: publishOperationId
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_PATH_NOT_ALLOWED
            );

            assert.strictEqual(await revParse(repo.clonePath, 'origin/source'), sourceBefore);
            assert.strictEqual(
                await revParse(repo.clonePath, 'origin/destination'),
                destBefore
            );
            assert.strictEqual(
                await branchCommitCount(repo.barePath, 'refs/heads/source'),
                sourceCountBefore
            );
            assert.strictEqual(
                await repo.pushRecorder.readAttemptCount(),
                pushAttemptsBefore
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    console.log(
        `\nLWC publish multi-bundle tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();