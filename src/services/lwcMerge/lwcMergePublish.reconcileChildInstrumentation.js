'use strict';

const path = require('path');

/**
 * Test-only instrumentation installed in an isolated child process before any
 * production module captures destructured authorization utility references
 * (including resolveExecuteSourceBranchPush from Phase 6.2.2).
 *
 * @param {import('./lwcMergePublishAuth.util')} authUtil
 * @param {{
 *   failReconciliationFetchAfterPush?: boolean,
 *   failReconciliationFetchOnRevertPush?: boolean,
 *   rejectRevertPush?: boolean,
 *   throwTransportErrorAfterRevertPush?: boolean
 * }} options
 */
function installChildProcessInstrumentation(authUtil, options = {}) {
    const originalPush = authUtil.executeAuthorizedSourceBranchPush;
    const originalFetch = authUtil.fetchAuthorizedDisposableRemote;
    const originalResolve = authUtil.resolveExecuteSourceBranchPush;

    const failPublishFetch = Boolean(options.failReconciliationFetchAfterPush);
    const failRevertFetch = Boolean(options.failReconciliationFetchOnRevertPush);
    const rejectRevertPush = Boolean(options.rejectRevertPush);
    const throwTransportAfterRevertPush = Boolean(
        options.throwTransportErrorAfterRevertPush
    );

    let pendingReconcileFetchFail = false;
    let inRevertPhase = false;

    const metrics = {
        pushAttempts: 0,
        successfulPushes: 0,
        rejectedPushes: 0,
        publishPushAttempts: 0,
        revertPushAttempts: 0,
        authorizedFetchAttempts: 0,
        reconciliationFetchFailures: 0
    };

    function assertAuthorizedDisposableRepo(repoPath) {
        authUtil.assertLwcRepositoryWriteAuthorized({ repoPath });

        const snapshot = authUtil.getDisposableAuthorizationSnapshot();

        if (!snapshot?.verifiedRepositoryPath) {
            throw new Error(
                'Disposable authorization snapshot missing for instrumentation scope.'
            );
        }

        const resolvedRepo = path.resolve(repoPath);
        const verifiedRepo = path.resolve(snapshot.verifiedRepositoryPath);

        if (resolvedRepo !== verifiedRepo) {
            throw new Error(
                'Repository path does not match authorized disposable fixture identity.'
            );
        }
    }

    function enterRevertPhase() {
        inRevertPhase = true;
    }

    authUtil.executeAuthorizedSourceBranchPush = async function instrumentedPush(
        repoPath,
        sourceBranch
    ) {
        assertAuthorizedDisposableRepo(repoPath);
        metrics.pushAttempts += 1;

        if (inRevertPhase) {
            metrics.revertPushAttempts += 1;

            if (rejectRevertPush) {
                metrics.rejectedPushes += 1;
                throw new Error('Injected revert push rejection.');
            }
        } else {
            metrics.publishPushAttempts += 1;
        }

        try {
            const result = await originalPush.call(authUtil, repoPath, sourceBranch);
            metrics.successfulPushes += 1;

            if (!inRevertPhase && failPublishFetch) {
                pendingReconcileFetchFail = true;
            } else if (inRevertPhase && failRevertFetch) {
                pendingReconcileFetchFail = true;
            }

            if (inRevertPhase && throwTransportAfterRevertPush) {
                throw new Error('Injected post-revert-push transport fault.');
            }

            return result;
        } catch (error) {
            const transportFault = String(error.message || '').includes(
                'Injected post-revert-push transport fault.'
            );

            if (!transportFault) {
                metrics.rejectedPushes += 1;
            }

            throw error;
        }
    };

    authUtil.fetchAuthorizedDisposableRemote = async function instrumentedFetch(
        repoPath
    ) {
        assertAuthorizedDisposableRepo(repoPath);
        metrics.authorizedFetchAttempts += 1;

        if (pendingReconcileFetchFail) {
            pendingReconcileFetchFail = false;
            metrics.reconciliationFetchFailures += 1;
            throw new Error('Injected reconciliation fetch failure.');
        }

        return originalFetch.call(authUtil, repoPath);
    };

    /**
     * Phase 6.2.2 routes publication/revert through resolveExecuteSourceBranchPush,
     * whose disposable closure calls the module-local push function (not exports).
     * Rewrap the exported resolver so dependent modules that destructure it at load
     * time still invoke the instrumented disposable push export exactly once per attempt.
     */
    authUtil.resolveExecuteSourceBranchPush = function instrumentedResolveExecuteSourceBranchPush(
        session
    ) {
        if (authUtil.isDisposableGitAuthorizationActive()) {
            return async (repoPath, sourceBranch) =>
                authUtil.executeAuthorizedSourceBranchPush(repoPath, sourceBranch);
        }

        return originalResolve.call(authUtil, session);
    };

    return {
        metrics,
        enterRevertPhase,
        restore() {
            authUtil.resolveExecuteSourceBranchPush = originalResolve;
            authUtil.executeAuthorizedSourceBranchPush = originalPush;
            authUtil.fetchAuthorizedDisposableRemote = originalFetch;
        },
        verifyRestored() {
            return (
                authUtil.resolveExecuteSourceBranchPush === originalResolve &&
                authUtil.executeAuthorizedSourceBranchPush === originalPush &&
                authUtil.fetchAuthorizedDisposableRemote === originalFetch
            );
        }
    };
}

module.exports = {
    installChildProcessInstrumentation
};