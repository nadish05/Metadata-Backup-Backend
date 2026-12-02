'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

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
const { LWC_MERGE_ERROR, LwcMergeSessionError } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    reconcilePublishPushOutcome,
    verifyRemotePathsMatchPostPublish
} = require('./lwcMergePublishReconcile.service');
const {
    executeAuthorizedSourceBranchPush
} = require('./lwcMergePublishAuth.util');
const { resetDisposableRepositoryWriteAuthorization } = require('./lwcMergePublishAuth.util');
const { defensiveCopyPublication } = require('./lwcMergePublishEvidence.util');
const { assertPublishExecutionEligibility } = require('./lwcMergePublishIntegrity.service');
const { runGit, readTreeEntryAtRef } = require('./lwcMergePublishGit.util');
const {
    git,
    revParse,
    branchCommitCount,
    seedNoChangesAccountSummaryRepo,
    seedCustomerDashboardPublishRepo,
    installBarePushRejectHook,
    writeBundleFile,
    gitCommitStagedPaths,
    checkoutSourceAtOrigin,
    UNRELATED_CLS_PATH
} = require('./lwcMergePublish.integrationFixture');
const {
    authContext,
    debugReconcile,
    sealAccountSummaryNoChangesSession,
    sealCustomerDashboardChangedSession,
    assertFixtureBPreconditions,
    publishChangedInRepo,
    buildMinimalSealedSessionForOwnership,
    installDisposablePublicationInstrumentation,
    runIsolatedReconcileChildScenario
} = require('./lwcMergePublish.reconcileTestHarness');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 17;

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

function publishBody(sessionId) {
    const session = getSession(sessionId);

    return {
        ...authContext(),
        expectedRevision: session.revision
    };
}

async function publishFixtureBSuccess(sessionId, repo) {
    const sourceBefore = await revParse(repo.clonePath, 'origin/source');
    const pushBefore = await repo.pushRecorder.readAttemptCount();
    const countBefore = await branchCommitCount(
        repo.barePath,
        'refs/heads/source'
    );

    const published = await publishLwcMergeSession(
        sessionId,
        publishBody(sessionId)
    );

    assert.strictEqual(
        published.publication.publishState,
        LWC_PUBLISH_STATE.PUBLISHED
    );
    assert.ok(published.publication.changedPaths.length > 0);
    assert.notStrictEqual(
        await revParse(repo.clonePath, 'origin/source'),
        sourceBefore
    );
    assert.strictEqual(
        await repo.pushRecorder.readAttemptCount(),
        pushBefore + 1
    );
    assert.strictEqual(
        await branchCommitCount(repo.barePath, 'refs/heads/source'),
        countBefore + 1
    );

    return published;
}

async function pushUnrelatedSourceCommit(repo, message = 'unrelated-later-commit') {
    bindDisposablePublishFixture(repo.fixtureRoot);
    await checkoutSourceAtOrigin(repo.clonePath);

    const unrelatedAbsolute = path.join(repo.clonePath, ...UNRELATED_CLS_PATH.split('/'));

    await fs.promises.mkdir(path.dirname(unrelatedAbsolute), { recursive: true });
    await fs.promises.writeFile(
        unrelatedAbsolute,
        'public class Unrelated { Integer marker = 42; }',
        'utf8'
    );

    await gitCommitStagedPaths(repo.clonePath, [UNRELATED_CLS_PATH], message);
    await git(repo.clonePath, ['push', 'origin', 'source']);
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

    await runTest('Fixture A: intentional NO_CHANGES publication evidence', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);
            const pushBefore = await repo.pushRecorder.readAttemptCount();

            const published = await publishLwcMergeSession(
                sessionId,
                publishBody(sessionId)
            );

            assert.strictEqual(
                published.publication.publishState,
                LWC_PUBLISH_STATE.NO_CHANGES
            );
            assert.strictEqual(published.publication.currentPathsVerified, true);
            assert.strictEqual(
                await repo.pushRecorder.readAttemptCount(),
                pushBefore
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-P01 + R-E01/E04: actual changed publication and operation identity', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const sourceBefore = await revParse(repo.clonePath, 'origin/source');
            const pushBefore = await repo.pushRecorder.readAttemptCount();
            const pushInvoked = { count: 0 };

            let evidenceAtPush = null;

            const published = await publishChangedInRepo(sessionId, repo, {
                async executePush(rp, branch) {
                    pushInvoked.count += 1;
                    evidenceAtPush = getSession(sessionId).publication?.publishOperationId;
                    await executeAuthorizedSourceBranchPush(rp, branch);
                }
            });

            const publishOperationId = getSession(sessionId).publication.publishOperationId;

            debugReconcile('R-P01', {
                pushInvoked: pushInvoked.count,
                publishState: published.publishState,
                candidate: published.publishedCommitSha,
                remoteHead: published.observedRemoteHeadSha
            });

            assert.strictEqual(published.publishState, LWC_PUBLISH_STATE.PUBLISHED);
            assert.strictEqual(pushInvoked.count, 1);
            assert.strictEqual(
                published.attemptEvidence.operationId,
                publishOperationId
            );
            assert.strictEqual(evidenceAtPush, publishOperationId);
            assert.strictEqual(published.currentPathsVerified, true);
            assert.strictEqual(published.reconciliation.remoteMutationProven, true);
            assert.notStrictEqual(published.publishedCommitSha, sourceBefore);
            assert.strictEqual(
                published.reconciliation.observedRemoteHeadSha,
                published.publishedCommitSha
            );
            assert.strictEqual(
                await repo.pushRecorder.readAttemptCount(),
                pushBefore + 1
            );

            const helperManifest = published.pathInventory.find((entry) =>
                entry.relativePath.endsWith('/helper.js')
            );
            const helperRemote = await readTreeEntryAtRef(
                repo.clonePath,
                published.publishedCommitSha,
                helperManifest.relativePath,
                runGit
            );

            assert.strictEqual(
                helperRemote.sha256,
                helperManifest.postPublishSha256
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-P02: post-push fault after real authorized push', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const pushBefore = await repo.pushRecorder.readAttemptCount();
            let pushInvoked = 0;

            const result = await publishChangedInRepo(sessionId, repo, {
                async executePush(rp, branch) {
                    pushInvoked += 1;
                    await executeAuthorizedSourceBranchPush(rp, branch);
                    throw new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Injected post-push fault.'
                    );
                }
            });

            assert.strictEqual(result.currentPathsVerified, true);
            assert.strictEqual(result.reconciliation.currentPathsVerified, true);
            assert.strictEqual(pushInvoked, 1);
            assert.strictEqual(
                await repo.pushRecorder.readAttemptCount(),
                pushBefore + 1
            );
            assert.strictEqual(
                await revParse(repo.clonePath, 'origin/source'),
                result.publishedCommitSha
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-P03: ancestor publication verified at advanced HEAD', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const candidate = published.publication.publishedCommitSha;

            await pushUnrelatedSourceCommit(repo);

            const remoteHead = await revParse(repo.clonePath, 'origin/source');
            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: candidate,
                pathInventory: published.publication.pathInventory,
                git: runGit
            });

            debugReconcile('R-P03', {
                candidate,
                remoteHead,
                relationship: reconciliation.candidateRelationship
            });

            assert.strictEqual(reconciliation.remoteMutationProven, true);
            assert.strictEqual(reconciliation.currentPathsVerified, true);
            assert.strictEqual(reconciliation.candidateRelationship, 'ancestor');
            assert.notStrictEqual(reconciliation.observedRemoteHeadSha, candidate);
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-P04: affected-path drift at current HEAD after publication', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const candidate = published.publication.publishedCommitSha;
            const cssPath = repo.dashFile('customerDashboard.css');
            const cssExpected = published.publication.pathInventory.find(
                (entry) => entry.relativePath === cssPath
            );

            bindDisposablePublishFixture(repo.fixtureRoot);
            await checkoutSourceAtOrigin(repo.clonePath);
            await writeBundleFile(
                repo.clonePath,
                repo.dashRoot,
                'customerDashboard.css',
                'h1 { color: purple; }\n'
            );
            await gitCommitStagedPaths(
                repo.clonePath,
                [cssPath],
                'drift-affected-css'
            );
            await git(repo.clonePath, ['push', 'origin', 'source']);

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
                    (entry) => entry.relativePath === cssPath
                )
            );
            assert.notStrictEqual(
                reconciliation.driftedPaths[0]?.actualSha256,
                cssExpected.postPublishSha256
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-P05: successful push then reconciliation fetch failure', async () => {
        const child = runIsolatedReconcileChildScenario('R-P05');

        assert.strictEqual(child.instrumentationBeforeDependents, true);
        assert.strictEqual(child.counters.pushAttempts, 1);
        assert.strictEqual(child.counters.successfulPushes, 1);
        assert.strictEqual(child.counters.rejectedPushes, 0);
        assert.strictEqual(child.counters.reconciliationFetchFailures, 1);
        assert.strictEqual(child.errorCode, LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN);
        assert.strictEqual(
            child.sessionState,
            LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
        );
        assert.strictEqual(child.operationIdMatch, true);
        assert.strictEqual(child.remoteRefs.sourceAdvanced, true);
        assert.strictEqual(child.remoteRefs.destinationUnchanged, true);
        assert.strictEqual(child.remoteRefs.localSourceTrackingUnchanged, true);
        assert.strictEqual(child.mutationGuardReleased, true);
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    await runTest('R-P06: push rejection then reconciliation fetch failure', async () => {
        const repo = await seedCustomerDashboardPublishRepo();
        const reject = installBarePushRejectHook(repo.barePath);

        try {
            bindDisposablePublishFixture(repo.fixtureRoot);

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: repo.sourceSha,
                pathInventory: [],
                git: runGit,
                pushError: new Error('push rejected by hook'),
                fetchOrigin: async () => {
                    throw new Error('Injected fetch failure.');
                }
            });

            assert.strictEqual(reconciliation.fetchFailed, true);
            assert.strictEqual(reconciliation.remoteMutationProven, false);
            assert.strictEqual(reconciliation.candidateRelationship, 'unknown');
        } finally {
            reject.remove();
            await repo.cleanup();
        }
    });

    await runTest('R-P07: disposable hook rejects authorized push', async () => {
        const child = runIsolatedReconcileChildScenario('R-P07');

        assert.strictEqual(child.instrumentationBeforeDependents, true);
        assert.strictEqual(child.counters.pushAttempts, 1);
        assert.strictEqual(child.counters.successfulPushes, 0);
        assert.strictEqual(child.counters.rejectedPushes, 1);
        assert.strictEqual(child.pushRejectedObserved, true);
        assert.strictEqual(child.remoteRefs.sourceUnchanged, true);
        assert.strictEqual(child.remoteRefs.destinationUnchanged, true);
        assert.strictEqual(child.candidateReachableFromRemoteHead, false);
        assert.ok(
            [
                LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN,
                LWC_PUBLISH_STATE.PUBLISH_FAILED
            ].includes(child.sessionState)
        );
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    await runTest('R-P10: malformed inventory fails verification (synthetic)', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const drifted = await verifyRemotePathsMatchPostPublish(
                repo.clonePath,
                repo.sourceSha,
                [{ relativePath: null }],
                runGit
            );

            assert.ok(
                drifted.some((entry) => entry.reason === 'MALFORMED_INVENTORY_ENTRY')
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('R-P09: local candidate not reachable from remote HEAD', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            bindDisposablePublishFixture(repo.fixtureRoot);
            await checkoutSourceAtOrigin(repo.clonePath);

            const localOnlyPath = repo.dashFile('local-only-candidate.txt');

            await writeBundleFile(repo.clonePath, repo.dashRoot, 'local-only-candidate.txt', 'local-only\n');
            await gitCommitStagedPaths(
                repo.clonePath,
                [localOnlyPath],
                'local-only candidate'
            );

            const candidate = await revParse(repo.clonePath);
            const remoteHead = await revParse(repo.clonePath, 'origin/source');

            const reconciliation = await reconcilePublishPushOutcome({
                repoPath: repo.clonePath,
                sourceBranch: 'source',
                candidateCommitSha: candidate,
                pathInventory: [],
                git: runGit
            });

            debugReconcile('R-P09', {
                candidate,
                remoteHead,
                observed: reconciliation.observedRemoteHeadSha,
                relationship: reconciliation.candidateRelationship
            });

            assert.notStrictEqual(candidate, remoteHead);
            assert.strictEqual(reconciliation.remoteMutationProven, false);
            assert.strictEqual(reconciliation.currentPathsVerified, false);
            assert.strictEqual(reconciliation.candidateRelationship, 'not_reachable');
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('R-V01 + R-E02: compensating revert after actual publication', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const published = await publishFixtureBSuccess(sessionId, repo);
            const publicationBefore = { ...published.publication };

            const reverted = await revertLwcMergePublication(
                sessionId,
                publishBody(sessionId)
            );

            assert.strictEqual(
                reverted.publication.revertState,
                LWC_REVERT_STATE.REVERTED
            );
            assert.strictEqual(
                reverted.publication.revertAttemptEvidence.operationId,
                reverted.publication.revertOperationId
            );
            assert.strictEqual(
                reverted.publication.publishedCommitSha,
                publicationBefore.publishedCommitSha
            );
            assert.strictEqual(
                reverted.publication.revertReconciliation?.currentPathsVerified,
                true
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-V09: NO_CHANGES revert remains idempotent', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            await publishLwcMergeSession(sessionId, publishBody(sessionId));

            const first = await revertLwcMergePublication(
                sessionId,
                publishBody(sessionId)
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
                first.publication.publishedCommitSha,
                second.publication.publishedCommitSha
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-E03: foreign operation id blocked during PUBLISHING', () => {
        const ownedId = 'lwc_pub_op_owned';
        const session = buildMinimalSealedSessionForOwnership({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishInProgress: true,
                publishOperationId: ownedId
            }
        });

        assert.throws(
            () =>
                assertPublishExecutionEligibility(session, {
                    admittedOperationId: 'foreign-operation-id'
                }),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS
        );
    });

    await runTest('R-E06: defensive evidence copy is isolated', () => {
        const record = {
            attemptEvidence: { operationId: 'op-1', nested: { value: 1 } },
            reconciliation: { driftedPaths: [{ relativePath: 'a.js' }] }
        };
        const copy = defensiveCopyPublication(record);

        copy.attemptEvidence.nested.value = 99;
        copy.reconciliation.driftedPaths[0].relativePath = 'mutated';

        assert.strictEqual(record.attemptEvidence.nested.value, 1);
        assert.strictEqual(
            record.reconciliation.driftedPaths[0].relativePath,
            'a.js'
        );
    });

    await runTest('R-E07: historical idempotent publish does not claim fresh verification', async () => {
        const repo = await seedNoChangesAccountSummaryRepo();

        try {
            const { sessionId } = await sealAccountSummaryNoChangesSession(repo);

            await publishLwcMergeSession(sessionId, publishBody(sessionId));

            const again = await publishLwcMergeSession(
                sessionId,
                publishBody(sessionId)
            );

            assert.strictEqual(again.idempotent, true);
            assert.strictEqual(again.publication.freshRemoteVerification, false);
            assert.strictEqual(
                again.publication.verificationScope,
                'historical_stored_evidence'
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('R-E09: uncertain outcome blocks blind retry after real push attempt', async () => {
        const child = runIsolatedReconcileChildScenario('R-E09');

        assert.strictEqual(child.instrumentationBeforeDependents, true);
        assert.strictEqual(child.counters.pushAttempts, 1);
        assert.strictEqual(child.counters.successfulPushes, 1);
        assert.strictEqual(child.counters.reconciliationFetchFailures, 1);
        assert.strictEqual(child.errorCode, LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN);
        assert.strictEqual(
            child.sessionState,
            LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
        );
        assert.strictEqual(child.operationIdMatch, true);
        assert.ok(child.candidateSha);
        assert.strictEqual(child.mutationGuardReleased, true);
        assert.strictEqual(child.retryVerification.blockedWithNotEligible, true);
        assert.strictEqual(
            child.retryVerification.pushAttemptsUnchangedOnRetry,
            true
        );
        assert.strictEqual(child.retryVerification.bareSourceUnchangedOnRetry, true);
        assert.strictEqual(
            child.retryVerification.bareDestinationUnchangedOnRetry,
            true
        );
        assert.strictEqual(child.cleanupResult.authExportsRestored, true);
        assert.strictEqual(child.cleanupResult.disposableAuthorizationCleared, true);
        assert.strictEqual(child.cleanupResult.fixtureDirectoryRemoved, true);
    });

    await runTest('R-E10: stale pins fail before push without remote mutation', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            const { sessionId, session } =
                await sealCustomerDashboardChangedSession(repo);

            await assertFixtureBPreconditions(session, repo);

            const sourceBefore = await revParse(repo.clonePath, 'origin/source');
            const pushBefore = await repo.pushRecorder.readAttemptCount();

            await pushUnrelatedSourceCommit(repo, 'advance-source-before-publish');

            const pushAfterCompetingWriter =
                await repo.pushRecorder.readAttemptCount();
            const sourceAfterCompeting = await revParse(
                repo.clonePath,
                'origin/source'
            );

            assert.notStrictEqual(sourceAfterCompeting, sourceBefore);
            assert.strictEqual(pushAfterCompetingWriter, pushBefore + 1);

            const instrumentation = installDisposablePublicationInstrumentation();

            try {
                await assert.rejects(
                    () => publishLwcMergeSession(sessionId, publishBody(sessionId)),
                    (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
                );
            } finally {
                instrumentation.restore();
            }

            assert.strictEqual(instrumentation.metrics.pushAttempts, 0);

            const sourceAfter = await revParse(repo.clonePath, 'origin/source');

            assert.strictEqual(sourceAfter, sourceAfterCompeting);
            assert.notStrictEqual(sourceAfter, session.gitPins.sourceHeadSha);
            assert.strictEqual(
                await repo.pushRecorder.readAttemptCount(),
                pushAfterCompetingWriter,
                'stale-pin failure must not add another bare push attempt'
            );

            const stored = getSession(sessionId);

            assert.notStrictEqual(
                stored.publication?.publishState,
                LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    console.log(
        `\nLWC publish reconcile tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();