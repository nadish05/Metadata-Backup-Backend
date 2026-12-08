'use strict';

const assert = require('assert');

const {
    buildLwcPublicationRecovery,
    classifyLwcOutcome,
    RECOVERY_OUTCOME,
    assertExactRecoveryIdentity,
    resolveOperationContext,
    persistLwcVerificationSnapshot
} = require('./lwcMergePublicationRecovery.service');
const {
    extractOptionalSalesforceIntentId,
    registerSalesforceIntentAssociation
} = require('../merge/mergeSalesforceIntent.util');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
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
    getLwcMergeSession,
    publishLwcMergeSession
} = require('./lwcMergeSession.service');
const {
    resetMutationGuardsForTests
} = require('./lwcMergeSessionMutation.util');

let passCount = 0;
let failCount = 0;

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

function baseSession(overrides = {}) {
    return createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        ownerVerifiedOrgId: '00DORG',
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        status: 'SEALED',
        manifest: {
            lwcManifestId: 'lwc_manifest_test',
            integrityDigest: 'c'.repeat(64),
            bundles: []
        },
        ...overrides
    });
}

function authBody(extra = {}) {
    return {
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DORG',
        ...extra
    };
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');
    clearAllSessions();
    resetMutationGuardsForTests();

    await runTest('1 callers without salesforceIntentId remain compatible', () => {
        assert.strictEqual(
            extractOptionalSalesforceIntentId({}),
            null
        );
    });

    await runTest('2 valid intent association index registration', () => {
        const result = registerSalesforceIntentAssociation(
            {},
            'sf_intent_1',
            'lwc_pub_op_1'
        );
        assert.strictEqual(result.conflict, false);
        assert.strictEqual(result.index.sf_intent_1, 'lwc_pub_op_1');
    });

    await runTest('3 invalid intent input rejected', () => {
        assert.throws(
            () => extractOptionalSalesforceIntentId({ salesforceIntentId: '!!!' }),
            /format is invalid/
        );
    });

    await runTest('4 intent and backend operation mismatch detection', () => {
        const session = baseSession({
            salesforceIntentIndex: { sf_1: 'op_a' }
        });
        const operationContext = {
            operationType: 'PUBLISH',
            backendOperationId: 'op_b',
            salesforceIntentId: 'sf_1',
            operationAttempt: 1,
            publicationId: 'pub_1'
        };

        assert.throws(
            () =>
                assertExactRecoveryIdentity({
                    session,
                    operationContext,
                    verification: {
                        target: 'PUBLISH',
                        backendOperationId: 'op_b',
                        salesforceIntentId: 'sf_1'
                    }
                }),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH
        );
    });

    await runTest('5 incorrect operation type rejected', () => {
        const session = baseSession();
        const operationContext = resolveOperationContext(
            {
                publishOperationId: 'op_1',
                publishSalesforceIntentId: 'sf_1',
                publishOperationAttempt: 1,
                publishState: LWC_PUBLISH_STATE.PUBLISHING
            },
            'PUBLISH'
        );

        assert.throws(
            () =>
                assertExactRecoveryIdentity({
                    session,
                    operationContext,
                    verification: { target: 'REVERT', backendOperationId: 'op_1' }
                }),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_IDENTITY_MISMATCH
        );
    });

    await runTest('6 cross-plan correlation enforced on session read', async () => {
        const record = baseSession();
        await assert.rejects(
            () =>
                getLwcMergeSession(record.lwcMergeSessionId, {
                    ...authBody({ deploymentPlanId: 'other-plan' })
                }),
            (error) => error.code === LWC_MERGE_ERROR.CORRELATION_MISMATCH
        );
    });

    await runTest('7 unauthorized recovery read rejected', async () => {
        const record = baseSession();
        await assert.rejects(
            () =>
                getLwcMergeSession(record.lwcMergeSessionId, {
                    comparisonId: 'cmp-1',
                    deploymentPlanId: 'plan-1'
                }),
            (error) => error.code === LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED
        );
    });

    await runTest('8 cached publication projection present on read', async () => {
        const record = baseSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publicationId: 'pub_1',
                publishedCommitSha: 'd'.repeat(40),
                publishOperationId: 'lwc_pub_op_1',
                publishOperationAttempt: 1,
                freshRemoteVerification: true,
                verificationScope: 'fresh_remote_observation',
                reconciliation: { currentPathsVerified: true, remoteMutationProven: true },
                observedRemoteHeadSha: 'd'.repeat(40),
                changedPaths: ['x']
            }
        });

        const response = await getLwcMergeSession(
            record.lwcMergeSessionId,
            authBody()
        );

        assert.ok(response.publicationRecovery);
        assert.strictEqual(
            response.publicationRecovery.outcome.classification,
            RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
        );
    });

    await runTest('9 historical evidence is non-fresh in projection', async () => {
        const record = baseSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publicationId: 'pub_1',
                publishedCommitSha: 'd'.repeat(40),
                publishOperationId: 'lwc_pub_op_1',
                freshRemoteVerification: false,
                verificationScope: 'historical_stored_evidence',
                reconciliation: { currentPathsVerified: true, remoteMutationProven: true },
                observedRemoteHeadSha: 'd'.repeat(40)
            }
        });

        const projection = buildLwcPublicationRecovery(record);
        assert.strictEqual(projection.evidence.freshRemoteVerification, false);
        assert.strictEqual(projection.recovery.bindablePublicationEvidence, false);
    });

    await runTest('10 active mutation projection classification', () => {
        const record = baseSession({
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishOperationId: 'op_1',
                publishInProgress: true
            }
        });

        assert.strictEqual(
            classifyLwcOutcome(record.publication),
            RECOVERY_OUTCOME.IN_PROGRESS
        );
    });

    await runTest('11 unknown publication outcome classification', () => {
        const record = {
            publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
        };

        assert.strictEqual(
            classifyLwcOutcome(record),
            RECOVERY_OUTCOME.UNCERTAIN
        );
    });

    await runTest('12 NO_CHANGES confirmed no-mutation classification', () => {
        const record = {
            publishState: LWC_PUBLISH_STATE.NO_CHANGES,
            reconciliation: { currentPathsVerified: true }
        };

        assert.strictEqual(
            classifyLwcOutcome(record),
            RECOVERY_OUTCOME.CONFIRMED_NO_MUTATION
        );
    });

    await runTest('13 missing evidence remains NOT_ATTEMPTED not proof of no git', () => {
        const record = baseSession();
        const projection = buildLwcPublicationRecovery(record);
        assert.strictEqual(
            projection.outcome.classification,
            RECOVERY_OUTCOME.NOT_ATTEMPTED
        );
    });

    await runTest('14 missing session returns not found without no-mutation claim', async () => {
        await assert.rejects(
            () => getLwcMergeSession('lwc_merge_missing', authBody()),
            (error) => error.code === LWC_MERGE_ERROR.SESSION_NOT_FOUND
        );
    });

    await runTest('15 stale publish revision remains rejected', async () => {
        const record = baseSession({
            revision: 3,
            publication: {
                publishState: LWC_PUBLISH_STATE.NOT_PUBLISHED
            },
            sealedAt: new Date().toISOString()
        });

        await assert.rejects(
            () =>
                publishLwcMergeSession(record.lwcMergeSessionId, {
                    ...authBody(),
                    expectedRevision: 2
                }),
            (error) => error.code === LWC_MERGE_ERROR.STALE_REVISION
        );
    });

    await runTest('16 recovery projection does not claim plan admission known', async () => {
        const record = baseSession();
        const response = await getLwcMergeSession(
            record.lwcMergeSessionId,
            authBody()
        );
        assert.strictEqual(
            response.publicationRecovery.recovery.salesforcePlanAdmissionKnown,
            false
        );
    });

    await runTest('17 duplicate salesforce intent conflicts at admission', () => {
        const conflict = registerSalesforceIntentAssociation(
            { sf_dup: 'lwc_pub_op_existing' },
            'sf_dup',
            'lwc_pub_op_new'
        );
        assert.strictEqual(conflict.conflict, true);
    });

    await runTest('18 default read does not bump session revision', async () => {
        const record = baseSession({ revision: 2 });
        const before = getSession(record.lwcMergeSessionId).revision;
        await getLwcMergeSession(record.lwcMergeSessionId, authBody());
        const after = getSession(record.lwcMergeSessionId).revision;
        assert.strictEqual(before, after);
    });

    await runTest('19 snapshot persistence updates revision when bindable', () => {
        const record = baseSession({
            revision: 4,
            publication: {
                publicationId: 'pub_1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: 'd'.repeat(40),
                publishOperationId: 'lwc_pub_op_1',
                manifestDigest: 'c'.repeat(64),
                freshRemoteVerification: false,
                verificationScope: 'historical_stored_evidence',
                reconciliation: {
                    remoteMutationProven: true,
                    currentPathsVerified: true
                },
                observedRemoteHeadSha: 'd'.repeat(40),
                changedPaths: ['x'],
                pathInventory: [
                    {
                        relativePath: 'x',
                        deleted: false,
                        postPublishExists: true,
                        postPublishSha256: 'e'.repeat(64),
                        postPublishByteLength: 1,
                        postPublishGitMode: '100644'
                    }
                ]
            }
        });

        const preview = {
            publicationId: 'pub_1',
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            publishedCommitSha: 'd'.repeat(40),
            observedRemoteHeadSha: 'd'.repeat(40),
            manifestDigest: 'c'.repeat(64),
            currentPathsVerified: true,
            freshRemoteVerification: true,
            verificationScope: 'read_only_remote_observation',
            reconciliation: {
                remoteMutationProven: true,
                currentPathsVerified: true
            },
            changedPaths: ['x']
        };

        const updated = persistLwcVerificationSnapshot(
            record.lwcMergeSessionId,
            record,
            4,
            preview
        );

        assert.strictEqual(updated.revision, 5);
        assert.strictEqual(updated.publication.freshRemoteVerification, true);
    });

    await runTest('20 stale revision rejects snapshot persistence', () => {
        const record = baseSession({ revision: 3 });

        assert.throws(
            () =>
                persistLwcVerificationSnapshot(
                    record.lwcMergeSessionId,
                    record,
                    2,
                    {
                        publicationId: 'pub_1',
                        publishState: LWC_PUBLISH_STATE.PUBLISHED,
                        freshRemoteVerification: true,
                        reconciliation: {
                            remoteMutationProven: true,
                            currentPathsVerified: true
                        },
                        observedRemoteHeadSha: 'd'.repeat(40)
                    }
                ),
            (error) => error.code === LWC_MERGE_ERROR.STALE_REVISION
        );
    });

    console.log(
        `LWC publication recovery tests: ${passCount} passed, ${failCount} failed`
    );
}

main();