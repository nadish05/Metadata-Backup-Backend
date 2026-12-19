'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);

const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    buildLwcGitWorkspaceStatus,
    buildApexGitWorkspaceStatus
} = require('../merge/mergeGitWorkspaceStatus.util');
const { toPublicLwcMergeSession } = require('./lwcMergePublic.util');
const {
    resolveImmutableSourceCommit
} = require('../deploymentWorkspace.service');
const { buildLwcPublicationRecovery } = require('./lwcMergePublicationRecovery.service');
const { SESSION_STATUS } = require('./lwcMergeSession.store');

const PUB_SHA = '251d55c01b9427773b845e54cea6c9f95e09ca6f';
const REVERT_HEAD = 'bb54c063eb34c3cde0bd7b0cff3d0540fe8e7992';

let pass = 0;
let fail = 0;

function run(name, fn) {
    return Promise.resolve()
        .then(() => fn())
        .then(() => {
            pass += 1;
            console.log(`PASS: ${name}`);
        })
        .catch((error) => {
            fail += 1;
            console.error(`FAIL: ${name}`);
            console.error(error);
            process.exitCode = 1;
        });
}

function revertedPublication(overrides = {}) {
    return {
        publishState: LWC_PUBLISH_STATE.PUBLISHED,
        revertState: LWC_REVERT_STATE.REVERTED,
        publishedCommitSha: PUB_SHA,
        observedRemoteHeadSha: PUB_SHA,
        revertCommitSha: REVERT_HEAD,
        revertObservedRemoteHeadSha: REVERT_HEAD,
        revertFreshRemoteVerification: true,
        verificationScope: 'fresh_remote_observation',
        changedPaths: ['force-app/main/default/lwc/demo/demo.js'],
        reconciliation: {
            remoteMutationProven: true,
            currentPathsVerified: true,
            observedRemoteHeadSha: PUB_SHA
        },
        revertReconciliation: {
            remoteMutationProven: true,
            currentPathsVerified: true,
            observedRemoteHeadSha: REVERT_HEAD
        },
        revertCurrentPathsVerified: true,
        ...overrides
    };
}

async function initPinRepoSequence() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-revert-pin-'));
    await execFileAsync('git', ['init', '-b', 'Gym'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 't'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'payload.txt'), 'published\n');
    await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'publish'], { cwd: dir });
    const { stdout: pubOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: dir
    });
    const publicationSha = pubOut.trim();
    fs.writeFileSync(path.join(dir, 'payload.txt'), 'reverted\n');
    await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'revert'], { cwd: dir });
    const { stdout: revertOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: dir
    });
    const postRevertHead = revertOut.trim();
    await execFileAsync('git', ['update-ref', 'refs/remotes/origin/Gym', postRevertHead], {
        cwd: dir
    });
    return { dir, publicationSha, postRevertHead };
}

async function main() {
    await run('compensating revert workspace status uses post-revert HEAD', () => {
        const session = {
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            publication: revertedPublication()
        };
        const status = buildLwcGitWorkspaceStatus(session);
        assert.strictEqual(status.observedRemoteHeadSha, REVERT_HEAD);
        assert.strictEqual(status.publishedCommitSha, PUB_SHA);
        assert.strictEqual(status.remoteVerificationSucceeded, true);
        assert.strictEqual(status.historicalResponseOnly, false);
        assert.strictEqual(status.verificationScope, 'fresh_remote_observation');
    });

    await run('public session preserves publication HEAD and exposes revert HEAD', () => {
        const publicSession = toPublicLwcMergeSession({
            lwcMergeSessionId: 'lwc_merge_test',
            schemaVersion: 1,
            status: 'SEALED',
            revision: 2,
            comparisonId: 'cmp',
            deploymentPlanId: 'plan',
            repoUrl: 'https://github.com/example/repo.git',
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            gitPins: {},
            bundles: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            publication: revertedPublication()
        });
        const sanitized = publicSession.publication;
        assert.strictEqual(sanitized.observedRemoteHeadSha, PUB_SHA);
        assert.strictEqual(sanitized.revertObservedRemoteHeadSha, REVERT_HEAD);
        assert.strictEqual(sanitized.publishedCommitSha, PUB_SHA);
        assert.strictEqual(sanitized.freshRemoteVerification, true);
        assert.strictEqual(sanitized.revertFreshRemoteVerification, true);
    });

    await run('idempotent revert replay is historical only', () => {
        const session = {
            sourceBranch: 'Gym',
            publication: revertedPublication({
                revertFreshRemoteVerification: true,
                verificationScope: 'historical_stored_evidence',
                freshRemoteVerification: false
            })
        };
        const status = buildLwcGitWorkspaceStatus(session, { idempotent: true });
        assert.strictEqual(status.observedRemoteHeadSha, null);
        assert.strictEqual(status.remoteVerificationSucceeded, false);
        assert.strictEqual(status.historicalResponseOnly, true);
    });

    await run('no-git revert may share HEAD with publication observation', () => {
        const shared = 'a'.repeat(40);
        const status = buildLwcGitWorkspaceStatus({
            sourceBranch: 'Gym',
            publication: revertedPublication({
                publishedCommitSha: shared,
                observedRemoteHeadSha: shared,
                revertCommitSha: null,
                revertObservedRemoteHeadSha: shared,
                revertNoGitCommit: true
            })
        });
        assert.strictEqual(status.observedRemoteHeadSha, shared);
        assert.strictEqual(status.publishedCommitSha, shared);
        assert.strictEqual(status.remoteVerificationSucceeded, true);
    });

    await run('failed revert is non-authoritative', () => {
        const status = buildLwcGitWorkspaceStatus({
            sourceBranch: 'Gym',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERT_FAILED,
                publishedCommitSha: PUB_SHA,
                observedRemoteHeadSha: PUB_SHA,
                revertFreshRemoteVerification: false,
                verificationScope: 'post_attempt_reconciliation'
            }
        });
        assert.strictEqual(status.observedRemoteHeadSha, null);
        assert.strictEqual(status.remoteVerificationSucceeded, false);
        assert.strictEqual(status.historicalResponseOnly, true);
    });

    await run('uncertain revert is non-authoritative', () => {
        const status = buildLwcGitWorkspaceStatus({
            sourceBranch: 'Gym',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN,
                publishedCommitSha: PUB_SHA,
                revertFreshRemoteVerification: false
            }
        });
        assert.strictEqual(status.observedRemoteHeadSha, null);
        assert.strictEqual(status.remoteVerificationSucceeded, false);
    });

    await run('active publication status unchanged', () => {
        const status = buildLwcGitWorkspaceStatus({
            sourceBranch: 'Gym',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: PUB_SHA,
                observedRemoteHeadSha: PUB_SHA,
                freshRemoteVerification: true,
                verificationScope: 'fresh_remote_observation',
                reconciliation: {
                    remoteMutationProven: true,
                    currentPathsVerified: true
                },
                changedPaths: ['x']
            }
        });
        assert.strictEqual(status.observedRemoteHeadSha, PUB_SHA);
        assert.strictEqual(status.revertOutcome, LWC_REVERT_STATE.NOT_REVERTED);
        assert.strictEqual(status.remoteVerificationSucceeded, true);
    });

    await run('Apex revert workspace status contract unchanged', () => {
        const status = buildApexGitWorkspaceStatus({
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            publish: {
                publishState: 'PUBLISHED',
                publishedCommitSha: PUB_SHA
            },
            revert: {
                revertState: 'REVERTED',
                revertCommitSha: REVERT_HEAD,
                observedRemoteHeadSha: REVERT_HEAD,
                freshRemoteVerification: true,
                noGitCommit: false
            }
        });
        assert.strictEqual(status.observedRemoteHeadSha, REVERT_HEAD);
        assert.strictEqual(status.publishedCommitSha, PUB_SHA);
        assert.strictEqual(status.remoteVerificationSucceeded, true);
    });

    await run('REVERT recovery projection exposes revert observed HEAD', () => {
        const recovery = buildLwcPublicationRecovery({
            lwcMergeSessionId: 'lwc_merge_test',
            comparisonId: 'cmp',
            deploymentPlanId: 'plan',
            revision: 3,
            status: SESSION_STATUS.SEALED,
            publication: revertedPublication()
        });
        assert.strictEqual(recovery.outcome.observedRemoteHeadSha, REVERT_HEAD);
        assert.strictEqual(recovery.outcome.publishedCommitSha, PUB_SHA);
        assert.strictEqual(recovery.evidence.freshRemoteVerification, true);
    });

    await run('immutable workspace accepts verified post-revert HEAD', async () => {
        const { dir, publicationSha, postRevertHead } = await initPinRepoSequence();
        const resolved = await resolveImmutableSourceCommit(dir, 'Gym', postRevertHead);
        assert.strictEqual(resolved.toLowerCase(), postRevertHead.toLowerCase());
        await assert.rejects(
            () => resolveImmutableSourceCommit(dir, 'Gym', publicationSha),
            /does not match required commit/i
        );
        fs.rmSync(dir, { recursive: true, force: true });
    });

    console.log(`lwc revert evidence tests: ${pass} passed, ${fail} failed`);
}

main();