'use strict';

const assert = require('assert');

const {
    clearAllSessions,
    createSessionRecord,
    getSession,
    readSessionRaw,
    sealSession,
    SESSION_STATUS
} = require('./mergeSession.store');
const {
    readAuthorizedMergeSession,
    getMergeSession
} = require('./mergeSession.service');
const { PUBLISH_STATE } = require('./apexMergePublish.service');
const {
    buildCompletedApexInspection
} = require('./apexMergeCompletedInspection.service');
const {
    retrieveSealedMergeArtifact,
    authorizeArtifactHandoff,
    setResolveDestinationOrgIdentityForTests,
    resetResolveDestinationOrgIdentityForTests
} = require('./apexMergeArtifactHandoff.service');
const { buildApexMergeManifest } = require('./apexMergeManifest.service');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { companionMetaPath } = require('./apexMergePaths.util');
const { sha256Utf8 } = require('./apexMergePublish.service');

let pass = 0;
let fail = 0;

function runTest(name, fn) {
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
        comparisonId: 'cmp-inspect',
        deploymentPlanId: 'plan-inspect',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DORG',
        ...extra
    };
}

function methodUnit(metadataName, clsContent) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'METHOD',
        mergeBaseSha: 'base-sha',
        conflictState: 'RESOLVED',
        methodMerge: {
            methods: [{ methodKey: 'run()', status: 'RESOLVED' }],
            methodResolutions: [{ methodKey: 'run()', strategy: 'ACCEPT_TARGET' }],
            conflictCount: 0,
            resolved: true,
            compositionReady: true
        },
        threeWay: {
            cls: {
                source: `public class ${metadataName} { String run(){ return 'source'; } }`,
                destination: `public class ${metadataName} { String run(){ return 'dest'; } }`,
                base: ''
            }
        },
        artifacts: {
            cls: { content: clsContent, conflict: false },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

function fullUnit(metadataName, clsContent) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'FULL',
        mergeBaseSha: 'base-sha',
        conflictState: 'NONE',
        artifacts: {
            cls: { content: clsContent, conflict: false },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

function sealedPublishedSession(extra = {}) {
    clearAllSessions();

    const session = createSessionRecord({
        ownerVerifiedOrgId: '00DORG',
        comparisonId: 'cmp-inspect',
        deploymentPlanId: 'plan-inspect',
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        publish: {
            publishState: PUBLISH_STATE.PUBLISHED,
            publishedCommitSha: 'c'.repeat(40),
            publishedClasses: [
                {
                    metadataName: 'DemoClass',
                    filePath: 'force-app/main/default/classes/DemoClass.cls'
                }
            ],
            ...extra.publish
        },
        classes: extra.classes || [methodUnit('DemoClass', 'public class DemoClass {}')],
        artifactHandoff: {
            authorized: true,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            comparisonId: 'cmp-inspect',
            deploymentPlanId: 'plan-inspect',
            mergeManifestId: 'manifest_inspect'
        }
    });

    sealSession(session.mergeSessionId, {
        schemaVersion: 1,
        mergeManifestId: 'manifest_inspect',
        mergeSessionId: session.mergeSessionId,
        comparisonId: 'cmp-inspect',
        deploymentPlanId: 'plan-inspect',
        units: []
    });

    return getSession(session.mergeSessionId);
}

async function main() {
    setResolveOrgIdentityForTests(async () => '00DORG');

  try {
    await runTest('completed METHOD sealed inspection exposes decisions and bounded classes', async () => {
        const session = sealedPublishedSession();

        const inspection = buildCompletedApexInspection(session, {});

        assert.strictEqual(inspection.inspectionScope, 'COMPLETED_SEALED');
        assert.strictEqual(inspection.mergeSessionId, session.mergeSessionId);
        assert.strictEqual(inspection.classes.length, 1);
        assert.strictEqual(inspection.classes[0].mergeMode, 'METHOD');
        assert.strictEqual(inspection.classes[0].methodResolutions[0].strategy, 'ACCEPT_TARGET');
        assert.ok(inspection.classes[0].threeWayCls?.sides?.source);
        assert.strictEqual(inspection.publishedCommitSha, 'c'.repeat(40));
        assert.strictEqual(inspection.deploymentEvidence.deployable, true);
    });

    await runTest('completed FULL sealed inspection works', async () => {
        const session = sealedPublishedSession({
            classes: [fullUnit('FullOnly', 'public class FullOnly { }')]
        });

        const inspection = buildCompletedApexInspection(session, {});

        assert.strictEqual(inspection.classes[0].mergeMode, 'FULL');
        assert.ok(inspection.classes[0].limitations === undefined);
        assert.ok(inspection.limitations.includes('THREE_WAY_CLS_NOT_RETAINED'));
    });

    await runTest('authorized read with inspection does not mutate session', async () => {
        const session = sealedPublishedSession();
        const before = JSON.stringify(readSessionRaw(session.mergeSessionId));

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            inspection: { requested: true }
        });

        const after = JSON.stringify(readSessionRaw(session.mergeSessionId));
        assert.strictEqual(before, after);
        assert.ok(response.completedApexInspection);
        assert.strictEqual(response.completedApexInspection.classes.length, 1);
        assert.ok(response.publicationRecovery);
    });

    await runTest('read without inspection remains backward compatible', async () => {
        const session = sealedPublishedSession();

        const response = await readAuthorizedMergeSession(session.mergeSessionId, authBody());

        assert.strictEqual(response.completedApexInspection, undefined);
        assert.ok(response.publicationRecovery);
        assert.strictEqual(response.classes.length, 1);
    });

    await runTest('unauthorized inspection read is rejected', async () => {
        const session = sealedPublishedSession();

        await assert.rejects(
            () =>
                readAuthorizedMergeSession(session.mergeSessionId, {
                    ...authBody({ orgId: '00DWRONGOWNER' })
                }),
            (error) => error.code === MERGE_ERROR.ORG_IDENTITY_MISMATCH
        );
    });

    await runTest('open session inspection is not available', async () => {
        clearAllSessions();
        const session = createSessionRecord({
            ownerVerifiedOrgId: '00DORG',
            comparisonId: 'cmp-inspect',
            deploymentPlanId: 'plan-inspect',
            classes: [methodUnit('DemoClass', 'x')]
        });

        assert.throws(
            () => buildCompletedApexInspection(session, {}),
            (error) => {
                assert.ok(error instanceof ApexMergeError);
                assert.strictEqual(error.code, MERGE_ERROR.INSPECTION_NOT_AVAILABLE);
                assert.strictEqual(session.status, SESSION_STATUS.OPEN);
                return true;
            }
        );
    });

    await runTest('reverted session inspection marks deployment evidence superseded', async () => {
        const session = sealedPublishedSession();
        const { updateSession } = require('./mergeSession.store');
        const reverted = updateSession(session.mergeSessionId, {
            status: SESSION_STATUS.REVERTED,
            manifest: {
                ...session.manifest,
                deploymentEvidenceSuperseded: true,
                supersededReason: 'PUBLICATION_REVERTED'
            },
            artifactHandoff: {
                ...(session.artifactHandoff || {}),
                authorized: false,
                revokeReason: 'PUBLICATION_REVERTED'
            },
            revert: { revertState: 'REVERTED', revertCommitSha: 'd'.repeat(40) }
        });

        const inspection = buildCompletedApexInspection(reverted, {});

        assert.strictEqual(inspection.inspectionScope, 'COMPLETED_REVERTED');
        assert.strictEqual(inspection.deploymentEvidence.deployable, false);
        assert.strictEqual(inspection.deploymentEvidence.deploymentEvidenceSuperseded, true);
    });

    await runTest('superseded sealed artifacts cannot be retrieved for deployment', async () => {
        clearAllSessions();
        const clsContent = 'public class DemoClass {}';
        const metaContent = '<ApexClass/>';
        const session = createSessionRecord({
            ownerVerifiedOrgId: '00DORG',
            comparisonId: 'cmp-inspect',
            deploymentPlanId: 'plan-inspect',
            repoUrl: 'https://github.com/example/repo.git',
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: 'a'.repeat(40),
                destinationHeadSha: 'b'.repeat(40)
            },
            classes: [
                {
                    metadataName: 'DemoClass',
                    filePath: 'force-app/main/default/classes/DemoClass.cls',
                    metaXmlPath: companionMetaPath(
                        'force-app/main/default/classes/DemoClass.cls'
                    ),
                    mergeMode: 'METHOD',
                    mergeBaseSha: 'base-sha',
                    conflictState: 'RESOLVED',
                    artifacts: {
                        cls: { content: clsContent, conflict: false },
                        metaXml: { content: metaContent, conflict: false }
                    }
                }
            ]
        });
        const manifest = buildApexMergeManifest(session);
        sealSession(session.mergeSessionId, manifest);

        const query = {
            comparisonId: manifest.comparisonId,
            deploymentPlanId: manifest.deploymentPlanId,
            mergeManifestId: manifest.mergeManifestId
        };
        const clsArtifactId = manifest.units[0].artifacts.cls.artifactId;

        setResolveDestinationOrgIdentityForTests(async () => '00DORG');
        await authorizeArtifactHandoff(session.mergeSessionId, {
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DORG',
            ...query
        });

        const bytes = retrieveSealedMergeArtifact({
            mergeSessionId: session.mergeSessionId,
            artifactId: clsArtifactId,
            ...query
        });
        assert.ok(bytes.length);

        const { updateSession } = require('./mergeSession.store');
        updateSession(session.mergeSessionId, {
            manifest: {
                ...manifest,
                deploymentEvidenceSuperseded: true,
                supersededReason: 'PUBLICATION_REVERTED'
            },
            artifactHandoff: {
                authorized: true,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                ...query,
                mergeSessionId: session.mergeSessionId
            }
        });

        assert.throws(
            () =>
                retrieveSealedMergeArtifact({
                    mergeSessionId: session.mergeSessionId,
                    artifactId: clsArtifactId,
                    ...query
                }),
            (error) =>
                error instanceof ApexMergeError &&
                error.code === MERGE_ERROR.SESSION_REVERTED
        );

        resetResolveDestinationOrgIdentityForTests();
    });

    await runTest('GET session still omits inspection projection', () => {
        const session = sealedPublishedSession();
        const plain = getMergeSession(session.mergeSessionId);

        assert.strictEqual(plain.completedApexInspection, undefined);
    });
  } finally {
        resetResolveOrgIdentityForTests();
        resetResolveDestinationOrgIdentityForTests();
    }

    console.log(`Apex completed inspection tests: ${pass} passed, ${fail} failed`);
}

main();