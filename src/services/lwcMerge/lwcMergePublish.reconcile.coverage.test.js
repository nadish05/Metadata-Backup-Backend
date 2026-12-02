'use strict';

const assert = require('assert');

const {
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
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { reconcilePublishPushOutcome } = require('./lwcMergePublishReconcile.service');
const {
    executeAuthorizedSourceBranchPush,
    fetchAuthorizedDisposableRemote
} = require('./lwcMergePublishAuth.util');
const { resetDisposableRepositoryWriteAuthorization } = require('./lwcMergePublishAuth.util');
const {
    runGit,
    readTreeEntryAtRef,
    isAncestor,
    revParseHead
} = require('./lwcMergePublishGit.util');
const {
    git,
    revParse,
    revParseBareRef,
    seedCustomerDashboardPublishRepo,
    seedCustomerDashboardDeletableOnSourceRepo,
    writeBundleFile,
    gitCommitStagedPaths,
    checkoutSourceAtOrigin,
    UNRELATED_CLS_PATH,
    DELETABLE_SOURCE
} = require('./lwcMergePublish.integrationFixture');
const {
    authContext,
    sealCustomerDashboardChangedSession,
    sealCustomerDashboardDeletableOnlySession,
    assertFixtureBPreconditions,
    publishChangedInRepo,
    revertChangedInRepo,
    snapshotOriginalPublicationEvidence,
    assertOriginalPublicationEvidencePreserved,
    pushCompetingSourceWriter,
    advanceBareDestinationBranch,
    restoreDeletedPathOnBareSource,
    removePublishedPathOnBareSource,
    applySourceModeDriftAtHead,
    runGitWithDisposableEnv,
    mapInventoryForRestoredPathVerification,
    runIsolatedReconcileChildScenario
} = require('./lwcMergePublish.reconcileTestHarness');

const ALLOWED_SCENARIO_IDS = new Set([
    'R-P08',
    'R-P11',
    'R-P12',
    'R-P13',
    'R-P14',
    'R-V02',
    'R-V03',
    'R-V04',
    'R-V05',
    'R-V06',
    'R-V07',
    'R-V08',
    'R-E05',
    'R-E08'
]);

const registeredTests = [];
let passCount = 0;
let failCount = 0;
let skippedCount = 0;

function registerTest(scenarioIds, name, fn) {
    registeredTests.push({
        scenarioIds,
        name,
        fn
    });
}

function parseOnlyArg(argv) {
    const index = argv.indexOf('--only');

    if (index < 0) {
        return null;
    }

    const raw = argv[index + 1];

    if (!raw || !String(raw).trim()) {
        console.error('Missing value for --only');
        process.exitCode = 1;
        throw new Error('Missing value for --only');
    }

    const selected = new Set();

    for (const entry of String(raw).split(',')) {
        const id = entry.trim().toUpperCase();

        if (!id) {
            continue;
        }

        if (!ALLOWED_SCENARIO_IDS.has(id)) {
            console.error(`Unknown reconcile coverage scenario: ${id}`);
            process.exitCode = 1;
            throw new Error(`Unknown reconcile coverage scenario: ${id}`);
        }

        selected.add(id);
    }

    if (selected.size === 0) {
        console.error('No valid scenario identifiers provided to --only');
        process.exitCode = 1;
        throw new Error('Empty --only selection');
    }

    return selected;
}

function testMatchesFilter(scenarioIds, filter) {
    if (!filter) {
        return true;
    }

    return scenarioIds.some((id) => filter.has(id));
}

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

async function executeRegisteredTests(filter) {
    const selectedTests = registeredTests.filter((test) =>
        testMatchesFilter(test.scenarioIds, filter)
    );

    if (filter && selectedTests.length === 0) {
        console.error('No registered tests match the --only selection.');
        process.exitCode = 1;
        throw new Error('No tests match --only selection');
    }

    skippedCount = registeredTests.length - selectedTests.length;

    for (const test of selectedTests) {
        await runTest(test.name, test.fn);
    }

    return selectedTests.length;
}

function publishBody(sessionId) {
    const session = getSession(sessionId);

    return {
        ...authContext(),
        expectedRevision: session.revision
    };
}

async function publishFixtureBSuccess(sessionId, repo) {
    const published = await publishLwcMergeSession(sessionId, publishBody(sessionId));

    assert.strictEqual(
        published.publication.publishState,
        LWC_PUBLISH_STATE.PUBLISHED
    );

    return published;
}

async function pushUnrelatedSourceCommit(repo, message = 'unrelated-later-commit') {
    bindDisposablePublishFixture(repo.fixtureRoot);
    await checkoutSourceAtOrigin(repo.clonePath);

    const unrelatedAbsolute = require('path').join(
        repo.clonePath,
        ...UNRELATED_CLS_PATH.split('/')
    );

    await require('fs').promises.mkdir(require('path').dirname(unrelatedAbsolute), {
        recursive: true
    });
    await require('fs').promises.writeFile(
        unrelatedAbsolute,
        'public class Unrelated { Integer marker = 42; }',
        'utf8'
    );

    await gitCommitStagedPaths(repo.clonePath, [UNRELATED_CLS_PATH], message);
    await executeAuthorizedSourceBranchPush(repo.clonePath, 'source');
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    resetLwcMergeRepositoryAccessForTests();
    resetDisposableRepositoryWriteAuthorization();
    clearDisposablePublishFixture();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    registerTest(
        ['R-P08'],
        'R-P08: competing source writer before publication push',
        async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const sourceBefore = await revParseBareRef(repo.barePath, 'source');
            let publishPushInvoked = 0;
            let localCandidateAtPush = null;
            let competingSha = null;

            await assert.rejects(
                () =>
                    publishChangedInRepo(sessionId, repo, {
                        async executePush(rp, branch) {
                            publishPushInvoked += 1;
                            localCandidateAtPush = await revParse(rp);
                            const candidateParent = await revParse(
                                rp,
                                `${localCandidateAtPush}^`
                            );

                            assert.strictEqual(
                                candidateParent,
                                session.gitPins.sourceHeadSha
                            );

                            competingSha = await pushCompetingSourceWriter(repo);

                            const headAfterCompete = await revParse(rp);

                            assert.strictEqual(headAfterCompete, localCandidateAtPush);
                            assert.notStrictEqual(competingSha, localCandidateAtPush);
                            assert.notStrictEqual(competingSha, sourceBefore);
                            assert.strictEqual(
                                await revParseBareRef(repo.barePath, 'source'),
                                competingSha
                            );

                            const competingReachable = await isAncestor(
                                rp,
                                competingSha,
                                localCandidateAtPush,
                                runGit
                            );
                            assert.strictEqual(competingReachable, false);

                            await executeAuthorizedSourceBranchPush(rp, branch);
                        }
                    }),
                (error) =>
                    [
                        LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN,
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
                    ].includes(error.code)
            );

            const stored = getSession(sessionId);
            assert.notStrictEqual(
                stored.publication?.publishState,
                LWC_PUBLISH_STATE.PUBLISHED
            );

            assert.strictEqual(publishPushInvoked, 1);
            assert.ok(competingSha);
            assert.ok(localCandidateAtPush);
            assert.strictEqual(
                await revParseBareRef(repo.barePath, 'source'),
                competingSha
            );

            const competingFile = await readTreeEntryAtRef(
                repo.clonePath,
                competingSha,
                UNRELATED_CLS_PATH,
                runGit
            );

            assert.ok(competingFile.exists);
            assert.strictEqual(
                await revParseBareRef(repo.barePath, 'destination'),
                session.gitPins.destinationHeadSha
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    }
    );

    registerTest(['R-P11'], 'R-P11: file mode drift at observed remote HEAD', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } = await sealCustomerDashboardChangedSession(
                repo,
                { includeModeTarget: true }
            );

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const candidate = published.publication.publishedCommitSha;
            const modePath = repo.dashFile('modeTarget.js');
            const modeInventory = published.publication.pathInventory.find(
                (entry) => entry.relativePath === modePath
            );

            assert.ok(modeInventory, 'modeTarget.js must be in publication inventory');

            await applySourceModeDriftAtHead(repo, modePath);

            const remoteHead = await revParseBareRef(repo.barePath, 'source');
            const reachable = await isAncestor(
                repo.clonePath,
                candidate,
                remoteHead,
                runGit
            );

            assert.strictEqual(reachable, true);

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: candidate,
                pathInventory: published.publication.pathInventory,
                git: runGit
            });

            const drift = reconciliation.driftedPaths.find(
                (entry) => entry.relativePath === modePath
            );

            assert.strictEqual(reconciliation.remoteMutationProven, true);
            assert.strictEqual(reconciliation.currentPathsVerified, false);
            assert.ok(drift);
            assert.strictEqual(drift.expectedSha256, modeInventory.postPublishSha256);
            assert.strictEqual(drift.actualSha256, modeInventory.postPublishSha256);
            assert.notStrictEqual(
                String(drift.expectedMode),
                String(drift.actualMode)
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(['R-P12'], 'R-P12: deleted file reappears at remote HEAD', async () => {
        const repo = await seedCustomerDashboardDeletableOnSourceRepo();

        try {
            const { sessionId } = await sealCustomerDashboardDeletableOnlySession(repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const candidate = published.publication.publishedCommitSha;
            const deletedEntry = published.publication.pathInventory.find(
                (entry) =>
                    entry.postPublishExists === false && entry.prePublishExists === true
            );

            assert.ok(deletedEntry, 'fixture B must publish at least one source-present deletion');

            await restoreDeletedPathOnBareSource(
                repo,
                deletedEntry.relativePath,
                Buffer.from(DELETABLE_SOURCE, 'utf8')
            );

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: candidate,
                pathInventory: published.publication.pathInventory,
                git: runGit
            });

            assert.strictEqual(reconciliation.remoteMutationProven, true);
            assert.strictEqual(reconciliation.currentPathsVerified, false);
            assert.ok(
                reconciliation.driftedPaths.some(
                    (entry) => entry.relativePath === deletedEntry.relativePath
                )
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(['R-P13'], 'R-P13: added file disappears at remote HEAD', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } = await sealCustomerDashboardChangedSession(
                repo,
                { includeLegacy: true }
            );

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const candidate = published.publication.publishedCommitSha;
            const legacyPath = repo.dashFile('legacy.js');
            const addedEntry = published.publication.pathInventory.find(
                (entry) =>
                    entry.relativePath === legacyPath &&
                    entry.postPublishExists === true &&
                    entry.prePublishExists === false
            );

            assert.ok(addedEntry, 'publication must add a path absent from the source pin');

            await removePublishedPathOnBareSource(repo, addedEntry.relativePath);

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: candidate,
                pathInventory: published.publication.pathInventory,
                git: runGit
            });

            assert.strictEqual(reconciliation.remoteMutationProven, true);
            assert.strictEqual(reconciliation.currentPathsVerified, false);
            assert.ok(
                reconciliation.driftedPaths.some(
                    (entry) => entry.relativePath === addedEntry.relativePath
                )
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(
        ['R-P14'],
        'R-P14: destination branch advances after successful source push',
        async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            bindDisposablePublishFixture(repo.fixtureRoot);

            const destBefore = await revParseBareRef(repo.barePath, 'destination');
            let publishPushInvoked = 0;
            let destinationAdvancements = 0;

            const destPinAtSeal = session.gitPins.destinationHeadSha;

            await assert.rejects(
                () =>
                    publishChangedInRepo(sessionId, repo, {
                        runGit: runGitWithDisposableEnv,
                        async executePush(rp, branch) {
                            publishPushInvoked += 1;
                            await executeAuthorizedSourceBranchPush(rp, branch);

                            const candidateSha = await revParse(rp);
                            assert.strictEqual(
                                await revParseBareRef(repo.barePath, 'source'),
                                candidateSha
                            );

                            await advanceBareDestinationBranch(repo);
                            destinationAdvancements += 1;

                            const bareDestAfterAdvance = await revParseBareRef(
                                repo.barePath,
                                'destination'
                            );
                            assert.notStrictEqual(bareDestAfterAdvance, destBefore);
                            assert.notStrictEqual(
                                bareDestAfterAdvance,
                                destPinAtSeal
                            );

                            await fetchAuthorizedDisposableRemote(rp);

                            const observedOriginDestination = String(
                                await revParseHead(
                                    rp,
                                    'origin/destination',
                                    runGitWithDisposableEnv
                                )
                            ).trim();

                            assert.strictEqual(
                                observedOriginDestination,
                                bareDestAfterAdvance
                            );
                            assert.notStrictEqual(
                                observedOriginDestination,
                                destPinAtSeal
                            );
                        }
                    }),
                (error) =>
                    error.code ===
                    LWC_MERGE_ERROR.PUBLISH_DESTINATION_DRIFT_AFTER_SUCCESS
            );

            assert.strictEqual(publishPushInvoked, 1);
            assert.strictEqual(destinationAdvancements, 1);
            assert.notStrictEqual(
                await revParseBareRef(repo.barePath, 'destination'),
                destBefore
            );
            assert.strictEqual(session.gitPins.destinationHeadSha, destBefore);
            assert.strictEqual(destPinAtSeal, destBefore);
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    }
    );

    registerTest(
        ['R-V02', 'R-V08'],
        'R-V02 + R-V08: revert transport fault preserves publication evidence',
        async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            await publishFixtureBSuccess(sessionId, repo);

            const beforeRevert = snapshotOriginalPublicationEvidence(
                getSession(sessionId).publication
            );

            let transportFaultInvoked = false;

            const revertResult = await revertChangedInRepo(sessionId, repo, {
                async executePush(rp, branch) {
                    await executeAuthorizedSourceBranchPush(rp, branch);
                    transportFaultInvoked = true;
                    throw new Error('Injected post-revert-push transport fault.');
                }
            });

            assert.strictEqual(transportFaultInvoked, true);
            assert.strictEqual(revertResult.revertState, LWC_REVERT_STATE.REVERTED);
            assert.ok(revertResult.revertCommitSha);

            const after = getSession(sessionId).publication;

            assertOriginalPublicationEvidencePreserved(beforeRevert, after, 'R-V02');
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    }
    );

    registerTest(['R-V03'], 'R-V03: revert ancestor verified at advanced HEAD', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);

            await revertLwcMergePublication(sessionId, publishBody(sessionId));

            const revertCandidate = getSession(sessionId).publication.revertCommitSha;
            assert.ok(revertCandidate);

            bindDisposablePublishFixture(repo.fixtureRoot);
            await fetchAuthorizedDisposableRemote(repo.clonePath);
            await pushUnrelatedSourceCommit(repo);

            const bareSourceHead = await revParseBareRef(repo.barePath, 'source');
            const stored = getSession(sessionId);
            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: revertCandidate,
                pathInventory: mapInventoryForRestoredPathVerification(
                    stored.publication.pathInventory
                ),
                git: runGit
            });

            assert.notStrictEqual(bareSourceHead, revertCandidate);
            assert.strictEqual(
                reconciliation.observedRemoteHeadSha,
                bareSourceHead
            );
            assert.notStrictEqual(
                reconciliation.candidateCommitSha,
                reconciliation.observedRemoteHeadSha
            );
            assert.strictEqual(reconciliation.candidateRelationship, 'ancestor');
            assert.strictEqual(reconciliation.currentPathsVerified, true);

            assert.strictEqual(
                published.publication.publishedCommitSha,
                getSession(sessionId).publication.publishedCommitSha
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(
        ['R-V04', 'R-V08'],
        'R-V04 + R-V08: affected-path drift after revert',
        async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            await publishFixtureBSuccess(sessionId, repo);
            const originalEvidence = snapshotOriginalPublicationEvidence(
                getSession(sessionId).publication
            );

            await revertLwcMergePublication(sessionId, publishBody(sessionId));

            const revertCandidate = getSession(sessionId).publication.revertCommitSha;
            const cssPath = repo.dashFile('customerDashboard.css');

            bindDisposablePublishFixture(repo.fixtureRoot);
            await checkoutSourceAtOrigin(repo.clonePath);
            await writeBundleFile(
                repo.clonePath,
                repo.dashRoot,
                'customerDashboard.css',
                'h1 { color: orange; }\n'
            );
            await gitCommitStagedPaths(repo.clonePath, [cssPath], 'post-revert-css-drift');
            await git(repo.clonePath, ['push', 'origin', 'source']);

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: revertCandidate,
                pathInventory:
                    getSession(sessionId).publication.pathInventory.map((entry) => ({
                        ...entry,
                        postPublishExists: entry.prePublishExists,
                        postPublishSha256: entry.prePublishSha256,
                        postPublishByteLength: entry.prePublishByteLength,
                        postPublishGitMode: entry.prePublishGitMode
                    })),
                git: runGit
            });

            assert.strictEqual(reconciliation.remoteMutationProven, true);
            assert.strictEqual(reconciliation.currentPathsVerified, false);
            assert.ok(
                reconciliation.driftedPaths.some(
                    (entry) => entry.relativePath === cssPath
                )
            );
            assertOriginalPublicationEvidencePreserved(
                originalEvidence,
                getSession(sessionId).publication,
                'R-V04'
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(['R-V05'], 'R-V05: revert push success with reconciliation fetch failure', async () => {
        const child = runIsolatedReconcileChildScenario('R-V05');

        assert.strictEqual(child.errorCode, LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN);
        assert.strictEqual(child.revertState, LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN);
        assert.strictEqual(child.publicationEvidencePreserved, true);
        assert.strictEqual(child.bareSourceEqualsRevertCandidate, true);
        assert.strictEqual(child.destinationUnchanged, true);
        assert.strictEqual(child.mutationGuardReleased, true);
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    registerTest(['R-V06'], 'R-V06: revert push rejection with conservative outcome', async () => {
        const child = runIsolatedReconcileChildScenario('R-V06');

        assert.ok(child.pushRejectedObserved);

        assert.ok(
            [
                LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN,
                LWC_MERGE_ERROR.REVERT_GIT_ERROR,
                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
            ].includes(child.errorCode)
        );
        assert.strictEqual(child.pushRejectedObserved, true);
        assert.strictEqual(child.sourceUnchanged, true);
        assert.ok(child.conservativeOutcome);
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    registerTest(['R-V07'], 'R-V07: uncertain revert blocks blind retry', async () => {
        const child = runIsolatedReconcileChildScenario('R-V07');

        assert.strictEqual(child.blockedWithNotEligible, true);
        assert.strictEqual(child.blockedBlindRetry, true);
        assert.strictEqual(child.pushAttemptsUnchangedOnRetry, true);
        assert.strictEqual(child.bareSourceUnchangedOnRetry, true);
        assert.strictEqual(child.mutationGuardReleased, true);
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    registerTest(['R-E05'], 'R-E05: attempt evidence exists before authorized push', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            let observedAtPush = null;

            const publishResult = await publishChangedInRepo(sessionId, repo, {
                async executePush(rp, branch) {
                    const sessionAtPush = getSession(sessionId);

                    observedAtPush = {
                        publishOperationId:
                            sessionAtPush.publication.publishOperationId,
                        publishState: sessionAtPush.publication.publishState,
                        manifestDigest: sessionAtPush.manifest.integrityDigest,
                        sourcePin: sessionAtPush.gitPins.sourceHeadSha,
                        destinationPin: sessionAtPush.gitPins.destinationHeadSha,
                        localCandidate: await revParse(repo.clonePath)
                    };

                    assert.strictEqual(
                        observedAtPush.publishState,
                        LWC_PUBLISH_STATE.PUBLISHING
                    );
                    assert.ok(observedAtPush.publishOperationId);

                    await executeAuthorizedSourceBranchPush(rp, branch);
                }
            });

            const evidence = publishResult.attemptEvidence;

            assert.ok(evidence);
            assert.strictEqual(evidence.operationId, observedAtPush.publishOperationId);
            assert.strictEqual(evidence.candidateCommitSha, observedAtPush.localCandidate);
            assert.strictEqual(evidence.candidateParentSha, observedAtPush.sourcePin);
            assert.strictEqual(evidence.manifestDigest, observedAtPush.manifestDigest);
            assert.strictEqual(evidence.sourceHeadSha, observedAtPush.sourcePin);
            assert.strictEqual(evidence.destinationHeadSha, observedAtPush.destinationPin);
            assert.strictEqual(evidence.sourceBranch, session.sourceBranch);
            assert.strictEqual(evidence.destinationBranch, session.destinationBranch);
            assert.ok(Array.isArray(evidence.pathInventory));
            assert.ok(Array.isArray(evidence.prePublishInventory));
            assert.ok(evidence.startedAt);
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    registerTest(['R-E08'], 'R-E08: historical idempotent revert after verified revert', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            await publishFixtureBSuccess(sessionId, repo);
            const publicationSnapshot = snapshotOriginalPublicationEvidence(
                getSession(sessionId).publication
            );

            await revertLwcMergePublication(sessionId, publishBody(sessionId));

            const afterRevert = getSession(sessionId).publication;
            const revertEvidenceSnapshot = JSON.parse(
                JSON.stringify(afterRevert.revertAttemptEvidence)
            );

            const second = await revertLwcMergePublication(
                sessionId,
                publishBody(sessionId)
            );

            assert.strictEqual(second.idempotent, true);
            assert.strictEqual(second.publication.freshRemoteVerification, false);
            assert.strictEqual(
                second.publication.verificationScope,
                'historical_stored_evidence'
            );
            assert.strictEqual(
                JSON.stringify(second.publication.revertAttemptEvidence),
                JSON.stringify(revertEvidenceSnapshot)
            );
            assertOriginalPublicationEvidencePreserved(
                publicationSnapshot,
                getSession(sessionId).publication,
                'R-E08'
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    const filter = parseOnlyArg(process.argv.slice(2));
    const selectedCount = await executeRegisteredTests(filter);
    const executedCount = passCount + failCount;
    const registeredCount = registeredTests.length;

    if (filter) {
        console.log(
            `\nLWC publish reconcile coverage tests (targeted): ${passCount} passed, ${failCount} failed, ${executedCount} executed, ${skippedCount} skipped (${selectedCount} selected of ${registeredCount} registered).`
        );

        if (executedCount !== selectedCount || failCount > 0) {
            process.exitCode = 1;
        }
    } else {
        console.log(
            `\nLWC publish reconcile coverage tests: ${passCount} passed, ${failCount} failed, ${executedCount} executed (${registeredCount} registered).`
        );

        if (executedCount !== registeredCount || failCount > 0) {
            process.exitCode = 1;
        }
    }
}

main().catch((error) => {
    if (!process.exitCode) {
        process.exitCode = 1;
    }
    console.error(error);
});