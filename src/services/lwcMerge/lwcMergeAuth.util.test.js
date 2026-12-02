'use strict';

const assert = require('assert');
const {
    verifyAuthenticatedOwner,
    requireMandatoryCorrelation,
    assertSessionOwnerBinding,
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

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

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest('missing OAuth credentials fail closed', async () => {
        await assert.rejects(
            () =>
                verifyAuthenticatedOwner({
                    comparisonId: 'cmp',
                    deploymentPlanId: 'plan'
                }),
            (error) => error.code === LWC_MERGE_ERROR.DESTINATION_AUTH_FAILED
        );
    });

    await runTest('missing comparisonId fails closed', async () => {
        assert.throws(
            () =>
                requireMandatoryCorrelation({
                    deploymentPlanId: 'plan'
                }),
            (error) => error.code === LWC_MERGE_ERROR.INVALID_REQUEST
        );
    });

    await runTest('org identity mismatch fails closed', async () => {
        setResolveOrgIdentityForTests(async () => '00DOTHERORG');

        await assert.rejects(
            () =>
                verifyAuthenticatedOwner({
                    refreshToken: 'rt',
                    instanceUrl: 'https://example.my.salesforce.com',
                    orgId: '00DREQUESTED',
                    comparisonId: 'cmp',
                    deploymentPlanId: 'plan'
                }),
            (error) => error.code === LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH
        );

        setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);
    });

    await runTest('session owner binding mismatch is rejected', async () => {
        assert.throws(
            () =>
                assertSessionOwnerBinding(
                    { ownerVerifiedOrgId: '00DONE' },
                    '00DTWO'
                ),
            (error) => error.code === LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH
        );
    });

    console.log(`\nLWC auth tests: ${passCount} passed, ${failCount} failed`);
}

main();