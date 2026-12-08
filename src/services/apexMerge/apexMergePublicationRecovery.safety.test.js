'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');

const mergeRoutes = require('../../routes/merge.routes');
const {
    findApexOperation,
    appendApexOperation,
    generateApexOperationId,
    MAX_APEX_OPERATIONS
} = require('./apexMergePublicationRecovery.service');
const {
    clearAllSessions,
    createSessionRecord
} = require('./mergeSession.store');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');

let pass = 0;
let fail = 0;
let server;
let baseUrl;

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
    baseUrl = `http://127.0.0.1:${server.address().port}/api/merge`;

  const legacy = createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        }
    });

    const owned = createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        ownerVerifiedOrgId: '00DORG',
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: legacy.gitPins,
        publishOperations: [
            {
                backendOperationId: 'apex_pub_op_index',
                salesforceIntentId: 'sf_apex_1',
                operationType: 'PUBLISH',
                operationAttempt: 1,
                metadataNames: ['Foo'],
                state: 'CONFIRMED'
            }
        ],
        salesforceIntentIndex: { sf_apex_1: 'apex_pub_op_index' }
    });

    await run('legacy Apex session recovery read fails closed', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${legacy.mergeSessionId}/read`,
            authBody()
        );
        assert.strictEqual(response.status, 403);
        assert.strictEqual(response.body.code, 'ARTIFACT_HANDOFF_NOT_AUTHORIZED');
    });

    await run('unrelated org rejected on authorized read', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${owned.mergeSessionId}/read`,
            authBody({ orgId: '00DOTHER' })
        );
        assert.strictEqual(response.status, 403);
    });

    await run('wrong comparison rejected', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${owned.mergeSessionId}/read`,
            authBody({ comparisonId: 'cmp-other' })
        );
        assert.strictEqual(response.status, 409);
    });

    await run('wrong plan rejected', async () => {
        const response = await requestJson(
            'POST',
            `/apex/sessions/${owned.mergeSessionId}/read`,
            authBody({ deploymentPlanId: 'plan-other' })
        );
        assert.strictEqual(response.status, 409);
    });

    await run('intent-only lookup uses salesforceIntentIndex', () => {
        const found = findApexOperation(owned, {
            target: 'PUBLISH',
            salesforceIntentId: 'sf_apex_1'
        });
        assert.strictEqual(found.backendOperationId, 'apex_pub_op_index');
    });

    await run('apex operation capacity rejects before silent eviction', () => {
        let operations = [];
        for (let i = 0; i < MAX_APEX_OPERATIONS; i++) {
            operations = appendApexOperation(
                { publishOperations: operations },
                {
                    backendOperationId: generateApexOperationId('apex_pub_op'),
                    operationType: 'PUBLISH',
                    operationAttempt: i + 1,
                    metadataNames: ['Foo'],
                    state: 'UNCERTAIN'
                }
            );
        }

        assert.throws(() =>
            appendApexOperation(
                { publishOperations: operations },
                {
                    backendOperationId: generateApexOperationId('apex_pub_op'),
                    operationType: 'PUBLISH',
                    operationAttempt: MAX_APEX_OPERATIONS + 1,
                    metadataNames: ['Foo'],
                    state: 'IN_PROGRESS'
                }
            )
        );
    });

    server.close();
    console.log(`Apex publication recovery safety tests: ${pass} passed, ${fail} failed`);
}

main();