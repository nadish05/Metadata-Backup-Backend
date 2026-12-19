'use strict';

const assert = require('assert');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const writeFile = util.promisify(require('fs').writeFile);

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
    getSession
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
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { publishLwcMergeInRepo } = require('./lwcMergePublish.service');
const { resetDisposableRepositoryWriteAuthorization } = require('./lwcMergePublishAuth.util');
const {
    git,
    revParse,
    branchCommitCount,
    commitAll,
    seedNoChangesAccountSummaryRepo,
    UNRELATED_CLS_PATH
} = require('./lwcMergePublish.integrationFixture');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 7;

const MOCK_ORG_ID = '00D000000000NOCH';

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
        comparisonId: 'cmp-nochanges-1',
        deploymentPlanId: 'plan-nochanges-1',
        ...overrides
    };
}

function publishMutationBody(sessionId) {
    const session = getSession(sessionId);

    return {
        ...authContext(),
        expectedRevision: session.revision
    };
}

function selectedAccountSummaryPaths(repo) {
    return [
        repo.accountFile('accountSummary.js'),
        repo.accountFile('accountSummary.html'),
        repo.accountFile('accountSummary.css'),
        repo.accountFile('bytes-empty.txt'),
        repo.accountFile('fixture.bin'),
        repo.accountFile('legacy.js')
    ];
}

function sessionBody(repo) {
    return {
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: repo.component,
                bundleDirectory: repo.bundleRoot,
                selectedFilePaths: selectedAccountSummaryPaths(repo)
            }
        ]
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

async function sealAccountSummaryNoChangesSession(repo) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const created = await createLwcMergeSession(sessionBody(repo));
    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const legacy = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );

    const fileChoices = [];

    if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath: legacy.relativePath,
            strategy: 'ACCEPT_SOURCE'
        });
    }

    let refreshed = previewed.bundles[0];
    let approveRevision = previewed.revision;

    if (fileChoices.length) {
        const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
            ...authContext(),
            expectedRevision: previewed.revision,
            declarationChoices: [],
            fileChoices
        });

        refreshed = resolved.bundles[0];
        approveRevision = resolved.revision;
    }
    const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approveRevision,
        scopeApprovals: [],
        deletionApprovals: refreshed.preview.files
            .filter((file) => file.requiresDeletionConfirmation)
            .map((file) => ({
                bundleIdentity: repo.bundleIdentity,
                relativePath: file.relativePath,
                kind: 'FILE_DELETION'
            }))
    });

    assert.strictEqual(approved.readiness?.readyToSeal, true);

    const legacyManifest = approved.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );

    assert.ok(legacyManifest);
    assert.strictEqual(legacyManifest.requiresDeletionConfirmation, true);

    const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approved.revision
    });

    const session = getSession(created.lwcMergeSessionId);
    const legacySealed = session.manifest.bundles[0].files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );

    assert.ok(legacySealed);
    assert.strictEqual(legacySealed.deleted, true);
    assert.strictEqual(legacySealed.proposedAction, PROPOSED_ACTION.NO_CHANGE);

    return {
        sessionId: created.lwcMergeSessionId,
        sealed,
        session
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
        'N01 N02 N04 N05 N14 N16 integration NO_CHANGES publication end-to-end',
        async () => {
            const repo = await seedNoChangesAccountSummaryRepo();

            try {
                const sourceBefore = await revParse(repo.clonePath, 'origin/source');
                const destBefore = await revParse(repo.clonePath, 'origin/destination');
                const sourceCountBefore = await branchCommitCount(
                    repo.barePath,
                    'refs/heads/source'
                );
                const pushAttemptsBefore = await repo.pushRecorder.readAttemptCount();

                const { sessionId, session } = await sealAccountSummaryNoChangesSession(repo);

                assert.strictEqual(session.gitPins.sourceHeadSha, repo.sourceSha);
                const manifestPresentPaths = session.manifest.bundles[0].files
                    .filter((entry) => !entry.deleted)
                    .map((entry) => entry.relativePath)
                    .sort();

                for (const relativePath of selectedAccountSummaryPaths(repo)) {
                    if (relativePath.endsWith('legacy.js')) {
                        continue;
                    }

                    assert.ok(manifestPresentPaths.includes(relativePath));
                }

                const published = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    published.publication.publishState,
                    LWC_PUBLISH_STATE.NO_CHANGES
                );
                assert.strictEqual(published.publication.publishedCommitSha, repo.sourceSha);
                assert.deepStrictEqual(published.publication.changedPaths, []);
                assert.ok(published.publication.pathInventory?.length);
                assert.strictEqual(
                    published.publication.manifestDigest,
                    session.manifest.integrityDigest
                );
                assert.strictEqual(
                    published.publication.observedRemoteHeadSha,
                    repo.sourceSha
                );
                assert.strictEqual(
                    published.publication.reconciliation?.observedRemoteHeadSha,
                    repo.sourceSha
                );
                assert.strictEqual(published.publication.freshRemoteVerification, true);
                assert.strictEqual(
                    published.publication.verificationScope,
                    'fresh_remote_observation'
                );

                const legacyRow = published.publication.pathInventory.find(
                    (entry) => entry.relativePath === repo.accountFile('legacy.js')
                );

                assert.ok(legacyRow);
                assert.strictEqual(legacyRow.prePublishExists, false);
                assert.strictEqual(legacyRow.postPublishExists, false);

                assert.strictEqual(
                    await revParse(repo.clonePath, 'origin/source'),
                    sourceBefore
                );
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

                const repeat = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    repeat.publication.publishState,
                    LWC_PUBLISH_STATE.NO_CHANGES
                );
                assert.strictEqual(repeat.idempotent, true);
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest('N15 no-op revert and repeated revert for NO_CHANGES', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const sourceBefore = await revParse(repo.clonePath, 'origin/source');
            const pushAttemptsBefore = await repo.pushRecorder.readAttemptCount();

            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            await publishLwcMergeSession(sessionId, publishMutationBody(sessionId));

            const revert1 = await revertLwcMergePublication(
                sessionId,
                publishMutationBody(sessionId)
            );

            assert.strictEqual(
                revert1.publication.revertState,
                LWC_REVERT_STATE.REVERTED
            );
            assert.strictEqual(revert1.publication.revertCommitSha, null);
            assert.strictEqual(revert1.publication.revertNoGitCommit, true);
            assert.strictEqual(
                revert1.publication.revertObservedRemoteHeadSha,
                sourceBefore
            );
            assert.strictEqual(revert1.gitWorkspaceStatus.observedRemoteHeadSha, sourceBefore);
            assert.strictEqual(revert1.publication.observedRemoteHeadSha, sourceBefore);

            const revert2 = await revertLwcMergePublication(
                sessionId,
                publishMutationBody(sessionId)
            );

            assert.strictEqual(
                revert2.publication.revertState,
                LWC_REVERT_STATE.REVERTED
            );
            assert.strictEqual(revert2.idempotent, true);
            assert.strictEqual(revert2.publication.revertFreshRemoteVerification, false);
            assert.strictEqual(revert2.gitWorkspaceStatus.observedRemoteHeadSha, null);
            assert.strictEqual(revert2.gitWorkspaceStatus.historicalResponseOnly, true);
            assert.strictEqual(
                await revParse(repo.clonePath, 'origin/source'),
                sourceBefore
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

    await runTest('N13 missing deletion approval prevents sealing', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            bindDisposablePublishFixture(repo.fixtureRoot);
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.clonePath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            const previewed = await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authContext()
            );

            const legacy = previewed.bundles[0].preview.files.find(
                (file) => file.bundleRelativePath === 'legacy.js'
            );

            const fileChoices = legacy
                ? [
                      {
                          bundleIdentity: repo.bundleIdentity,
                          relativePath: legacy.relativePath,
                          strategy: 'ACCEPT_SOURCE'
                      }
                  ]
                : [];

            if (fileChoices.length) {
                await resolveLwcMergeSession(created.lwcMergeSessionId, {
                    ...authContext(),
                    expectedRevision: previewed.revision,
                    declarationChoices: [],
                    fileChoices
                });
            }

            await assert.rejects(
                () =>
                    sealLwcMergeSession(created.lwcMergeSessionId, {
                        ...authContext(),
                        expectedRevision: getSession(created.lwcMergeSessionId).revision
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNRESOLVED_CONFLICT
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('N10 stale source pin blocks initial NO_CHANGES publication', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            await writeFile(
                path.join(repo.clonePath, 'drift-on-source.txt'),
                'drift\n',
                'utf8'
            );
            await commitAll(repo.clonePath, 'advance-source');
            await git(repo.clonePath, ['push', 'origin', 'source']);

            await assert.rejects(
                () =>
                    publishLwcMergeSession(sessionId, publishMutationBody(sessionId)),
                (error) =>
                    error.code === LWC_MERGE_ERROR.STALE_GIT_PINS ||
                    error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('N11 stale destination pin blocks initial NO_CHANGES publication', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            const unrelatedAbsolute = path.join(repo.clonePath, ...UNRELATED_CLS_PATH.split('/'));
            await git(repo.clonePath, ['checkout', 'destination']);
            await writeFile(
                unrelatedAbsolute,
                'public class Unrelated { Integer y = 2; }',
                'utf8'
            );
            await commitAll(repo.clonePath, 'advance-destination');
            await git(repo.clonePath, ['push', 'origin', 'destination']);
            await git(repo.clonePath, ['checkout', 'source']);

            await assert.rejects(
                () =>
                    publishLwcMergeSession(sessionId, publishMutationBody(sessionId)),
                (error) =>
                    error.code === LWC_MERGE_ERROR.STALE_GIT_PINS ||
                    error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('N12 invalid manifest digest blocks NO_CHANGES', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            await assert.rejects(
                () =>
                    publishLwcMergeSession(sessionId, {
                        ...publishMutationBody(sessionId),
                        integrityDigest: 'deadbeef'.repeat(8)
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('N08 missing expected present file rejected by publish engine', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { session } = await sealAccountSummaryNoChangesSession(repo);
            const missingPath = repo.accountFile('accountSummary.js');
            const broken = JSON.parse(JSON.stringify(session));

            broken.manifest.bundles[0].files = broken.manifest.bundles[0].files.filter(
                (entry) => entry.relativePath !== missingPath
            );

            bindDisposablePublishFixture(repo.fixtureRoot);

            const publishOperationId =
                require('./lwcMergePublishEvidence.util').generateOperationId(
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
                (error) =>
                    error.code === LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED ||
                    error.code === LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    console.log(
        `\nLWC publish NO_CHANGES tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();