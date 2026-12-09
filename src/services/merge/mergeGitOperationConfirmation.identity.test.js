'use strict';

const assert = require('assert');

const {
    performLwcReadOnlyVerification,
    resolveLwcRecoveryOperation,
    classifyLwcOutcome,
    RECOVERY_OUTCOME
} = require('../lwcMerge/lwcMergePublicationRecovery.service');
const {
    performApexReadOnlyVerification,
    findApexOperation
} = require('../apexMerge/apexMergePublicationRecovery.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');
const { LWC_MERGE_ERROR } = require('../lwcMerge/lwcMergeSession.errors');
const { MERGE_ERROR, ApexMergeError } = require('../apexMerge/apexMerge.errors');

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

async function main() {
    await run('LWC wrong backendOperationId rejected', async () => {
        const session = {
            lwcMergeSessionId: 's1',
            publication: {
                publishOperationId: 'lwc_pub_new',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: 'a'.repeat(40),
                observedRemoteHeadSha: 'a'.repeat(40),
                freshRemoteVerification: true,
                reconciliation: { currentPathsVerified: true },
                pathInventory: [{ relativePath: 'x', deleted: false }]
            }
        };

        await assert.rejects(
            () =>
                performLwcReadOnlyVerification(session, {
                    target: 'PUBLISH',
                    backendOperationId: 'lwc_pub_old'
                }),
            (error) => error.code === LWC_MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND
        );
    });

    await run('LWC publish then revert resolves distinct operation identities', async () => {
        const session = {
            lwcMergeSessionId: 's2',
            salesforceIntentIndex: {},
            publication: {
                publishOperationId: 'lwc_pub_1',
                revertOperationId: 'lwc_rev_1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERTED,
                publishedCommitSha: 'a'.repeat(40),
                revertCommitSha: 'b'.repeat(40),
                reconciliation: { currentPathsVerified: true },
                revertReconciliation: { currentPathsVerified: true },
                pathInventory: [{ relativePath: 'x', deleted: false }]
            }
        };

        const publishOp = resolveLwcRecoveryOperation(session, {
            target: 'PUBLISH',
            backendOperationId: 'lwc_pub_1'
        });
        assert.strictEqual(publishOp.operationType, 'PUBLISH');

        const revertOp = resolveLwcRecoveryOperation(session, {
            target: 'REVERT',
            backendOperationId: 'lwc_rev_1'
        });
        assert.strictEqual(revertOp.operationType, 'REVERT');
        assert.strictEqual(
            classifyLwcOutcome(session.publication),
            RECOVERY_OUTCOME.CONFIRMED_REVERT
        );
    });

    await run('LWC outcome unknown classifies UNCERTAIN not confirmed publication', async () => {
        const publication = {
            publishOperationId: 'lwc_pub_uncertain',
            publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            pathInventory: []
        };

        assert.strictEqual(classifyLwcOutcome(publication), RECOVERY_OUTCOME.UNCERTAIN);
    });

    await run('Apex multiple publishes without id picks latest attempt', async () => {
        const session = {
            mergeSessionId: 'merge_1',
            publishOperations: [
                {
                    backendOperationId: 'apex_pub_1',
                    operationType: 'PUBLISH',
                    operationAttempt: 1,
                    state: 'CONFIRMED',
                    publishedCommitSha: 'a'.repeat(40),
                    metadataNames: ['Foo']
                },
                {
                    backendOperationId: 'apex_pub_2',
                    operationType: 'PUBLISH',
                    operationAttempt: 2,
                    state: 'UNCERTAIN',
                    metadataNames: ['Bar']
                }
            ]
        };

        const op = findApexOperation(session, { target: 'PUBLISH' });
        assert.strictEqual(op.backendOperationId, 'apex_pub_2');

        const uncertain = await performApexReadOnlyVerification(session, {
            target: 'PUBLISH',
            backendOperationId: 'apex_pub_2'
        });
        assert.strictEqual(
            uncertain.recoveryVerificationResult.outcomeClassification,
            'UNCERTAIN'
        );
        assert.strictEqual(
            uncertain.recoveryVerificationResult.authoritativeTerminalResolution,
            false
        );
    });

    await run('Apex mismatched backendOperationId throws', async () => {
        const session = {
            mergeSessionId: 'merge_2',
            publishOperations: [
                {
                    backendOperationId: 'apex_pub_only',
                    operationType: 'PUBLISH',
                    operationAttempt: 1,
                    state: 'CONFIRMED',
                    publishedCommitSha: 'c'.repeat(40),
                    metadataNames: ['Z']
                }
            ]
        };

        await assert.rejects(
            () =>
                performApexReadOnlyVerification(session, {
                    target: 'PUBLISH',
                    backendOperationId: 'apex_pub_other'
                }),
            (error) => error instanceof ApexMergeError && error.code === MERGE_ERROR.RECOVERY_OPERATION_NOT_FOUND
        );
    });

    console.log(
        `merge git operation confirmation identity tests: ${pass} passed, ${fail} failed`
    );
}

main();