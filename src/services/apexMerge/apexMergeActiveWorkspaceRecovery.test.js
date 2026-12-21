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
    mapClassPreviewResponse
} = require('./mergeSession.service');
const { PUBLISH_STATE } = require('./apexMergePublish.service');
const { REVERT_STATE } = require('./apexMergeRevertPublish.service');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { companionMetaPath } = require('./apexMergePaths.util');
const { METHOD_STATUS } = require('./apexMergeMethodMerge.service');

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
        comparisonId: 'cmp-awr',
        deploymentPlanId: 'plan-awr',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DORG',
        ...extra
    };
}

function sessionSnapshot(sessionId) {
    const raw = readSessionRaw(sessionId);
    return JSON.stringify({
        status: raw.status,
        classes: raw.classes,
        gitPins: raw.gitPins,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        sealedAt: raw.sealedAt,
        manifest: raw.manifest
    });
}

function baseSessionRecord(overrides = {}) {
    clearAllSessions();
    return createSessionRecord({
        ownerVerifiedOrgId: '00DORG',
        comparisonId: 'cmp-awr',
        deploymentPlanId: 'plan-awr',
        repoUrl: 'https://github.com/example/repo.git',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40),
            recordedAt: new Date().toISOString()
        },
        classes: [],
        ...overrides
    });
}

function pendingFullUnit(metadataName) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'FULL',
        mergeBaseSha: null,
        conflictState: 'PENDING',
        drift: null,
        threeWay: null,
        artifacts: {
            cls: { content: null, conflict: false },
            metaXml: { content: null, conflict: false }
        }
    };
}

function resolvedFullUnit(metadataName, clsContent) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'FULL',
        mergeBaseSha: 'base-sha',
        conflictState: 'NONE',
        threeWay: {
            cls: {
                base: 'base',
                source: clsContent,
                destination: 'dest'
            },
            metaXml: { base: '', source: '<ApexClass/>', destination: '<ApexClass/>' }
        },
        artifacts: {
            cls: { content: clsContent, conflict: false, sha256: null },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

function unresolvedFullUnit(metadataName) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'FULL',
        mergeBaseSha: 'base-sha',
        conflictState: 'UNRESOLVED',
        threeWay: {
            cls: {
                base: 'base',
                source: `public class ${metadataName} { String a; }`,
                destination: `public class ${metadataName} { String b; }`
            },
            metaXml: {
                base: '',
                source: '<ApexClass/>',
                destination: '<ApexClass/>'
            }
        },
        artifacts: {
            cls: {
                content: `public class ${metadataName} {\n<<<<<<<\\n=======\\n>>>>>>>\\n}`,
                conflict: true
            },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

function partialMethodUnit(metadataName) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;
    const methodKey = `${metadataName}#run()`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'METHOD',
        mergeBaseSha: 'base-sha',
        conflictState: 'UNRESOLVED',
        methodMerge: {
            methods: [
                {
                    methodKey: 'run()',
                    scopedMethodKey: methodKey,
                    status: METHOD_STATUS.RESOLVED
                },
                {
                    methodKey: 'other()',
                    scopedMethodKey: `${metadataName}#other()`,
                    status: METHOD_STATUS.CONFLICT
                }
            ],
            methodResolutions: [
                { scopedMethodKey: methodKey, strategy: 'ACCEPT_SOURCE' }
            ],
            declarationResolutions: [
                { conflictKey: 'declaration:sharing', side: 'SOURCE' }
            ],
            nestedClassResolutions: [
                { nestedClassKey: 'Inner', strategy: 'ACCEPT_DESTINATION' }
            ],
            nestedClasses: [{ name: 'Inner', status: METHOD_STATUS.RESOLVED }],
            declarations: [{ conflictKey: 'declaration:sharing', status: 'RESOLVED' }],
            conflictCount: 1,
            declarationConflictCount: 0,
            nestedClassConflictCount: 0,
            resolved: false,
            compositionReady: false,
            composeSuccess: false
        },
        threeWay: {
            cls: {
                base: '',
                source: `public class ${metadataName} { void run(){} void other(){} }`,
                destination: `public class ${metadataName} { void run(){} void other(){} }`
            }
        },
        artifacts: {
            cls: { content: null, conflict: true, sha256: null },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

function composedMethodUnit(metadataName, clsContent) {
    const filePath = `force-app/main/default/classes/${metadataName}.cls`;

    return {
        metadataName,
        filePath,
        metaXmlPath: companionMetaPath(filePath),
        mergeMode: 'METHOD',
        mergeBaseSha: 'base-sha',
        conflictState: 'RESOLVED',
        methodMerge: {
            methods: [{ methodKey: 'run()', status: METHOD_STATUS.RESOLVED }],
            methodResolutions: [{ scopedMethodKey: `${metadataName}#run()`, strategy: 'ACCEPT_TARGET' }],
            conflictCount: 0,
            resolved: true,
            compositionReady: true,
            composeSuccess: true
        },
        threeWay: {
            cls: {
                source: `public class ${metadataName} { String run(){ return 'source'; } }`,
                destination: `public class ${metadataName} { String run(){ return 'dest'; } }`,
                base: ''
            }
        },
        artifacts: {
            cls: { content: clsContent, conflict: false, sha256: 'abc123' },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    };
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');

    await runTest('Test A — default response compatibility without activeWorkspace', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.RESOLVED,
            classes: [resolvedFullUnit('ResolvedOnly', 'public class ResolvedOnly {}')]
        });

        const response = await readAuthorizedMergeSession(session.mergeSessionId, authBody());

        assert.strictEqual(response.activeWorkspace, undefined);
        assert.strictEqual(response.classes.length, 1);
        assert.strictEqual(response.classes[0].metadataName, 'ResolvedOnly');
        assert.strictEqual(response.classes[0].conflictState, 'NONE');
        assert.strictEqual(Object.keys(response.classes[0]).length, 3);
        assert.ok(response.publicationRecovery);
        assert.ok(response.gitWorkspaceStatus);
    });

    await runTest('Test A — activeWorkspace not added when requested is not true', async () => {
        const session = baseSessionRecord({ classes: [pendingFullUnit('X')] });

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: false }
        });

        assert.strictEqual(response.activeWorkspace, undefined);
    });

    await runTest('Test B — OPEN session pending classes without fabricated preview', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.OPEN,
            classes: [pendingFullUnit('NeverPreviewed')]
        });
        const before = sessionSnapshot(session.mergeSessionId);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        assert.strictEqual(sessionSnapshot(session.mergeSessionId), before);
        assert.strictEqual(response.status, SESSION_STATUS.OPEN);
        assert.strictEqual(response.mergeSessionId, session.mergeSessionId);
        assert.strictEqual(response.classes[0].conflictState, 'PENDING');
        assert.strictEqual(response.activeWorkspace.classes.length, 1);
        const editable = response.activeWorkspace.classes[0];
        assert.strictEqual(editable.metadataName, 'NeverPreviewed');
        assert.strictEqual(editable.conflictState, 'PENDING');
        assert.strictEqual(editable.mergeMode, 'FULL');
        assert.strictEqual(editable.mergedContent, '');
        assert.strictEqual(editable.hasConflicts, false);
        assert.strictEqual(editable.preview.cls, null);
    });

    await runTest('Test C — partially resolved FULL merge projection', async () => {
        const resolvedContent = 'public class ResolvedPart {}';
        const session = baseSessionRecord({
            status: SESSION_STATUS.RESOLVED,
            classes: [
                resolvedFullUnit('ResolvedPart', resolvedContent),
                unresolvedFullUnit('StillConflicted')
            ]
        });
        const expectedResolved = mapClassPreviewResponse(
            getSession(session.mergeSessionId).classes[0]
        );
        const before = sessionSnapshot(session.mergeSessionId);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        assert.strictEqual(sessionSnapshot(session.mergeSessionId), before);
        assert.strictEqual(response.status, SESSION_STATUS.RESOLVED);
        const resolvedProj = response.activeWorkspace.classes.find(
            (c) => c.metadataName === 'ResolvedPart'
        );
        const conflictProj = response.activeWorkspace.classes.find(
            (c) => c.metadataName === 'StillConflicted'
        );
        assert.deepStrictEqual(resolvedProj.mergedContent, resolvedContent);
        assert.strictEqual(resolvedProj.conflictState, 'NONE');
        assert.strictEqual(conflictProj.hasConflicts, true);
        assert.strictEqual(conflictProj.conflictState, 'UNRESOLVED');
        assert.deepStrictEqual(resolvedProj, expectedResolved);
    });

    await runTest('Test D — partially resolved METHOD merge projection', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.PREVIEWED,
            classes: [partialMethodUnit('MethodPartial')]
        });
        const before = sessionSnapshot(session.mergeSessionId);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        assert.strictEqual(sessionSnapshot(session.mergeSessionId), before);
        const proj = response.activeWorkspace.classes[0];
        assert.strictEqual(proj.mergeMode, 'METHOD');
        assert.strictEqual(proj.methods.length, 2);
        assert.strictEqual(proj.conflictCount, 1);
        assert.strictEqual(proj.compositionReady, false);
        assert.strictEqual(proj.declarations[0].status, 'RESOLVED');
        assert.strictEqual(proj.nestedClasses[0].status, METHOD_STATUS.RESOLVED);
        const stored = getSession(session.mergeSessionId).classes[0].methodMerge;
        assert.strictEqual(stored.methodResolutions.length, 1);
        assert.strictEqual(stored.declarationResolutions.length, 1);
        assert.strictEqual(stored.nestedClassResolutions.length, 1);
    });

    await runTest('Test E — composed METHOD merge preserves content and status', async () => {
        const composed = 'public class ComposedDemo { String run(){ return "composed"; } }';
        const session = baseSessionRecord({
            status: SESSION_STATUS.RESOLVED,
            classes: [composedMethodUnit('ComposedDemo', composed)]
        });
        const before = sessionSnapshot(session.mergeSessionId);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        assert.strictEqual(sessionSnapshot(session.mergeSessionId), before);
        assert.strictEqual(response.status, SESSION_STATUS.RESOLVED);
        const proj = response.activeWorkspace.classes[0];
        assert.strictEqual(proj.mergedContent, composed);
        assert.strictEqual(proj.compositionReady, true);
        assert.strictEqual(proj.resolved, true);
        assert.strictEqual(
            getSession(session.mergeSessionId).classes[0].artifacts.cls.content,
            composed
        );
        assert.strictEqual(
            getSession(session.mergeSessionId).classes[0].artifacts.cls.sha256,
            'abc123'
        );
    });

    await runTest('Test F — multi-class workspace returns independent class states', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.RESOLVED,
            classes: [
                composedMethodUnit('ClassResolved', 'public class ClassResolved {}'),
                partialMethodUnit('ClassPartial'),
                pendingFullUnit('ClassPending')
            ]
        });
        const fingerprintsBefore = getSession(session.mergeSessionId).classes.map((u) =>
            JSON.stringify({
                name: u.metadataName,
                conflictState: u.conflictState,
                compositionReady: u.methodMerge?.compositionReady
            })
        );

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        const fingerprintsAfter = getSession(session.mergeSessionId).classes.map((u) =>
            JSON.stringify({
                name: u.metadataName,
                conflictState: u.conflictState,
                compositionReady: u.methodMerge?.compositionReady
            })
        );
        assert.deepStrictEqual(fingerprintsAfter, fingerprintsBefore);
        assert.strictEqual(response.activeWorkspace.classes.length, 3);
        const byName = Object.fromEntries(
            response.activeWorkspace.classes.map((c) => [c.metadataName, c])
        );
        assert.strictEqual(byName.ClassResolved.compositionReady, true);
        assert.strictEqual(byName.ClassPartial.compositionReady, false);
        assert.strictEqual(byName.ClassPending.conflictState, 'PENDING');
    });

    await runTest('Test G — activeWorkspace read does not mutate stored session', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.RESOLVED,
            classes: [
                composedMethodUnit('GDemo', 'public class GDemo { }'),
                partialMethodUnit('GPartial')
            ]
        });
        const before = sessionSnapshot(session.mergeSessionId);

        await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        const after = sessionSnapshot(session.mergeSessionId);
        assert.strictEqual(before, after);
    });

    await runTest('Test H — owner verification required for activeWorkspace', async () => {
        const session = createSessionRecord({
            comparisonId: 'cmp-awr',
            deploymentPlanId: 'plan-awr',
            repoUrl: 'https://github.com/example/repo.git',
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: { sourceHeadSha: 'a'.repeat(40), destinationHeadSha: 'b'.repeat(40) },
            classes: [pendingFullUnit('Legacy')]
        });

        await assert.rejects(
            () =>
                readAuthorizedMergeSession(session.mergeSessionId, {
                    ...authBody(),
                    activeWorkspace: { requested: true }
                }),
            (error) =>
                error instanceof ApexMergeError &&
                error.code === MERGE_ERROR.ARTIFACT_HANDOFF_NOT_AUTHORIZED
        );
    });

    await runTest('Test H — comparison correlation mismatch', async () => {
        const session = baseSessionRecord({ classes: [pendingFullUnit('Corr')] });

        await assert.rejects(
            () =>
                readAuthorizedMergeSession(session.mergeSessionId, {
                    ...authBody({ comparisonId: 'wrong-cmp' }),
                    activeWorkspace: { requested: true }
                }),
            (error) =>
                error instanceof ApexMergeError &&
                error.code === MERGE_ERROR.CORRELATION_MISMATCH
        );
    });

    await runTest('Test H — deployment plan correlation mismatch', async () => {
        const session = baseSessionRecord({ classes: [pendingFullUnit('Plan')] });

        await assert.rejects(
            () =>
                readAuthorizedMergeSession(session.mergeSessionId, {
                    ...authBody({ deploymentPlanId: 'wrong-plan' }),
                    activeWorkspace: { requested: true }
                }),
            (error) =>
                error instanceof ApexMergeError &&
                error.code === MERGE_ERROR.CORRELATION_MISMATCH
        );
    });

    await runTest('Test H — missing session', async () => {
        clearAllSessions();

        await assert.rejects(
            () =>
                readAuthorizedMergeSession('merge_missing', {
                    ...authBody(),
                    activeWorkspace: { requested: true }
                }),
            (error) =>
                error instanceof ApexMergeError &&
                error.code === MERGE_ERROR.SESSION_NOT_FOUND
        );
    });

    await runTest('Test I — SEALED session returns empty activeWorkspace classes', async () => {
        const created = baseSessionRecord({
            classes: [composedMethodUnit('SealedCls', 'public class SealedCls {}')]
        });
        sealSession(created.mergeSessionId, {
            schemaVersion: 1,
            mergeManifestId: 'manifest_sealed',
            mergeSessionId: created.mergeSessionId,
            comparisonId: 'cmp-awr',
            deploymentPlanId: 'plan-awr',
            units: []
        });
        const session = getSession(created.mergeSessionId);
        assert.strictEqual(session.status, SESSION_STATUS.SEALED);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true },
            inspection: { requested: true }
        });

        assert.strictEqual(response.status, SESSION_STATUS.SEALED);
        assert.deepStrictEqual(response.activeWorkspace, { classes: [] });
        assert.strictEqual(response.classes[0].conflictState, 'RESOLVED');
        assert.ok(response.completedApexInspection);
    });

    await runTest('Test I — REVERTED session returns empty activeWorkspace classes', async () => {
        const session = baseSessionRecord({
            status: SESSION_STATUS.REVERTED,
            classes: [composedMethodUnit('RevCls', 'public class RevCls {}')],
            revert: {
                revertState: REVERT_STATE.REVERTED,
                revertCommitSha: 'd'.repeat(40)
            },
            publish: { publishState: PUBLISH_STATE.PUBLISHED }
        });

        const response = await readAuthorizedMergeSession(session.mergeSessionId, {
            ...authBody(),
            activeWorkspace: { requested: true }
        });

        assert.strictEqual(response.status, SESSION_STATUS.REVERTED);
        assert.deepStrictEqual(response.activeWorkspace, { classes: [] });
    });

    await runTest('Test J — publication recovery unchanged when activeWorkspace omitted', async () => {
        const created = baseSessionRecord({
            classes: [composedMethodUnit('PubCls', 'public class PubCls {}')],
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: 'c'.repeat(40),
                publishedClasses: []
            },
            publishOperations: []
        });
        sealSession(created.mergeSessionId, {
            schemaVersion: 1,
            mergeManifestId: 'manifest_pub',
            mergeSessionId: created.mergeSessionId,
            comparisonId: 'cmp-awr',
            deploymentPlanId: 'plan-awr',
            units: []
        });
        const session = getSession(created.mergeSessionId);

        const response = await readAuthorizedMergeSession(session.mergeSessionId, authBody());

        assert.strictEqual(response.activeWorkspace, undefined);
        assert.ok(response.publicationRecovery);
    });

    console.log(
        `Apex active workspace recovery tests: ${pass} passed, ${fail} failed`
    );
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});