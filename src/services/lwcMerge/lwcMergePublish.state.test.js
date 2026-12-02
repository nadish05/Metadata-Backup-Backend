'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const { publishLwcMergeInRepo } = require('./lwcMergePublish.service');
const { revertLwcMergeInRepo, assertRevertEligible } = require('./lwcMergeRevertPublish.service');
const {
    assertPublishEligibility,
    assertPublishExecutionEligibility,
    assertRevertAdmissionEligibility,
    assertRevertExecutionEligibility
} = require('./lwcMergePublishIntegrity.service');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { SESSION_STATUS } = require('./lwcMergeSession.store');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const { generateOperationId } = require('./lwcMergePublishEvidence.util');
const {
    acquireSessionMutationGuard,
    releaseSessionMutationGuard
} = require('./lwcMergeSessionMutation.util');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 12;

async function createDisposableAuthorizedCloneFixture() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-state-fixture-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 10 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 10 * 1024 * 1024
    });
    await execFileAsync(
        'git',
        ['-C', clonePath, 'config', 'user.email', 'state-test@local'],
        { maxBuffer: 10 * 1024 * 1024 }
    );
    await execFileAsync(
        'git',
        ['-C', clonePath, 'config', 'user.name', 'LWC State Test'],
        { maxBuffer: 10 * 1024 * 1024 }
    );
    await execFileAsync(
        'git',
        ['-C', clonePath, 'config', 'core.autocrlf', 'false'],
        { maxBuffer: 10 * 1024 * 1024 }
    );

    bindDisposablePublishFixture(fixtureRoot);

    return {
        fixtureRoot,
        barePath,
        clonePath,
        async cleanup() {
            clearDisposablePublishFixture();
            await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
        }
    };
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

function buildMinimalSealedSession(overrides = {}) {
    const manifestBody = {
        lwcMergeSessionId: 'lwc_state_test',
        repository: {
            repoUrl: 'file://fixture',
            sourceBranch: 'source',
            destinationBranch: 'destination'
        },
        comparisonId: 'cmp',
        deploymentPlanId: 'plan',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        bundles: [
            {
                bundleIdentity: 'dash::bundle',
                bundleDirectory: 'force-app/main/default/lwc/customerDashboard',
                files: [
                    {
                        bundleRelativePath: 'customerDashboard.js',
                        relativePath:
                            'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                        proposedAction: 'MODIFY',
                        deleted: false,
                        finalGitMode: '100644',
                        finalArtifactSha256: 'c'.repeat(64),
                        finalArtifactByteLength: 1,
                        artifactId: 'art-1'
                    }
                ]
            }
        ]
    };

    const manifest = {
        ...manifestBody,
        integrityDigest: computeManifestDigest(manifestBody)
    };

    return {
        lwcMergeSessionId: 'lwc_state_test',
        status: SESSION_STATUS.SEALED,
        repoUrl: 'file://fixture',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        comparisonId: 'cmp',
        deploymentPlanId: 'plan',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        manifest,
        sealedArtifacts: new Map([['art-1', Buffer.from('x')]]),
        publication: null,
        ...overrides
    };
}

async function main() {
    clearDisposablePublishFixture();

    await runTest('execution eligibility allows owned PUBLISHING transition', () => {
        const operationId = generateOperationId('lwc_pub_op');
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishInProgress: true,
                publishOperationId: operationId
            }
        });

        assert.doesNotThrow(() =>
            assertPublishExecutionEligibility(session, {
                admittedOperationId: operationId
            })
        );
    });

    await runTest('direct engine invocation blocked during foreign PUBLISHING', async () => {
        const fixture = await createDisposableAuthorizedCloneFixture();

        try {
            const session = buildMinimalSealedSession({
                publication: {
                    publishState: LWC_PUBLISH_STATE.PUBLISHING,
                    publishInProgress: true,
                    publishOperationId: generateOperationId('lwc_pub_op')
                }
            });

            await assert.rejects(
                () =>
                    publishLwcMergeInRepo(session, {
                        repoPath: fixture.clonePath
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS
            );
        } finally {
            await fixture.cleanup();
        }
    });

    await runTest('admission eligibility rejects competing PUBLISHING state', () => {
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishOperationId: generateOperationId('lwc_pub_op')
            }
        });

        assert.throws(
            () => assertPublishEligibility(session, {}),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE
        );
    });

    await runTest('execution eligibility allows owned REVERTING transition', () => {
        const operationId = generateOperationId('lwc_rev_op');
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: 'd'.repeat(40),
                prePublishSourceHeadSha: 'a'.repeat(40),
                pathInventory: [],
                reconciliation: { currentPathsVerified: true, remoteMutationProven: true },
                revertState: LWC_REVERT_STATE.REVERTING,
                revertOperationId: operationId
            }
        });

        assert.doesNotThrow(() =>
            assertRevertExecutionEligibility(session, {
                admittedOperationId: operationId
            })
        );
    });

    await runTest('revert execution blocked during foreign REVERTING state', async () => {
        const fixture = await createDisposableAuthorizedCloneFixture();

        try {
            const session = buildMinimalSealedSession({
                publication: {
                    publishState: LWC_PUBLISH_STATE.PUBLISHED,
                    publishedCommitSha: 'd'.repeat(40),
                    prePublishSourceHeadSha: 'a'.repeat(40),
                    pathInventory: [],
                    reconciliation: {
                        currentPathsVerified: true,
                        remoteMutationProven: true
                    },
                    revertState: LWC_REVERT_STATE.REVERTING,
                    revertOperationId: generateOperationId('lwc_rev_op')
                }
            });

            await assert.rejects(
                () =>
                    revertLwcMergeInRepo(session, {
                        repoPath: fixture.clonePath
                    }),
                (error) => error.code === LWC_MERGE_ERROR.REVERT_IN_PROGRESS
            );
        } finally {
            await fixture.cleanup();
        }
    });

    await runTest('revert admission rejects publication in progress', () => {
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishInProgress: true,
                publishOperationId: generateOperationId('lwc_pub_op')
            }
        });

        assert.throws(
            () => assertRevertEligible(session),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS
        );
    });

    await runTest('publish admission blocks proven mutation without verified paths', () => {
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                reconciliation: {
                    currentPathsVerified: false,
                    remoteMutationProven: true
                }
            }
        });

        assert.throws(
            () => assertPublishEligibility(session, {}),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE
        );
    });

    await runTest('publish admission blocks uncertain publication outcome', () => {
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            }
        });

        assert.throws(
            () => assertPublishEligibility(session, {}),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE
        );
    });

    await runTest('revert execution blocks uncertain revert outcome', () => {
        const session = buildMinimalSealedSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: 'd'.repeat(40),
                prePublishSourceHeadSha: 'a'.repeat(40),
                pathInventory: [],
                revertState: LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
            }
        });

        assert.throws(
            () => assertRevertExecutionEligibility(session, {}),
            (error) => error.code === LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE
        );
    });

    await runTest('revert admission blocks uncertain revert before operation identity mutation', () => {
        const publication = {
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            publishedCommitSha: 'd'.repeat(40),
            prePublishSourceHeadSha: 'a'.repeat(40),
            publishOperationId: generateOperationId('lwc_pub_op'),
            revertState: LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN,
            revertOperationId: generateOperationId('lwc_rev_op'),
            revertAttemptEvidence: {
                operationId: generateOperationId('lwc_rev_op'),
                candidateCommitSha: 'e'.repeat(40)
            },
            pathInventory: []
        };
        publication.revertAttemptEvidence.operationId = publication.revertOperationId;

        const session = buildMinimalSealedSession({
            revision: 4,
            publication
        });

        assert.throws(
            () => assertRevertAdmissionEligibility(session),
            (error) => error.code === LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE
        );
    });

    await runTest('disposable authorization rejects origin remote outside fixture', async () => {
        const fixtureRoot = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-state-fixture-')
        );
        const foreignBare = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-state-foreign-')
        );
        const clonePath = path.join(fixtureRoot, 'clone');

        try {
            await execFileAsync('git', ['init', '--bare', foreignBare], {
                maxBuffer: 10 * 1024 * 1024
            });
            await execFileAsync('git', ['clone', foreignBare, clonePath], {
                maxBuffer: 10 * 1024 * 1024
            });

            bindDisposablePublishFixture(fixtureRoot);

            await assert.rejects(
                () =>
                    publishLwcMergeInRepo(buildMinimalSealedSession(), {
                        repoPath: clonePath
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
            );
        } finally {
            clearDisposablePublishFixture();
            await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
            await fs.promises.rm(foreignBare, { recursive: true, force: true });
        }
    });

    await runTest('session mutation guard rejects overlapping publication attempts', () => {
        const sessionId = 'lwc_merge_guard';

        acquireSessionMutationGuard(sessionId);

        assert.throws(
            () => acquireSessionMutationGuard(sessionId),
            (error) => error.code === LWC_MERGE_ERROR.MUTATION_IN_PROGRESS
        );

        releaseSessionMutationGuard(sessionId);
    });

    console.log(
        `\nLWC publish state tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();