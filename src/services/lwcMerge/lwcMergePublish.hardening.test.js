'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { publishLwcMergeInRepo } = require('./lwcMergePublish.service');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const {
    validatePublicationPlan,
    assertPublishEligibility
} = require('./lwcMergePublishIntegrity.service');
const {
    resetDisposableRepositoryWriteAuthorization
} = require('./lwcMergePublishAuth.util');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const { defensiveCopyPublication } = require('./lwcMergePublishEvidence.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE } = require('./lwcMergePublish.state');
const { SESSION_STATUS } = require('./lwcMergeSession.store');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 5;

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
        lwcMergeSessionId: 'lwc_merge_test',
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
                files: []
            }
        ]
    };

    const manifest = {
        ...manifestBody,
        integrityDigest: computeManifestDigest(manifestBody)
    };

    return {
        lwcMergeSessionId: 'lwc_merge_test',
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
        sealedArtifacts: new Map(),
        publication: null,
        ...overrides
    };
}

async function main() {
    resetDisposableRepositoryWriteAuthorization();

    await runTest('direct publish engine requires disposable authorization', async () => {
        const clonePath = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-hardening-')
        );

        await assert.rejects(
            () =>
                publishLwcMergeInRepo(buildMinimalSealedSession(), {
                    repoPath: clonePath
                }),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
        );
    });

    await runTest(
        'disposable authorization rejects repository paths outside fixture root',
        async () => {
            const fixtureRoot = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-hardening-')
            );

            try {
                bindDisposablePublishFixture(fixtureRoot);

                await assert.rejects(
                    () =>
                        publishLwcMergeInRepo(buildMinimalSealedSession(), {
                            repoPath: path.join(os.tmpdir(), 'lwc-hardening-foreign')
                        }),
                    (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
                );
            } finally {
                clearDisposablePublishFixture();
            }
        }
    );

    await runTest('duplicate manifest paths are rejected by publication validation', async () => {
        const session = buildMinimalSealedSession();
        const duplicatePath =
            'force-app/main/default/lwc/customerDashboard/customerDashboard.js';
        const plan = [
            {
                relativePath: duplicatePath,
                bundleDirectory: 'force-app/main/default/lwc/customerDashboard',
                deleted: false,
                artifactId: 'art-1'
            },
            {
                relativePath: duplicatePath,
                bundleDirectory: 'force-app/main/default/lwc/customerDashboard',
                deleted: false,
                artifactId: 'art-2'
            }
        ];

        session.sealedArtifacts.set('art-1', Buffer.from('a'));
        session.sealedArtifacts.set('art-2', Buffer.from('b'));

        assert.throws(
            () => validatePublicationPlan(session, plan),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED
        );
    });

    await runTest('uncertain publication blocks additional publish attempts', async () => {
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

    await runTest('defensive publication copies isolate mutations from callers', () => {
        const publication = defensiveCopyPublication({
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            changedPaths: ['a.js'],
            pathInventory: [{ relativePath: 'a.js' }]
        });

        publication.changedPaths.push('evil.js');
        publication.pathInventory.push({ relativePath: 'evil.js' });

        const copyAgain = defensiveCopyPublication(publication);

        assert.strictEqual(copyAgain.changedPaths.includes('evil.js'), true);
        assert.strictEqual(publication.changedPaths.length, 2);
    });

    console.log(
        `\nLWC publish hardening tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();