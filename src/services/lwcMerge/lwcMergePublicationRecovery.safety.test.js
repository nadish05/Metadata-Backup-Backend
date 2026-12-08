'use strict';

const assert = require('assert');

const {
    resolveLwcRecoveryOperation,
    buildLwcPublicationRecovery,
    RECOVERY_OUTCOME,
    persistLwcVerificationSnapshot
} = require('./lwcMergePublicationRecovery.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const destinationOrgIdentity = require('../deploymentOrgLock/destinationOrgIdentity.service');
const {
    verifyAuthoritativePublicationBinding,
    BINDING_ERROR,
    DeploymentLwcBindingError
} = require('../deploymentLwcValidationBinding.service');
const { APPROVED_LWC_MERGE_REPOSITORY_URL } = require('./lwcMergePublishAuth.util');
const { sealSession, SESSION_STATUS } = require('./lwcMergeSession.store');
const {
    clearAllSessions,
    createSessionRecord,
    getSession,
    updateSession
} = require('./lwcMergeSession.store');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');
const {
    acquireSessionMutationGuard,
    releaseSessionMutationGuard,
    resetMutationGuardsForTests
} = require('./lwcMergeSessionMutation.util');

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

function sessionBase(overrides = {}) {
    return {
        lwcMergeSessionId: 'lwc_merge_test',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        ownerVerifiedOrgId: '00DORG',
        salesforceIntentIndex: {},
        publication: null,
        revision: 2,
        manifest: { integrityDigest: 'f'.repeat(64), lwcManifestId: 'm1' },
        ...overrides
    };
}

async function main() {
    destinationOrgIdentity.resolveVerifiedDestinationOrgId = async ({
        requestedOrgId
    } = {}) => requestedOrgId || '00DORG';
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');
    clearAllSessions();
    resetMutationGuardsForTests();

    await run('intent-only lookup resolves via salesforceIntentIndex', () => {
        const session = sessionBase({
            salesforceIntentIndex: { sf_pub_1: 'lwc_pub_op_abc' },
            publication: {
                publishOperationId: 'lwc_pub_op_abc',
                publishSalesforceIntentId: 'sf_pub_1',
                publishOperationAttempt: 1,
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publicationId: 'pub_1'
            }
        });

        const op = resolveLwcRecoveryOperation(session, {
            target: 'PUBLISH',
            salesforceIntentId: 'sf_pub_1'
        });

        assert.strictEqual(op.backendOperationId, 'lwc_pub_op_abc');
    });

    await run('intent-only lookup fails when session active op diverged', () => {
        const session = sessionBase({
            salesforceIntentIndex: { sf_old: 'lwc_pub_op_old' },
            publication: {
                publishOperationId: 'lwc_pub_op_new',
                publishState: LWC_PUBLISH_STATE.PUBLISHING
            }
        });

        assert.throws(
            () =>
                resolveLwcRecoveryOperation(session, {
                    target: 'PUBLISH',
                    salesforceIntentId: 'sf_old'
                }),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND
        );
    });

    await run('publish operation id cannot satisfy REVERT target', () => {
        const session = sessionBase({
            publication: {
                publishOperationId: 'lwc_pub_op_abc',
                revertOperationId: 'lwc_rev_op_xyz',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERTED
            }
        });

        assert.throws(
            () =>
                resolveLwcRecoveryOperation(session, {
                    target: 'REVERT',
                    backendOperationId: 'lwc_pub_op_abc'
                }),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND
        );
    });

    await run('mutationRetryProhibited does not imply no mutation proof', () => {
        const session = sessionBase({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN,
                publishOperationId: 'op_1'
            }
        });

        const projection = buildLwcPublicationRecovery(session);
        assert.strictEqual(projection.recovery.mutationRetryProhibited, true);
        assert.strictEqual(projection.recovery.explicitNoRemoteMutationProven, false);
        assert.strictEqual(projection.outcome.classification, RECOVERY_OUTCOME.UNCERTAIN);
    });

    await run('NOT_ATTEMPTED is non-terminal for unknown dispatch', () => {
        const projection = buildLwcPublicationRecovery(sessionBase());
        assert.strictEqual(projection.outcome.classification, RECOVERY_OUTCOME.NOT_ATTEMPTED);
        assert.strictEqual(projection.recovery.explicitNoRemoteMutationProven, false);
        assert.strictEqual(projection.recovery.delayedDispatchFencingGuaranteed, false);
    });

    await run('FAILED_PROVEN_NO_MUTATION enables explicit no-mutation flag only', () => {
        const projection = buildLwcPublicationRecovery(
            sessionBase({
                publication: {
                    publishState: LWC_PUBLISH_STATE.PUBLISH_FAILED,
                    publishOperationId: 'op_1'
                }
            })
        );
        assert.strictEqual(
            projection.outcome.classification,
            RECOVERY_OUTCOME.FAILED_PROVEN_NO_MUTATION
        );
        assert.strictEqual(projection.recovery.explicitNoRemoteMutationProven, true);
    });

    await run('snapshot rejected during active mutation guard', () => {
        clearAllSessions();
        const record = createSessionRecord(
            sessionBase({
                publication: {
                    publicationId: 'pub_1',
                    publishState: LWC_PUBLISH_STATE.PUBLISHED,
                    publishOperationId: 'op_1',
                    freshRemoteVerification: false,
                    reconciliation: { currentPathsVerified: true },
                    observedRemoteHeadSha: 'a'.repeat(40)
                }
            })
        );

        acquireSessionMutationGuard(record.lwcMergeSessionId);

        assert.throws(
            () =>
                persistLwcVerificationSnapshot(
                    record.lwcMergeSessionId,
                    record,
                    record.revision,
                    {
                        publicationId: 'pub_1',
                        publishState: LWC_PUBLISH_STATE.PUBLISHED,
                        revertState: LWC_REVERT_STATE.NOT_REVERTED,
                        observedRemoteHeadSha: 'a'.repeat(40),
                        freshRemoteVerification: true,
                        reconciliation: {
                            remoteMutationProven: true,
                            currentPathsVerified: true
                        }
                    }
                ),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_SNAPSHOT_REJECTED
        );

        releaseSessionMutationGuard(record.lwcMergeSessionId);
    });

    await run('snapshot refresh passes actual binding verifier', async () => {
        clearAllSessions();
        const headSha = 'b'.repeat(40);
        const digest = 'c'.repeat(64);
        const manifest = {
            lwcManifestId: 'lwc_manifest_test',
            integrityDigest: digest,
            bundles: []
        };
        const created = createSessionRecord({
            comparisonId: 'cmp-1',
            deploymentPlanId: 'plan-1',
            ownerVerifiedOrgId: '00DORG',
            repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: 'a'.repeat(40),
                destinationHeadSha: 'd'.repeat(40)
            },
            publication: {
                publicationId: 'pub-bind-1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                manifestDigest: digest,
                publishedCommitSha: headSha,
                publishOperationId: 'lwc_pub_op_bind',
                freshRemoteVerification: false,
                verificationScope: 'historical_stored_evidence',
                reconciliation: {
                    remoteMutationProven: true,
                    currentPathsVerified: true
                },
                observedRemoteHeadSha: headSha,
                changedPaths: ['x']
            }
        });
        sealSession(created.lwcMergeSessionId, manifest, {});

        const preview = {
            publicationId: 'pub-bind-1',
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            manifestDigest: digest,
            publishedCommitSha: headSha,
            observedRemoteHeadSha: headSha,
            freshRemoteVerification: true,
            verificationScope: 'read_only_remote_observation',
            reconciliation: {
                remoteMutationProven: true,
                currentPathsVerified: true
            },
            changedPaths: ['x']
        };

        persistLwcVerificationSnapshot(
            created.lwcMergeSessionId,
            created,
            created.revision,
            preview
        );

        await verifyAuthoritativePublicationBinding({
            deploymentPackage: {
                comparisonId: 'cmp-1',
                deploymentPlanId: 'plan-1',
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                sourceCommitSha: headSha,
                lwcMergePublicationBinding: {
                    lwcMergeSessionId: created.lwcMergeSessionId,
                    lwcManifestId: 'lwc_manifest_test',
                    publicationId: 'pub-bind-1',
                    manifestDigest: digest,
                    lwcMergeBindingVersion: 3
                }
            },
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DORG'
        });
    });

    await run('historical non-fresh publication fails binding gate', async () => {
        clearAllSessions();
        const headSha = 'e'.repeat(40);
        const digest = 'f'.repeat(64);
        const histManifest = {
            lwcManifestId: 'lwc_manifest_hist',
            integrityDigest: digest,
            bundles: []
        };
        const created = createSessionRecord({
            comparisonId: 'cmp-1',
            deploymentPlanId: 'plan-1',
            ownerVerifiedOrgId: '00DORG',
            repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: 'a'.repeat(40),
                destinationHeadSha: 'd'.repeat(40)
            },
            publication: {
                publicationId: 'pub-hist',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                manifestDigest: digest,
                publishedCommitSha: headSha,
                freshRemoteVerification: false,
                reconciliation: { currentPathsVerified: true },
                observedRemoteHeadSha: headSha
            }
        });
        sealSession(created.lwcMergeSessionId, histManifest, {});

        await assert.rejects(
            () =>
                verifyAuthoritativePublicationBinding({
                    deploymentPackage: {
                        comparisonId: 'cmp-1',
                        deploymentPlanId: 'plan-1',
                        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                        sourceBranch: 'source',
                        destinationBranch: 'destination',
                        sourceCommitSha: headSha,
                        lwcMergePublicationBinding: {
                            lwcMergeSessionId: created.lwcMergeSessionId,
                            lwcManifestId: 'lwc_manifest_hist',
                            publicationId: 'pub-hist',
                            manifestDigest: digest,
                            lwcMergeBindingVersion: 3
                        }
                    },
                    refreshToken: 'rt',
                    instanceUrl: 'https://example.my.salesforce.com',
                    orgId: '00DORG'
                }),
            (error) => {
                assert.ok(error instanceof DeploymentLwcBindingError);
                return error.code === BINDING_ERROR.PUBLICATION_NOT_ELIGIBLE;
            }
        );
    });

    await run('NO_CHANGES recovery classification preserved', () => {
        const projection = buildLwcPublicationRecovery(
            sessionBase({
                publication: {
                    publishState: LWC_PUBLISH_STATE.NO_CHANGES,
                    reconciliation: { currentPathsVerified: true },
                    publicationId: 'pub_nc'
                }
            })
        );
        assert.strictEqual(
            projection.outcome.classification,
            RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION
        );
    });

    console.log(`LWC publication recovery safety tests: ${pass} passed, ${fail} failed`);
}

main();