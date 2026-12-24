'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');

const mergeRoutes = require('../../routes/merge.routes');
const {
    buildApexPublicationRecovery,
    APEX_RECOVERY_OUTCOME,
    appendApexOperation,
    generateApexOperationId,
    normalizePublicationEvidenceForRecovery,
    buildVerifiedPublicationOperationFromEnvelope
} = require('./apexMergePublicationRecovery.service');
const { MERGE_ERROR } = require('./apexMerge.errors');
const {
    clearAllSessions,
    createSessionRecord,
    getSession,
    updateSession
} = require('./mergeSession.store');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { getMergeSession, readAuthorizedMergeSession } = require('./mergeSession.service');

let passCount = 0;
let failCount = 0;
let server;
let baseUrl;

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

function requestJson(method, routePath, body = {}) {
    const payload = JSON.stringify(body);

    return new Promise((resolve, reject) => {
        const req = http.request(
            `${baseUrl}${routePath}`,
            {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                }
            },
            (res) => {
                let data = '';
                res.on('data', (chunk) => {
                    data += chunk;
                });
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        body: data ? JSON.parse(data) : {}
                    });
                });
            }
        );

        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');
    clearAllSessions();

    const app = express();
    app.use(express.json());
    app.use('/api/merge', mergeRoutes);
    server = app.listen(0);
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}/api/merge`;

    const op1 = {
        backendOperationId: generateApexOperationId('apex_pub_op'),
        salesforceIntentId: 'sf_pub_1',
        operationType: 'PUBLISH',
        operationAttempt: 1,
        metadataNames: ['Foo'],
        state: 'CONFIRMED',
        publishedCommitSha: 'c'.repeat(40),
        clsSha256ByClass: { Foo: 'd'.repeat(64) }
    };
    const op2 = {
        backendOperationId: generateApexOperationId('apex_pub_op'),
        salesforceIntentId: 'sf_pub_2',
        operationType: 'PUBLISH',
        operationAttempt: 2,
        metadataNames: ['Bar'],
        state: 'UNCERTAIN'
    };

    let operations = [];
    operations = appendApexOperation({ publishOperations: operations }, op1);
    operations = appendApexOperation({ publishOperations: operations }, op2);

    const session = createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        ownerVerifiedOrgId: '00DORG',
        salesforceIntentIndex: { sf_pub_1: op1.backendOperationId },
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        publish: {
            publishState: 'PUBLISHED',
            publishedCommitSha: 'c'.repeat(40),
            publishedClasses: [{ metadataName: 'Foo', filePath: 'classes/Foo.cls' }]
        },
        publishOperations: operations,
        classes: [
            {
                metadataName: 'Foo',
                filePath: 'classes/Foo.cls',
                conflictState: 'RESOLVED',
                artifacts: { cls: { content: 'class Foo {}' } }
            }
        ]
    });

    await runTest('27 multiple class operations remain identifiable', () => {
        const stored = getSession(session.mergeSessionId);
        const projection = buildApexPublicationRecovery(stored);
        assert.strictEqual(projection.operations.length, 2);
    });

    await runTest('28 later publication preserves earlier operation evidence', () => {
        const stored = getSession(session.mergeSessionId);
        const uncertain = stored.publishOperations.find(
            (entry) => entry.state === 'UNCERTAIN'
        );
        const confirmed = stored.publishOperations.find(
            (entry) => entry.state === 'CONFIRMED'
        );
        assert.ok(uncertain);
        assert.ok(confirmed);
    });

    await runTest('29 unknown earlier operation is not erased', () => {
        const stored = getSession(session.mergeSessionId);
        assert.strictEqual(stored.publishOperations[0].state, 'CONFIRMED');
        assert.strictEqual(stored.publishOperations[1].state, 'UNCERTAIN');
    });

    await runTest('30 partial publication distinguishable before seal', () => {
        const stored = getSession(session.mergeSessionId);
        const projection = buildApexPublicationRecovery(stored);
        assert.strictEqual(projection.sealed, false);
        assert.ok(projection.aggregatePublish.publishedClasses.length > 0);
    });

    await runTest('31 authorized POST read succeeds', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${session.mergeSessionId}/read`,
            authBody()
        );
        assert.strictEqual(response.status, 200);
        assert.ok(response.body.publicationRecovery);
    });

    await runTest('32 unauthorized POST read fails', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${session.mergeSessionId}/read`,
            { comparisonId: 'cmp-1', deploymentPlanId: 'plan-1' }
        );
        assert.strictEqual(response.status, 401);
    });

    await runTest('33 existing GET does not expose publicationRecovery', () => {
        const plain = getMergeSession(session.mergeSessionId);
        assert.strictEqual(plain.publicationRecovery, undefined);
    });

    await runTest('34 recovery read without verification does not publish', async () => {
        const before = getSession(session.mergeSessionId).publishOperations.length;
        await readAuthorizedMergeSession(session.mergeSessionId, authBody());
        const after = getSession(session.mergeSessionId).publishOperations.length;
        assert.strictEqual(before, after);
    });

    await runTest('36 normalize maps publishOperationId to backendOperationId', () => {
        const normalized = normalizePublicationEvidenceForRecovery({
            checkpoint: {
                classes: [{ metadataName: 'Foo' }],
                classMaterial: [{ metadataName: 'Foo', clsSha256: 'a'.repeat(64) }],
                publicationEvidence: {
                    publishOperationId: 'apex_norm_alias',
                    publishedCommitSha: 'b'.repeat(40)
                }
            }
        });

        assert.strictEqual(normalized.backendOperationId, 'apex_norm_alias');
        assert.strictEqual(normalized.salesforceIntentId, null);
        assert.deepStrictEqual(normalized.metadataNames, ['Foo']);
    });

    await runTest('37 normalize rejects conflicting operation identities', () => {
        try {
            normalizePublicationEvidenceForRecovery({
                publicationEvidence: {
                    publishOperationId: 'apex_a',
                    backendOperationId: 'apex_b',
                    publishedCommitSha: 'c'.repeat(40),
                    metadataNames: ['Foo'],
                    clsSha256ByClass: { Foo: 'a'.repeat(64) }
                }
            });
            assert.fail('expected conflict');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('38 normalize rejects contradictory publicationEvidence slices', () => {
        try {
            normalizePublicationEvidenceForRecovery({
                publicationEnvelope: {
                    backendOperationId: 'apex_same',
                    publishedCommitSha: 'd'.repeat(40),
                    metadataNames: ['Foo'],
                    clsSha256ByClass: { Foo: 'a'.repeat(64) }
                },
                checkpoint: {
                    publicationEvidence: {
                        publishOperationId: 'apex_same',
                        publishedCommitSha: 'e'.repeat(40),
                        metadataNames: ['Foo'],
                        clsSha256ByClass: { Foo: 'a'.repeat(64) }
                    }
                }
            });
            assert.fail('expected contradictory publishedCommitSha rejection');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('39 normalize requires backend operation identity', () => {
        try {
            normalizePublicationEvidenceForRecovery({
                checkpoint: {
                    publicationEvidence: {
                        publishedCommitSha: 'd'.repeat(40),
                        metadataNames: ['Foo'],
                        clsSha256ByClass: { Foo: 'a'.repeat(64) }
                    }
                }
            });
            assert.fail('expected missing backendOperationId');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('40 normalize prefers explicit digests over checkpoint classMaterial', () => {
        const normalized = normalizePublicationEvidenceForRecovery({
            checkpoint: {
                classes: [{ metadataName: 'Foo' }],
                classMaterial: [{ metadataName: 'Foo', clsSha256: 'b'.repeat(64) }],
                publicationEvidence: {
                    publishOperationId: 'apex_explicit_digest',
                    publishedCommitSha: 'c'.repeat(40),
                    metadataNames: ['Foo'],
                    clsSha256ByClass: { Foo: 'a'.repeat(64) }
                }
            }
        });

        assert.strictEqual(normalized.clsSha256ByClass.Foo, 'a'.repeat(64));
    });

    await runTest('41 intent-less verified operation builds null salesforceIntentId', () => {
        const operation = buildVerifiedPublicationOperationFromEnvelope({
            backendOperationId: 'apex_no_intent_op',
            publishedCommitSha: 'c'.repeat(40),
            metadataNames: ['Foo'],
            clsSha256ByClass: { Foo: 'a'.repeat(64) }
        });

        assert.strictEqual(operation.salesforceIntentId, null);
    });

    await runTest('35 in-progress verification avoids remote git observation', async () => {
        const inProgress = {
            ...op2,
            state: 'IN_PROGRESS'
        };
        updateSession(session.mergeSessionId, {
            publishOperations: [op1, inProgress]
        });
        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            recoveryVerification: {
                requested: true,
                target: 'PUBLISH',
                backendOperationId: inProgress.backendOperationId
            }
        });
        assert.strictEqual(
            response.recoveryVerificationResult.authoritativeTerminalResolution,
            false
        );
        assert.strictEqual(
            response.recoveryVerificationResult.remoteObservationPerformed,
            false
        );
    });

    server.close();

    console.log(
        `Apex publication recovery tests: ${passCount} passed, ${failCount} failed`
    );
}

main();