'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ALLOWED_SCENARIOS = new Set([
    'R-P05',
    'R-P07',
    'R-E09',
    'R-V05',
    'R-V06',
    'R-V07'
]);
const RESULT_MARKER = 'LWC_RECONCILE_CHILD_RESULT:';

/** @type {Record<string, unknown>|null} */
let lastAssertionDiagnostics = null;

const DEPENDENT_MODULE_IDS = [
    './lwcMergePublish.service',
    './lwcMergePublishGit.util',
    './lwcMergePublishReconcile.service',
    './lwcMergeSession.service',
    './lwcMergePublish.reconcileTestHarness'
];

function emitChildResult(payload) {
    process.stdout.write(`${RESULT_MARKER}${JSON.stringify(payload)}\n`);
}

function listPreloadedDependents() {
    return DEPENDENT_MODULE_IDS.filter((moduleId) => {
        try {
            const resolved = require.resolve(moduleId);
            return Boolean(require.cache[resolved]);
        } catch (error) {
            return false;
        }
    });
}

function publishBody(sessionId, authContext, getSession) {
    const session = getSession(sessionId);

    return {
        ...authContext(),
        expectedRevision: session.revision
    };
}

function assertMutationGuardReleased(sessionId, mutationUtil) {
    mutationUtil.acquireSessionMutationGuard(sessionId);
    mutationUtil.releaseSessionMutationGuard(sessionId);
}

function assertAuthorizedBareFixture(repo, authUtil) {
    authUtil.assertLwcRepositoryWriteAuthorized({ repoPath: repo.clonePath });

    const snapshot = authUtil.getDisposableAuthorizationSnapshot();

    assert.ok(
        snapshot,
        'Disposable authorization registration must exist after bind.'
    );
    assert.ok(
        snapshot.verifiedRepositoryPath,
        'verifiedRepositoryPath must be populated after repository-scoped authorization.'
    );
    assert.ok(
        snapshot.verifiedBareRemotePath,
        'verifiedBareRemotePath must be populated after repository-scoped authorization.'
    );

    assert.strictEqual(
        path.resolve(repo.clonePath),
        path.resolve(snapshot.verifiedRepositoryPath),
        'Verified repository identity must match the disposable clone path.'
    );
    assert.strictEqual(
        path.resolve(repo.barePath),
        path.resolve(snapshot.verifiedBareRemotePath),
        'Verified bare remote identity must match the disposable bare repository path.'
    );
}

async function readRemoteObservations(repo, authUtil, revParse, revParseBareRef) {
    assertAuthorizedBareFixture(repo, authUtil);

    return {
        bareSourceHead: await revParseBareRef(repo.barePath, 'source'),
        bareDestinationHead: await revParseBareRef(repo.barePath, 'destination'),
        localSourceTrackingRef: await revParse(repo.clonePath, 'origin/source'),
        localDestinationTrackingRef: await revParse(repo.clonePath, 'origin/destination')
    };
}

function recordAssertionDiagnostics(scenarioId, diagnostics) {
    lastAssertionDiagnostics = {
        scenarioId,
        ...diagnostics
    };
}

function attachDiagnosticsToError(error, scenarioId, extra = {}) {
    recordAssertionDiagnostics(scenarioId, {
        failedAssertion: error.message,
        assertionStack: String(error.stack || '')
            .split(/\r?\n/)
            .slice(0, 12)
            .join('\n'),
        ...extra
    });
    return error;
}

async function runScenarioRP05(ctx) {
    const scenarioId = 'R-P05';
    const {
        seedCustomerDashboardPublishRepo,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        revParse,
        revParseBareRef,
        authUtil,
        mutationUtil
    } = ctx;

    const repo = await seedCustomerDashboardPublishRepo();

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        const before = await readRemoteObservations(
            repo,
            authUtil,
            revParse,
            revParseBareRef
        );
        const originalSourcePin = session.gitPins.sourceHeadSha;
        const originalDestinationPin = session.gitPins.destinationHeadSha;

        let caughtCode = null;

        try {
            await assert.rejects(
                () =>
                    publishLwcMergeSession(
                        sessionId,
                        publishBody(sessionId, authContext, getSession)
                    ),
                (error) => {
                    caughtCode = error.code;
                    return error.code === LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN;
                }
            );

            assert.strictEqual(
                caughtCode,
                LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN,
                `${scenarioId}: publication must return PUBLISH_OUTCOME_UNKNOWN.`
            );
            assert.strictEqual(metrics.pushAttempts, 1, `${scenarioId}: pushAttempts`);
            assert.strictEqual(metrics.successfulPushes, 1, `${scenarioId}: successfulPushes`);
            assert.strictEqual(metrics.rejectedPushes, 0, `${scenarioId}: rejectedPushes`);
            assert.strictEqual(
                metrics.reconciliationFetchFailures,
                1,
                `${scenarioId}: reconciliationFetchFailures`
            );

            const after = await readRemoteObservations(
                repo,
                authUtil,
                revParse,
                revParseBareRef
            );
            const stored = getSession(sessionId);
            const candidateSha = stored.publication.attemptEvidence?.candidateCommitSha;
            const candidateParentSha =
                stored.publication.attemptEvidence?.candidateParentSha;

            recordAssertionDiagnostics(scenarioId, {
                originalSourcePin,
                originalDestinationPin,
                before,
                after,
                candidateSha,
                candidateParentSha,
                sessionPublicationState: stored.publication?.publishState,
                returnedErrorCode: caughtCode,
                counters: { ...metrics }
            });

            assert.notStrictEqual(
                after.bareSourceHead,
                originalSourcePin,
                `${scenarioId}: bare remote source HEAD must differ from immutable source pin after successful authorized push.`
            );
            assert.strictEqual(
                after.bareSourceHead,
                candidateSha,
                `${scenarioId}: bare remote source HEAD must equal candidate commit SHA from attempt evidence.`
            );
            assert.strictEqual(
                candidateParentSha,
                originalSourcePin,
                `${scenarioId}: candidate parent must equal immutable session source pin.`
            );
            assert.strictEqual(
                after.bareDestinationHead,
                before.bareDestinationHead,
                `${scenarioId}: bare remote destination HEAD must remain unchanged.`
            );
            assert.strictEqual(
                after.localSourceTrackingRef,
                before.localSourceTrackingRef,
                `${scenarioId}: local origin/source tracking ref expected to remain stale when reconciliation fetch injection fails after direct bare push.`
            );

            assert.strictEqual(
                stored.publication.publishState,
                LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            );
            assert.ok(stored.publication.attemptEvidence);
            assert.strictEqual(
                stored.publication.attemptEvidence.operationId,
                stored.publication.publishOperationId
            );
            assert.ok(candidateSha);
            assert.strictEqual(stored.gitPins.sourceHeadSha, session.gitPins.sourceHeadSha);
            assert.strictEqual(
                stored.gitPins.destinationHeadSha,
                session.gitPins.destinationHeadSha
            );

            assertMutationGuardReleased(sessionId, mutationUtil);

            return {
                counters: { ...metrics },
                errorCode: caughtCode,
                sessionState: stored.publication.publishState,
                candidateSha,
                operationIdMatch:
                    stored.publication.attemptEvidence.operationId ===
                    stored.publication.publishOperationId,
                remoteRefs: {
                    sourceAdvanced:
                        after.bareSourceHead !== originalSourcePin,
                    destinationUnchanged:
                        after.bareDestinationHead === before.bareDestinationHead,
                    bareSourceAfter: after.bareSourceHead,
                    bareDestAfter: after.bareDestinationHead,
                    localSourceTrackingUnchanged:
                        after.localSourceTrackingRef === before.localSourceTrackingRef,
                    localSourceTrackingAfter: after.localSourceTrackingRef
                },
                mutationGuardReleased: true
            };
        } catch (error) {
            throw attachDiagnosticsToError(error, scenarioId, {
                originalSourcePin,
                originalDestinationPin,
                before
            });
        }
    } finally {
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

async function runScenarioRP07(ctx) {
    const {
        seedCustomerDashboardPublishRepo,
        installBarePushRejectHook,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        revParse,
        revParseBareRef,
        authUtil,
        isAncestor,
        runGit
    } = ctx;

    const repo = await seedCustomerDashboardPublishRepo();
    const rejectHook = installBarePushRejectHook(repo.barePath);

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        const before = await readRemoteObservations(
            repo,
            authUtil,
            revParse,
            revParseBareRef
        );

        let caughtCode = null;

        await assert.rejects(
            () => publishLwcMergeSession(sessionId, publishBody(sessionId, authContext, getSession)),
            (error) => {
                caughtCode = error.code;
                return [
                    LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN,
                    LWC_MERGE_ERROR.PUBLISH_PUSH_REJECTED,
                    LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
                ].includes(error.code);
            }
        );

        assert.strictEqual(metrics.pushAttempts, 1);
        assert.strictEqual(metrics.successfulPushes, 0);
        assert.strictEqual(metrics.rejectedPushes, 1);

        const after = await readRemoteObservations(
            repo,
            authUtil,
            revParse,
            revParseBareRef
        );

        assert.strictEqual(
            after.bareSourceHead,
            before.bareSourceHead,
            'R-P07: bare remote source HEAD must remain unchanged after hook rejection.'
        );
        assert.strictEqual(
            after.bareDestinationHead,
            before.bareDestinationHead,
            'R-P07: bare remote destination HEAD must remain unchanged after hook rejection.'
        );
        assert.strictEqual(
            after.localSourceTrackingRef,
            before.localSourceTrackingRef,
            'R-P07: local source tracking ref expected unchanged when push is rejected.'
        );

        const stored = getSession(sessionId);
        const candidateSha = stored.publication?.attemptEvidence?.candidateCommitSha;

        assert.ok(candidateSha);
        const reachable = await isAncestor(
            repo.clonePath,
            candidateSha,
            after.bareSourceHead,
            runGit
        );

        assert.strictEqual(reachable, false);

        assert.ok(
            [
                LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN,
                LWC_PUBLISH_STATE.PUBLISH_FAILED
            ].includes(stored.publication.publishState)
        );

        return {
            counters: { ...metrics },
            errorCode: caughtCode,
            sessionState: stored.publication.publishState,
            pushRejectedObserved: metrics.rejectedPushes === 1,
            remoteRefs: {
                sourceUnchanged: after.bareSourceHead === before.bareSourceHead,
                destinationUnchanged:
                    after.bareDestinationHead === before.bareDestinationHead,
                bareSourceBefore: before.bareSourceHead,
                bareSourceAfter: after.bareSourceHead
            },
            candidateReachableFromRemoteHead: reachable
        };
    } finally {
        await rejectHook.remove();
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

async function runScenarioRV05(ctx) {
    const scenarioId = 'R-V05';
    const {
        seedCustomerDashboardPublishRepo,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        revertLwcMergePublication,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        LWC_REVERT_STATE,
        revParseBareRef,
        authUtil,
        mutationUtil,
        instrumentation
    } = ctx;

    const repo = await seedCustomerDashboardPublishRepo();

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        const before = await readRemoteObservations(
            repo,
            authUtil,
            ctx.revParse,
            revParseBareRef
        );
        await publishLwcMergeSession(sessionId, publishBody(sessionId, authContext, getSession));

        const afterPublish = getSession(sessionId);
        const publicationEvidence = JSON.parse(
            JSON.stringify(afterPublish.publication || {})
        );

        assert.strictEqual(
            afterPublish.publication.publishState,
            LWC_PUBLISH_STATE.PUBLISHED
        );
        assert.strictEqual(
            metrics.publishPushAttempts,
            1,
            `${scenarioId}: publication push attempts`
        );
        assert.strictEqual(
            metrics.reconciliationFetchFailures,
            0,
            `${scenarioId}: publication must not consume revert fetch fault`
        );

        instrumentation.enterRevertPhase();

        let caughtCode = null;

        await assert.rejects(
            () =>
                revertLwcMergePublication(
                    sessionId,
                    publishBody(sessionId, authContext, getSession)
                ),
            (error) => {
                caughtCode = error.code;
                return error.code === LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN;
            }
        );

        assert.strictEqual(metrics.revertPushAttempts, 1, `${scenarioId}: revertPushAttempts`);
        assert.strictEqual(metrics.successfulPushes, 2, `${scenarioId}: successfulPushes`);
        assert.strictEqual(
            metrics.reconciliationFetchFailures,
            1,
            `${scenarioId}: reconciliationFetchFailures`
        );

        const stored = getSession(sessionId);
        const revertCandidate = stored.publication.revertAttemptEvidence?.candidateCommitSha;
        const bareSourceAfter = await revParseBareRef(repo.barePath, 'source');

        assert.strictEqual(
            stored.publication.revertState,
            LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
        );
        assert.strictEqual(bareSourceAfter, revertCandidate);
        assert.strictEqual(
            await revParseBareRef(repo.barePath, 'destination'),
            before.bareDestinationHead
        );
        assert.strictEqual(
            stored.publication.publishedCommitSha,
            afterPublish.publication.publishedCommitSha
        );
        assert.ok(stored.publication.attemptEvidence);
        assert.ok(stored.publication.revertAttemptEvidence);
        assert.notStrictEqual(
            stored.publication.revertOperationId,
            stored.publication.publishOperationId
        );

        assertMutationGuardReleased(sessionId, mutationUtil);

        return {
            counters: { ...metrics },
            errorCode: caughtCode,
            revertState: stored.publication.revertState,
            publicationEvidencePreserved:
                stored.publication.publishedCommitSha ===
                publicationEvidence.publishedCommitSha,
            bareSourceEqualsRevertCandidate: bareSourceAfter === revertCandidate,
            destinationUnchanged:
                (await revParseBareRef(repo.barePath, 'destination')) ===
                before.bareDestinationHead,
            mutationGuardReleased: true
        };
    } finally {
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

async function runScenarioRV06(ctx) {
    const scenarioId = 'R-V06';
    const {
        seedCustomerDashboardPublishRepo,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        revertLwcMergePublication,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        LWC_REVERT_STATE,
        revParseBareRef,
        authUtil,
        instrumentation,
        installBarePushRejectHook
    } = ctx;

    const repo = await seedCustomerDashboardPublishRepo();

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        await publishLwcMergeSession(sessionId, publishBody(sessionId, authContext, getSession));

        const publishedSourceHead = await revParseBareRef(repo.barePath, 'source');

        assert.strictEqual(
            getSession(sessionId).publication.publishState,
            LWC_PUBLISH_STATE.PUBLISHED
        );

        const reject = installBarePushRejectHook(repo.barePath);
        instrumentation.enterRevertPhase();

        let caughtCode = null;

        try {
            await assert.rejects(
                () =>
                    revertLwcMergePublication(
                        sessionId,
                        publishBody(sessionId, authContext, getSession)
                    ),
                (error) => {
                    caughtCode = error.code;
                    return [
                        LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN,
                        LWC_MERGE_ERROR.REVERT_GIT_ERROR,
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR
                    ].includes(error.code);
                }
            );
        } finally {
            await reject.remove();
        }

        assert.strictEqual(metrics.revertPushAttempts, 1);
        assert.strictEqual(metrics.rejectedPushes, 1);
        assert.strictEqual(
            metrics.reconciliationFetchFailures,
            0,
            'push rejection should prevent successful push pairing with fetch-fail arm'
        );

        const afterSource = await revParseBareRef(repo.barePath, 'source');
        const stored = getSession(sessionId);

        assert.strictEqual(afterSource, publishedSourceHead);
        assert.ok(
            [
                LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN,
                LWC_REVERT_STATE.REVERT_FAILED
            ].includes(stored.publication.revertState)
        );
        assert.notStrictEqual(
            stored.publication.revertState,
            LWC_REVERT_STATE.REVERTED
        );
        assert.ok(stored.publication.revertAttemptEvidence);

        return {
            counters: { ...metrics },
            errorCode: caughtCode,
            pushRejectedObserved: metrics.rejectedPushes === 1,
            sourceUnchanged: afterSource === publishedSourceHead,
            conservativeOutcome: [
                LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN,
                LWC_REVERT_STATE.REVERT_FAILED
            ].includes(stored.publication.revertState)
        };
    } finally {
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

async function runScenarioRV07(ctx) {
    const scenarioId = 'R-V07';
    const {
        seedCustomerDashboardPublishRepo,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        revertLwcMergePublication,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        LWC_REVERT_STATE,
        revParseBareRef,
        authUtil,
        mutationUtil,
        instrumentation,
        runGit
    } = ctx;

    const { bindDisposablePublishFixture } = require('./lwcMergePublishTestHarness');
    const repo = await seedCustomerDashboardPublishRepo();

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        const before = await readRemoteObservations(
            repo,
            authUtil,
            ctx.revParse,
            revParseBareRef
        );

        await publishLwcMergeSession(sessionId, publishBody(sessionId, authContext, getSession));

        bindDisposablePublishFixture(repo.fixtureRoot);
        await authUtil.fetchAuthorizedDisposableRemote(repo.clonePath);

        instrumentation.enterRevertPhase();

        await assert.rejects(
            () =>
                revertLwcMergePublication(
                    sessionId,
                    publishBody(sessionId, authContext, getSession)
                ),
            (error) => error.code === LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN
        );

        const stored = getSession(sessionId);
        const revisionAfterUncertain = stored.revision;
        const originalRevertEvidence = JSON.parse(
            JSON.stringify(stored.publication.revertAttemptEvidence)
        );
        const originalPublicationEvidence = JSON.parse(
            JSON.stringify(stored.publication.attemptEvidence)
        );
        const originalPublicationReconciliation = JSON.parse(
            JSON.stringify(stored.publication.reconciliation || null)
        );
        const originalPublishOperationId = stored.publication.publishOperationId;
        const originalRevertOperationId = stored.publication.revertOperationId;
        const originalRevertEvidenceOperationId =
            stored.publication.revertAttemptEvidence?.operationId || null;
        const originalRevertCandidateSha =
            stored.publication.revertAttemptEvidence?.candidateCommitSha || null;

        assert.strictEqual(
            stored.publication.revertState,
            LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
        );
        assert.ok(originalRevertOperationId);
        assert.ok(originalRevertEvidenceOperationId);
        assert.strictEqual(
            stored.publication.revertOperationId,
            originalRevertEvidenceOperationId
        );

        const bareSourceAfterUncertain = await revParseBareRef(repo.barePath, 'source');
        assert.strictEqual(metrics.revertPushAttempts, 1);

        assertMutationGuardReleased(sessionId, mutationUtil);

        let retryCode = null;

        await assert.rejects(
            () =>
                revertLwcMergePublication(
                    sessionId,
                    publishBody(sessionId, authContext, getSession)
                ),
            (error) => {
                retryCode = error.code;
                return error.code === LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE;
            }
        );

        const pushAttemptsAfterRetry = metrics.revertPushAttempts;
        const storedAfterRetry = getSession(sessionId);
        const bareSourceAfterRetry = await revParseBareRef(repo.barePath, 'source');

        assert.strictEqual(
            retryCode,
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            `${scenarioId}: blind retry must fail at admission with REVERT_NOT_ELIGIBLE`
        );
        assert.strictEqual(pushAttemptsAfterRetry, 1);
        assert.strictEqual(storedAfterRetry.revision, revisionAfterUncertain);
        assert.strictEqual(storedAfterRetry.publication.revertState, LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN);
        assert.strictEqual(
            storedAfterRetry.publication.publishOperationId,
            originalPublishOperationId
        );
        assert.strictEqual(bareSourceAfterRetry, bareSourceAfterUncertain);
        assert.strictEqual(
            await revParseBareRef(repo.barePath, 'destination'),
            before.bareDestinationHead
        );
        assert.strictEqual(
            JSON.stringify(storedAfterRetry.publication.attemptEvidence),
            JSON.stringify(originalPublicationEvidence)
        );
        assert.strictEqual(
            JSON.stringify(storedAfterRetry.publication.reconciliation),
            JSON.stringify(originalPublicationReconciliation)
        );
        assert.strictEqual(
            JSON.stringify(storedAfterRetry.publication.revertAttemptEvidence),
            JSON.stringify(originalRevertEvidence)
        );
        assert.strictEqual(
            storedAfterRetry.publication.revertOperationId,
            originalRevertOperationId
        );
        assert.strictEqual(
            storedAfterRetry.publication.revertAttemptEvidence?.operationId,
            originalRevertEvidenceOperationId
        );
        assert.strictEqual(
            storedAfterRetry.publication.revertAttemptEvidence?.candidateCommitSha,
            originalRevertCandidateSha
        );
        assert.strictEqual(
            storedAfterRetry.publication.revertOperationId,
            storedAfterRetry.publication.revertAttemptEvidence?.operationId
        );

        return {
            counters: { ...metrics },
            blockedWithNotEligible: retryCode === LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            blockedBlindRetry:
                pushAttemptsAfterRetry === 1 &&
                retryCode === LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            pushAttemptsUnchangedOnRetry: pushAttemptsAfterRetry === 1,
            bareSourceUnchangedOnRetry: bareSourceAfterRetry === bareSourceAfterUncertain,
            revisionAfterUncertain,
            mutationGuardReleased: true
        };
    } finally {
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

async function runScenarioRE09(ctx) {
    const scenarioId = 'R-E09';
    const {
        seedCustomerDashboardPublishRepo,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        getSession,
        authContext,
        metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        revParse,
        revParseBareRef,
        authUtil,
        publicationBlocksBlindRetry,
        mutationUtil
    } = ctx;

    const repo = await seedCustomerDashboardPublishRepo();

    try {
        const { sessionId, session } = await sealCustomerDashboardChangedSession(repo);
        await assertFixtureBPreconditions(session, repo);

        const before = await readRemoteObservations(
            repo,
            authUtil,
            revParse,
            revParseBareRef
        );
        const originalSourcePin = session.gitPins.sourceHeadSha;

        try {
            await assert.rejects(
                () =>
                    publishLwcMergeSession(
                        sessionId,
                        publishBody(sessionId, authContext, getSession)
                    ),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN
            );

            assert.strictEqual(metrics.pushAttempts, 1, `${scenarioId}: initial pushAttempts`);
            assert.strictEqual(metrics.successfulPushes, 1, `${scenarioId}: successfulPushes`);
            assert.strictEqual(
                metrics.reconciliationFetchFailures,
                1,
                `${scenarioId}: reconciliationFetchFailures`
            );

            const afterFirst = await readRemoteObservations(
                repo,
                authUtil,
                revParse,
                revParseBareRef
            );

            assert.notStrictEqual(
                afterFirst.bareSourceHead,
                originalSourcePin,
                `${scenarioId}: bare remote source HEAD must advance beyond source pin after successful push.`
            );

            const stored = getSession(sessionId);
            const originalEvidence = stored.publication.attemptEvidence;
            const originalOperationId = stored.publication.publishOperationId;
            const originalCandidateSha = stored.publication.attemptEvidence?.candidateCommitSha;
            const revisionAfterUncertain = stored.revision;

            assert.strictEqual(
                stored.publication.publishState,
                LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            );
            assert.strictEqual(publicationBlocksBlindRetry(stored.publication), true);
            assert.ok(originalEvidence);

            assertMutationGuardReleased(sessionId, mutationUtil);

            let retryCode = null;

            await assert.rejects(
                () =>
                    publishLwcMergeSession(
                        sessionId,
                        publishBody(sessionId, authContext, getSession)
                    ),
                (error) => {
                    retryCode = error.code;
                    return error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE;
                }
            );

            assert.strictEqual(
                retryCode,
                LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
                `${scenarioId}: blind retry must fail with PUBLISH_NOT_ELIGIBLE, not stale revision.`
            );

            const pushAttemptsAfterRetry = metrics.pushAttempts;
            const afterRetry = await readRemoteObservations(
                repo,
                authUtil,
                revParse,
                revParseBareRef
            );
            const storedAfterRetry = getSession(sessionId);

            recordAssertionDiagnostics(scenarioId, {
                originalSourcePin,
                before,
                afterFirst,
                afterRetry,
                candidateSha: originalCandidateSha,
                sessionPublicationState: stored.publication.publishState,
                retryErrorCode: retryCode,
                revisionAfterUncertain,
                counters: { ...metrics }
            });

            assert.strictEqual(pushAttemptsAfterRetry, 1, `${scenarioId}: retry pushAttempts`);
            assert.strictEqual(
                afterRetry.bareSourceHead,
                afterFirst.bareSourceHead,
                `${scenarioId}: bare remote source HEAD must remain unchanged during retry.`
            );
            assert.strictEqual(
                afterRetry.bareDestinationHead,
                afterFirst.bareDestinationHead,
                `${scenarioId}: bare remote destination HEAD must remain unchanged during retry.`
            );
            assert.strictEqual(
                afterRetry.localSourceTrackingRef,
                before.localSourceTrackingRef,
                `${scenarioId}: local tracking ref remains stale after failed reconciliation fetch.`
            );
            assert.strictEqual(
                storedAfterRetry.publication.attemptEvidence.operationId,
                originalOperationId
            );
            assert.strictEqual(
                storedAfterRetry.publication.attemptEvidence.candidateCommitSha,
                originalCandidateSha
            );

            return {
                counters: { ...metrics },
                errorCode: LWC_MERGE_ERROR.PUBLISH_OUTCOME_UNKNOWN,
                sessionState: stored.publication.publishState,
                candidateSha: originalCandidateSha,
                operationIdMatch:
                    storedAfterRetry.publication.attemptEvidence.operationId ===
                    storedAfterRetry.publication.publishOperationId,
                mutationGuardReleased: true,
                revisionAfterUncertain,
                retryVerification: {
                    blockedWithNotEligible: retryCode === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
                    pushAttemptsUnchangedOnRetry: pushAttemptsAfterRetry === 1,
                    bareSourceUnchangedOnRetry:
                        afterRetry.bareSourceHead === afterFirst.bareSourceHead,
                    bareDestinationUnchangedOnRetry:
                        afterRetry.bareDestinationHead === afterFirst.bareDestinationHead
                },
                remoteRefs: {
                    sourceAdvanced:
                        afterFirst.bareSourceHead !== originalSourcePin,
                    bareSourceAfterFirst: afterFirst.bareSourceHead,
                    bareSourceAfterRetry: afterRetry.bareSourceHead
                }
            };
        } catch (error) {
            throw attachDiagnosticsToError(error, scenarioId, {
                originalSourcePin,
                before
            });
        }
    } finally {
        ctx.clearAllSessions();
        await repo.cleanup();
        ctx.recordFixtureCleanup(!fs.existsSync(repo.fixtureRoot));
    }
}

function performMandatoryCleanup({
    instrumentation,
    authUtil,
    cleanupVerification,
    resetMutationGuardsForTests,
    clearAllSessions,
    clearDisposablePublishFixture
}) {
    const cleanupDiagnostics = [];

    if (instrumentation) {
        try {
            instrumentation.restore();
            cleanupVerification.authExportsRestored =
                instrumentation.verifyRestored();

            if (!cleanupVerification.authExportsRestored) {
                cleanupDiagnostics.push({
                    step: 'authExportsRestored',
                    message:
                        'Authorization export references did not match originals after restore().'
                });
            }
        } catch (error) {
            cleanupVerification.authExportsRestored = false;
            cleanupDiagnostics.push({
                step: 'authExportsRestored',
                message: error.message
            });
        }
    }

    try {
        resetMutationGuardsForTests();
        clearAllSessions();
        clearDisposablePublishFixture();
        cleanupVerification.disposableAuthorizationCleared =
            authUtil.getDisposableAuthorizationSnapshot() === null;

        if (!cleanupVerification.disposableAuthorizationCleared) {
            cleanupDiagnostics.push({
                step: 'disposableAuthorizationCleared',
                message:
                    'Disposable authorization snapshot was not null after reset.'
            });
        }
    } catch (error) {
        cleanupVerification.disposableAuthorizationCleared = false;
        cleanupDiagnostics.push({
            step: 'disposableAuthorizationCleared',
            message: error.message
        });
    }

    if (!cleanupVerification.fixtureDirectoryRemoved) {
        cleanupDiagnostics.push({
            step: 'fixtureDirectoryRemoved',
            message:
                'Verified disposable fixture directory still exists after scenario cleanup.'
        });
    }

    const cleanupVerified =
        cleanupVerification.authExportsRestored &&
        cleanupVerification.disposableAuthorizationCleared &&
        cleanupVerification.fixtureDirectoryRemoved;

    return { cleanupVerified, cleanupDiagnostics };
}

async function main() {
    const scenarioId = process.argv[2];

    if (!ALLOWED_SCENARIOS.has(scenarioId)) {
        emitChildResult({
            scenarioId: scenarioId || null,
            success: false,
            scenarioPassed: false,
            cleanupAttempted: false,
            cleanupVerified: false,
            failureReason: 'INVALID_SCENARIO_ID'
        });
        process.exitCode = 1;
        return;
    }

    const preloaded = listPreloadedDependents();

    if (preloaded.length > 0) {
        emitChildResult({
            scenarioId,
            success: false,
            scenarioPassed: false,
            cleanupAttempted: false,
            cleanupVerified: false,
            failureReason: 'DEPENDENTS_PRELOADED',
            preloadedModules: preloaded
        });
        process.exitCode = 1;
        return;
    }

    const authUtil = require('./lwcMergePublishAuth.util');
    const {
        installChildProcessInstrumentation
    } = require('./lwcMergePublish.reconcileChildInstrumentation');

    const failReconciliation =
        scenarioId === 'R-P05' || scenarioId === 'R-E09';
    const failRevertReconciliation = scenarioId === 'R-V05' || scenarioId === 'R-V07';
    const instrumentation = installChildProcessInstrumentation(authUtil, {
        failReconciliationFetchAfterPush: failReconciliation,
        failReconciliationFetchOnRevertPush: failRevertReconciliation,
        rejectRevertPush: false
    });

    const {
        clearAllSessions,
        resetLimitsForTests,
        getSession
    } = require('./lwcMergeSession.store');
    const {
        resetLwcMergeRepositoryAccessForTests
    } = require('./lwcMergeSessionGit.util');
    const {
        resetResolveOrgIdentityForTests,
        setResolveOrgIdentityForTests
    } = require('./lwcMergeAuth.util');
    const { resetDisposableRepositoryWriteAuthorization } = require('./lwcMergePublishAuth.util');
    const { clearDisposablePublishFixture } = require('./lwcMergePublishTestHarness');
    const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
    const {
        publishLwcMergeSession,
        revertLwcMergePublication
    } = require('./lwcMergeSession.service');
    const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
    const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
    const {
        publicationBlocksBlindRetry
    } = require('./lwcMergePublishEvidence.util');
    const { runGit, isAncestor } = require('./lwcMergePublishGit.util');
    const {
        seedCustomerDashboardPublishRepo,
        installBarePushRejectHook,
        revParse,
        revParseBareRef
    } = require('./lwcMergePublish.integrationFixture');
    const {
        authContext,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions
    } = require('./lwcMergePublish.reconcileTestHarness');
    const mutationUtil = require('./lwcMergeSessionMutation.util');

    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    resetLwcMergeRepositoryAccessForTests();
    resetDisposableRepositoryWriteAuthorization();
    clearDisposablePublishFixture();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    const cleanupVerification = {
        authExportsRestored: false,
        disposableAuthorizationCleared: false,
        fixtureDirectoryRemoved: false
    };

    const originalSeed = seedCustomerDashboardPublishRepo;

    const ctx = {
        seedCustomerDashboardPublishRepo: async () => {
            const repo = await originalSeed();

            activeFixtureRoot = repo.fixtureRoot;
            return repo;
        },
        installBarePushRejectHook,
        sealCustomerDashboardChangedSession,
        assertFixtureBPreconditions,
        publishLwcMergeSession,
        getSession,
        authContext,
        metrics: instrumentation.metrics,
        LWC_MERGE_ERROR,
        LWC_PUBLISH_STATE,
        LWC_REVERT_STATE,
        revParse,
        revParseBareRef,
        authUtil,
        publicationBlocksBlindRetry,
        mutationUtil,
        isAncestor,
        runGit,
        instrumentation,
        revertLwcMergePublication,
        clearAllSessions,
        recordFixtureCleanup(removed) {
            cleanupVerification.fixtureDirectoryRemoved = Boolean(removed);
        }
    };

    let scenarioPassed = false;
    let scenarioPayload = null;
    let scenarioFailureReason = null;
    let activeFixtureRoot = null;

    try {
        if (scenarioId === 'R-P05') {
            scenarioPayload = await runScenarioRP05(ctx);
        } else if (scenarioId === 'R-P07') {
            scenarioPayload = await runScenarioRP07(ctx);
        } else if (scenarioId === 'R-E09') {
            scenarioPayload = await runScenarioRE09(ctx);
        } else if (scenarioId === 'R-V05') {
            scenarioPayload = await runScenarioRV05(ctx);
        } else if (scenarioId === 'R-V06') {
            scenarioPayload = await runScenarioRV06(ctx);
        } else {
            scenarioPayload = await runScenarioRV07(ctx);
        }

        scenarioPassed = true;
    } catch (error) {
        scenarioFailureReason = error.message;
    }

    const { cleanupVerified, cleanupDiagnostics } = performMandatoryCleanup({
        instrumentation,
        authUtil,
        cleanupVerification,
        resetMutationGuardsForTests,
        clearAllSessions,
        clearDisposablePublishFixture
    });

    const success = scenarioPassed && cleanupVerified;

    const finalResult = {
        scenarioId,
        success,
        scenarioPassed,
        fixtureRoot: activeFixtureRoot,
        fixtureCleanupVerified: cleanupVerification.fixtureDirectoryRemoved,
        cleanupAttempted: true,
        cleanupVerified,
        instrumentationBeforeDependents: true,
        dependentsNotPreloaded: true,
        cleanupResult: { ...cleanupVerification },
        ...(scenarioPassed ? scenarioPayload : {}),
        ...(scenarioFailureReason
            ? {
                  failureReason: scenarioFailureReason,
                  assertionDiagnostics: lastAssertionDiagnostics,
                  counters: { ...instrumentation.metrics }
              }
            : {}),
        ...(cleanupDiagnostics.length > 0 ? { cleanupDiagnostics } : {})
    };

    emitChildResult(finalResult);
    process.exitCode = success ? 0 : 1;
}

main().catch((error) => {
    emitChildResult({
        scenarioId: process.argv[2] || null,
        success: false,
        scenarioPassed: false,
        cleanupAttempted: false,
        cleanupVerified: false,
        failureReason: error.message
    });
    process.exitCode = 1;
});