'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
    GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
    runGitShellInRepo
} = require('./lwcMergeGitSubprocess.util');
const {
    assertOwnedDisposableFixtureRoot,
    removeOwnedDisposableFixtureRoot
} = require('./lwcMergeDisposableFixtureLifecycle.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    clearAllSessions,
    createSessionRecord,
    getSession,
    resetLimitsForTests,
    sessionHasActiveGitOperation,
    purgeExpiredSessions,
    SESSION_STATUS
} = require('./lwcMergeSession.store');
const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
const { resetGitMutationCoordinationForTests } = require('./lwcMergeGitMutationCoordination.util');
const {
    seedCustomerDashboardPublishRepo
} = require('./lwcMergePublish.integrationFixture');
const {
    advanceBareDestinationBranch,
    parseChildRunnerOutput
} = require('./lwcMergePublish.reconcileTestHarness');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 9;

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

async function main() {
    resetLimitsForTests();
    clearAllSessions();
    resetMutationGuardsForTests();
    resetGitMutationCoordinationForTests();

    await runTest('L-01: bounded git subprocess timeout is configured', () => {
        assert.ok(GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS > 0);
        assert.ok(GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS <= 600_000);
    });

    await runTest('L-02: git subprocess failure preserves safe error classification', async () => {
        const repo = await seedCustomerDashboardPublishRepo();

        try {
            await assert.rejects(
                () =>
                    runGitShellInRepo(repo.clonePath, 'rev-parse not-a-valid-ref', {
                        operation: 'invalid-ref-test'
                    }),
                (error) =>
                    error.code === LWC_MERGE_ERROR.PUBLISH_GIT_ERROR &&
                    error.details?.exitCode !== 0
            );
        } finally {
            await repo.cleanup();
        }
    });

    await runTest('L-03: owned fixture cleanup rejects non-temp paths', () => {
        assert.throws(
            () => assertOwnedDisposableFixtureRoot(__dirname),
            /outside OS temp directory/
        );
    });

    await runTest('L-04: owned fixture cleanup removes temp directory', async () => {
        const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lwc-life-'));

        assert.ok(fs.existsSync(root));
        await removeOwnedDisposableFixtureRoot(root);
        assert.ok(!fs.existsSync(root));
    });

    await runTest('L-05: worktree removed after destination advancement', async () => {
        const repo = await seedCustomerDashboardPublishRepo();
        const worktreePath = path.join(repo.fixtureRoot, 'destination-advance-wt');

        try {
            bindDisposablePublishFixture(repo.fixtureRoot);
            await advanceBareDestinationBranch(repo);
            assert.ok(!fs.existsSync(worktreePath));
        } finally {
            clearDisposablePublishFixture();
            await repo.cleanup();
        }
    });

    await runTest('L-06: active publish session is not purged on expiry sweep', () => {
        clearAllSessions();
        const record = createSessionRecord({
            repoUrl: 'file://fixture',
            sourceBranch: 'source',
            destinationBranch: 'destination',
            comparisonId: 'cmp',
            deploymentPlanId: 'plan',
            gitPins: {
                sourceHeadSha: 'a'.repeat(40),
                destinationHeadSha: 'b'.repeat(40)
            },
            status: SESSION_STATUS.SEALED,
            createdAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
            sealedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
            publication: {
                publishState: 'PUBLISHING',
                publishInProgress: true,
                publishOperationId: 'op-active'
            }
        });

        assert.strictEqual(sessionHasActiveGitOperation(record), true);

        purgeExpiredSessions(Date.now() + 10_000);
        const stored = getSession(record.lwcMergeSessionId);

        assert.ok(stored);
        assert.strictEqual(stored.publication?.publishOperationId, 'op-active');
    });

    await runTest('L-07: expired inactive session can still be purged', () => {
        clearAllSessions();
        const record = createSessionRecord({
            repoUrl: 'file://fixture',
            sourceBranch: 'source',
            destinationBranch: 'destination',
            comparisonId: 'cmp',
            deploymentPlanId: 'plan',
            gitPins: {
                sourceHeadSha: 'a'.repeat(40),
                destinationHeadSha: 'b'.repeat(40)
            },
            status: SESSION_STATUS.SEALED,
            createdAt: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
            sealedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
        });

        purgeExpiredSessions(Date.now() + 10_000);
        assert.strictEqual(getSession(record.lwcMergeSessionId), null);
    });

    await runTest('L-08: child runner output parser rejects malformed payloads', () => {
        assert.strictEqual(parseChildRunnerOutput('not-json-lines'), null);
        assert.deepStrictEqual(
            parseChildRunnerOutput('LWC_RECONCILE_CHILD_RESULT:{"scenarioId":"R-P05"}'),
            { scenarioId: 'R-P05' }
        );
    });

    await runTest(
        'L-09: push and fetch use bounded timeout ceiling configuration',
        () => {
            assert.ok(
                GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS >=
                    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS
            );
        }
    );

    console.log(
        `LWC publish lifecycle tests: ${passCount} passed, ${failCount} failed, ${REGISTERED_TEST_COUNT} registered.`
    );

    if (failCount > 0) {
        process.exit(1);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});