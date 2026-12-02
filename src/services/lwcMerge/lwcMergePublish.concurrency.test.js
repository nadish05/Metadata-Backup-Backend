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
const {
    resetMutationGuardsForTests,
    releaseSessionMutationGuard
} = require('./lwcMergeSessionMutation.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { seedCustomerDashboardPublishRepo } = require('./lwcMergePublish.integrationFixture');
const {
    authContext,
    sealCustomerDashboardChangedSession,
    assertFixtureBPreconditions
} = require('./lwcMergePublish.reconcileTestHarness');
const {
    buildGitMutationCoordinationKey,
    acquireGitMutationCoordination,
    releaseGitMutationCoordination,
    resetGitMutationCoordinationForTests
} = require('./lwcMergeGitMutationCoordination.util');
const publishService = require('./lwcMergePublish.service');
const revertService = require('./lwcMergeRevertPublish.service');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 10;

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

function installEngineHold() {
    let releaseHold;
    const hold = new Promise((resolve) => {
        releaseHold = resolve;
    });

    const originalPublish = publishService.publishLwcMergeInRepo;
    const originalRevert = revertService.revertLwcMergeInRepo;

    publishService.publishLwcMergeInRepo = async (session, options) => {
        await hold;
        return originalPublish(session, options);
    };

    revertService.revertLwcMergeInRepo = async (session, options) => {
        await hold;
        return originalRevert(session, options);
    };

    return {
        release: releaseHold,
        restore() {
            publishService.publishLwcMergeInRepo = originalPublish;
            revertService.revertLwcMergeInRepo = originalRevert;
        }
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetGitMutationCoordinationForTests();
    resetResolveOrgIdentityForTests();
    resetLwcMergeRepositoryAccessForTests();
    clearDisposablePublishFixture();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest(
        'C-01: coordination key uses canonical bare path and source branch',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                bindDisposablePublishFixture(repo.fixtureRoot);
                setLwcMergeRepositoryAccessForTests({
                    mode: 'direct',
                    repoPath: repo.clonePath
                });

                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                assert.match(key, /::source$/);
                assert.ok(key.includes('remote.git'));
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-02: different bare repositories do not share coordination',
        async () => {
            const repoA = await seedCustomerDashboardPublishRepo();
            const repoB = await seedCustomerDashboardPublishRepo();

            try {
                bindDisposablePublishFixture(repoA.fixtureRoot);
                setLwcMergeRepositoryAccessForTests({
                    mode: 'direct',
                    repoPath: repoA.clonePath
                });

                const keyA = buildGitMutationCoordinationKey(
                    repoA.clonePath,
                    'source'
                );

                acquireGitMutationCoordination(keyA, 'sess-a');

                bindDisposablePublishFixture(repoB.fixtureRoot);
                setLwcMergeRepositoryAccessForTests({
                    mode: 'direct',
                    repoPath: repoB.clonePath
                });

                const keyB = buildGitMutationCoordinationKey(
                    repoB.clonePath,
                    'source'
                );

                assert.notStrictEqual(keyA, keyB);
                acquireGitMutationCoordination(keyB, 'sess-b');
                releaseGitMutationCoordination(keyB, 'sess-b');
                releaseGitMutationCoordination(keyA, 'sess-a');
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repoA.cleanup();
                await repoB.cleanup();
            }
        }
    );

    await runTest(
        'C-03: competing publication rejected before operation id minting',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionA } =
                    await sealCustomerDashboardChangedSession(repo);
                const { sessionId: sessionB } =
                    await sealCustomerDashboardChangedSession(repo);

                const revisionBefore = getSession(sessionB).revision;
                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                acquireGitMutationCoordination(key, sessionA);

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(sessionB, publishBody(sessionB)),
                    (error) => error.code === LWC_MERGE_ERROR.ORDERING_CONFLICT
                );

                const after = getSession(sessionB);

                assert.strictEqual(after.revision, revisionBefore);
                assert.strictEqual(after.publication?.publishOperationId, undefined);
                assert.strictEqual(
                    after.publication?.publishState || LWC_PUBLISH_STATE.NOT_PUBLISHED,
                    LWC_PUBLISH_STATE.NOT_PUBLISHED
                );

                releaseGitMutationCoordination(key, sessionA);
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-04: overlapping publication while engine holds coordination',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionA, session: sessionAObj } =
                    await sealCustomerDashboardChangedSession(repo);
                const { sessionId: sessionB } =
                    await sealCustomerDashboardChangedSession(repo);

                await assertFixtureBPreconditions(sessionAObj, repo);

                const hold = installEngineHold();
                const revisionBefore = getSession(sessionB).revision;

                const inFlight = publishLwcMergeSession(
                    sessionA,
                    publishBody(sessionA)
                );

                await new Promise((resolve) => setImmediate(resolve));

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(sessionB, publishBody(sessionB)),
                    (error) => error.code === LWC_MERGE_ERROR.ORDERING_CONFLICT
                );

                assert.strictEqual(getSession(sessionB).revision, revisionBefore);

                hold.release();
                const published = await inFlight;

                assert.strictEqual(
                    published.publication.publishState,
                    LWC_PUBLISH_STATE.PUBLISHED
                );
                hold.restore();
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-05: stale session rejected after another publication',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionA, session: sessionAObj } =
                    await sealCustomerDashboardChangedSession(repo);
                const { sessionId: sessionB } =
                    await sealCustomerDashboardChangedSession(repo);

                await assertFixtureBPreconditions(sessionAObj, repo);
                await publishLwcMergeSession(sessionA, publishBody(sessionA));

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(sessionB, publishBody(sessionB)),
                    (error) =>
                        error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
                );

                const sessionAAfter = getSession(sessionA);
                const sessionBAfter = getSession(sessionB);

                assert.strictEqual(
                    sessionAAfter.publication.publishState,
                    LWC_PUBLISH_STATE.PUBLISHED
                );
                assert.notStrictEqual(
                    sessionBAfter.publication?.publishState,
                    LWC_PUBLISH_STATE.PUBLISHED
                );
                assert.ok(!sessionBAfter.publication?.publishedCommitSha);
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-06: revert in flight blocks competing branch coordination',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionPublished } =
                    await sealCustomerDashboardChangedSession(repo);

                await publishLwcMergeSession(
                    sessionPublished,
                    publishBody(sessionPublished)
                );

                const hold = installEngineHold();
                const revertInFlight = revertLwcMergePublication(
                    sessionPublished,
                    publishBody(sessionPublished)
                );

                await new Promise((resolve) => setImmediate(resolve));

                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                assert.throws(
                    () => acquireGitMutationCoordination(key, 'foreign-session'),
                    (error) => error.code === LWC_MERGE_ERROR.ORDERING_CONFLICT
                );

                hold.release();
                const reverted = await revertInFlight;
                assert.strictEqual(
                    reverted.publication.revertState,
                    LWC_REVERT_STATE.REVERTED
                );
                hold.restore();
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-07: publication in flight blocks competing branch coordination',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionPublished } =
                    await sealCustomerDashboardChangedSession(repo);

                const hold = installEngineHold();
                const publishInFlight = publishLwcMergeSession(
                    sessionPublished,
                    publishBody(sessionPublished)
                );

                await new Promise((resolve) => setImmediate(resolve));

                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                assert.throws(
                    () => acquireGitMutationCoordination(key, 'foreign-session'),
                    (error) => error.code === LWC_MERGE_ERROR.ORDERING_CONFLICT
                );

                hold.release();
                await publishInFlight;
                hold.restore();
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-08: cross-session revert-versus-revert requires independent publishes (documented limitation)',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionA } =
                    await sealCustomerDashboardChangedSession(repo);
                const { sessionId: sessionB } =
                    await sealCustomerDashboardChangedSession(repo);

                await publishLwcMergeSession(sessionA, publishBody(sessionA));

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(sessionB, publishBody(sessionB)),
                    (error) =>
                        error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
                );
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-09: coordination released after successful publication',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId } =
                    await sealCustomerDashboardChangedSession(repo);
                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                await publishLwcMergeSession(sessionId, publishBody(sessionId));

                acquireGitMutationCoordination(key, 'release-check');
                releaseGitMutationCoordination(key, 'release-check');
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'C-10: coordination released after ordering conflict',
        async () => {
            const repo = await seedCustomerDashboardPublishRepo();

            try {
                const { sessionId: sessionA } =
                    await sealCustomerDashboardChangedSession(repo);
                const { sessionId: sessionB } =
                    await sealCustomerDashboardChangedSession(repo);

                const key = buildGitMutationCoordinationKey(
                    repo.clonePath,
                    'source'
                );

                acquireGitMutationCoordination(key, sessionA);

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(sessionB, publishBody(sessionB)),
                    (error) => error.code === LWC_MERGE_ERROR.ORDERING_CONFLICT
                );

                releaseGitMutationCoordination(key, sessionA);

                acquireGitMutationCoordination(key, sessionB);
                releaseGitMutationCoordination(key, sessionB);
            } finally {
                clearAllSessions();
                clearDisposablePublishFixture();
                await repo.cleanup();
            }
        }
    );

    releaseSessionMutationGuard('');
    console.log(
        `LWC publish concurrency tests: ${passCount} passed, ${failCount} failed, ${REGISTERED_TEST_COUNT} registered.`
    );

    if (failCount > 0) {
        process.exit(1);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});