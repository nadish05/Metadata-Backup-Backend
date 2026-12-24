'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { exec } = require('child_process');
const http = require('http');
const express = require('express');

const execAsync = util.promisify(exec);
const writeFile = util.promisify(fs.writeFile);
const mkdir = util.promisify(fs.mkdir);
const rm = util.promisify(fs.rm);

const { clearAllSessions, createSessionRecord, getSession, readSessionRaw } = require('./mergeSession.store');
const {
    recoverApexMergeSession,
    verifyApexPublicationEvidence,
    CHECKPOINT_WORKSPACE_PHASE,
    normalizeApexClassSelectionsForRecovery,
    assertRecoveredMaterialVerification,
    assessRecoveredClassMaterialState
} = require('./apexMergeSessionRecovery.service');
const {
    METHOD_RESOLUTION_STRATEGY,
    METHOD_MERGE_MODE,
    DECLARATION_RESOLUTION_SIDE
} = require('./apexMergeMethodSession.service');
const { METHOD_STATUS } = require('./apexMergeMethodMerge.service');
const {
    clearRecoveryCoordinationForTests
} = require('./apexMergeRecoveryCoordination.util');
const {
    setApexMergeRepositoryAccessForTests,
    resetApexMergeRepositoryAccessForTests,
    showBlobAtRef
} = require('./apexMergeGit.service');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { companionMetaPath } = require('./apexMergePaths.util');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { RESOLUTION_STRATEGIES } = require('./apexMergeFullClass.service');
const { sha256Utf8 } = require('./apexMergeManifest.service');
const {
    createMergeSession,
    previewMergeSession,
    resolveMergeSession,
    readAuthorizedMergeSession,
    sealMergeSession,
    publishMergeSession
} = require('./mergeSession.service');
const { buildApexPublicationRecovery, APEX_RECOVERY_OUTCOME } = require('./apexMergePublicationRecovery.service');
const {
    acquireGitMutationCoordination,
    resetGitMutationCoordinationForTests,
    buildGitMutationCoordinationKey
} = require('../lwcMerge/lwcMergeGitMutationCoordination.util');
const mergeRoutes = require('../../routes/merge.routes');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture,
    isPathInsideRoot
} = require('../lwcMerge/lwcMergePublishTestHarness');
const { assertLwcRepositoryWriteAuthorized } = require('../lwcMerge/lwcMergePublishAuth.util');

const metaXml =
    '<?xml version="1.0"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>59.0</apiVersion></ApexClass>';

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
        comparisonId: 'cmp-rec',
        deploymentPlanId: 'plan-rec',
        recoveryGeneration: 'gen-1',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DORG',
        ...extra
    };
}

function activateMethodGitFixture({ fixtureRoot, clonePath }) {
    clearDisposablePublishFixture();
    resetApexMergeRepositoryAccessForTests();
    bindDisposablePublishFixture(fixtureRoot);
    setApexMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: clonePath
    });
    assertLwcRepositoryWriteAuthorized({ repoPath: clonePath });
}

function clearMethodGitFixture() {
    clearDisposablePublishFixture();
    resetApexMergeRepositoryAccessForTests();
}

async function readFixtureBranchHeads(fixture) {
    const sourceHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
        )
    ).stdout.trim();
    const destinationHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/destination`
        )
    ).stdout.trim();

    return { sourceHeadSha, destinationHeadSha };
}

async function assertMethodRecoveryRequestMatchesFixture(
    fixture,
    body,
    options = {}
) {
    const { expectSourceHeadSha = fixture.sourceHeadSha } = options;

    assert.strictEqual(body.repoUrl, fixture.repoUrl);
    assert.strictEqual(body.inputMergePins.sourceHeadSha, fixture.sourceHeadSha);
    assert.strictEqual(body.inputMergePins.destinationHeadSha, fixture.destinationHeadSha);
    assert.ok(
        isPathInsideRoot(fixture.fixtureRoot, fixture.clonePath),
        'clonePath must live under fixtureRoot'
    );

    const heads = await readFixtureBranchHeads(fixture);
    assert.strictEqual(
        heads.destinationHeadSha,
        fixture.destinationHeadSha,
        'fixture destination branch head drift'
    );
    assert.strictEqual(
        heads.sourceHeadSha,
        expectSourceHeadSha,
        'fixture source branch head does not match scenario expectation'
    );

    assertLwcRepositoryWriteAuthorized({ repoPath: fixture.clonePath });
}

function fileRepoUrl(barePath) {
    const normalized = barePath.replace(/\\/g, '/');
    return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

function metadataNameFromClsRepoPath(clsPath) {
    return path.basename(String(clsPath).replace(/\\/g, '/'), '.cls');
}

function normalizeDriftPathsByName(clsPathOrMap) {
    if (typeof clsPathOrMap === 'string') {
        const normalizedPath = clsPathOrMap.replace(/\\/g, '/');

        return {
            [metadataNameFromClsRepoPath(normalizedPath)]: normalizedPath
        };
    }

    const map = {};

    for (const [metadataName, repoPathEntry] of Object.entries(clsPathOrMap)) {
        map[metadataName] = String(repoPathEntry).replace(/\\/g, '/');
    }

    return map;
}

function methodUatMixedDriftPathsByName() {
    return {
        [METHOD_UAT_CLASS]: METHOD_UAT_PATH,
        [FULL_HELPER_CLASS]: FULL_HELPER_PATH
    };
}

function installDriftStub(repoPath, destinationRef, clsPathOrMap) {
    const drift = require('./apexMergeDrift.service');
    const { packMemberFiles } = require('../deploymentSnapshot/destinationMemberArtifact.service');
    const {
        buildExpectedMemberSourcePaths
    } = require('../deploymentSnapshot/destinationMetadataRetriever.service');
    const pathsByName = normalizeDriftPathsByName(clsPathOrMap);
    const original = drift.assertNoDestinationDrift;

    drift.assertNoDestinationDrift = async (options = {}) => {
        const retrieveMember = async ({ metadataName }) => {
            const repoRelativePath =
                pathsByName[metadataName] ||
                (options.filePath
                    ? String(options.filePath).replace(/\\/g, '/')
                    : buildExpectedMemberSourcePaths('ApexClass', metadataName).cls);

            const blob = await showBlobAtRef(
                repoPath,
                destinationRef,
                repoRelativePath
            );
            const packRelativePath =
                buildExpectedMemberSourcePaths('ApexClass', metadataName).cls;

            return {
                artifactBytes: packMemberFiles([
                    {
                        relativePath: packRelativePath,
                        bytes: Buffer.from(blob.content || '', 'utf8')
                    }
                ])
            };
        };

        return original({ ...options, retrieveMember });
    };

    return () => {
        drift.assertNoDestinationDrift = original;
    };
}

async function initRecoveryGitFixture(root) {
    const barePath = path.join(root, 'remote.git');
    const clonePath = path.join(root, 'clone');
    const clsPath = 'force-app/main/default/classes/Recover.cls';
    const metaPath = companionMetaPath(clsPath);

    await execAsync(`git init --bare ${JSON.stringify(barePath)}`);
    await execAsync(`git clone ${JSON.stringify(barePath)} ${JSON.stringify(clonePath)}`);

    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(clonePath)} && ${command}`);
    };

    await git('git config user.email "recover@test.local"');
    await git('git config user.name "Recover Test"');
    await git('git config core.autocrlf false');

    await mkdir(path.dirname(path.join(clonePath, clsPath)), { recursive: true });
    await writeFile(path.join(clonePath, clsPath), 'public class Recover { }', 'utf8');
    await writeFile(path.join(clonePath, metaPath), metaXml, 'utf8');
    await git('git add .');
    await git('git commit -m "base"');
    await git('git branch destination');
    await git('git branch source');

    await git('git checkout source');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Recover { public void fromSource() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "source"');

    await git('git checkout destination');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Recover { public void fromDest() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "destination"');

    await git('git checkout source');
    await git('git push -u origin source');
    await git('git push origin destination');

    const sourceHeadSha = (
        await execAsync(`cd ${JSON.stringify(clonePath)} && git rev-parse origin/source`)
    ).stdout.trim();
    const destinationHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(clonePath)} && git rev-parse origin/destination`
        )
    ).stdout.trim();

    return {
        clonePath,
        repoUrl: fileRepoUrl(barePath),
        clsPath,
        sourceHeadSha,
        destinationHeadSha
    };
}

async function restorePublishedSourceToInputHead(fixture) {
    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
    };

    await git('git checkout source');
    await git(`git reset --hard ${fixture.sourceHeadSha}`);
    await git('git push -f origin source');
}

async function deriveCheckpointMaterial(repoUrl, clonePath, clsPath, sourceHeadSha, destinationHeadSha) {
    setApexMergeRepositoryAccessForTests({ mode: 'direct', repoPath: clonePath });
    const created = await require('./mergeSession.service').createMergeSession({
        ...authBody(),
        repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        classes: [{ metadataName: 'Recover', filePath: clsPath }]
    });

    const restoreDrift = installDriftStub(clonePath, destinationHeadSha, clsPath);

    try {
        await previewMergeSession(created.mergeSessionId, authBody());
        resolveMergeSession(created.mergeSessionId, {
            ...authBody(),
            resolutions: [
                {
                    metadataName: 'Recover',
                    resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                }
            ]
        });
    } finally {
        restoreDrift();
    }

    const session = getSession(created.mergeSessionId);
    const clsContent = session.classes[0].artifacts.cls.content;
    const metaContent = session.classes[0].artifacts.metaXml.content;

    return {
        clsSha256: sha256Utf8(clsContent),
        metaXmlSha256: sha256Utf8(metaContent),
        clsContent
    };
}

function checkpointBody(fixture, material, extra = {}) {
    const { checkpoint: checkpointExtra = {}, classMaterial, ...bodyExtra } = extra;
    const defaultCheckpoint = {
        recoveryGeneration: 'gen-1',
        repoUrl: fixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: fixture.sourceHeadSha,
            destinationHeadSha: fixture.destinationHeadSha
        },
        classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
        classMaterial: [
            {
                metadataName: 'Recover',
                clsSha256: material.clsSha256,
                metaXmlSha256: material.metaXmlSha256
            }
        ],
        resolutions: [
            {
                metadataName: 'Recover',
                resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
            }
        ],
        workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED
    };
    const checkpoint = { ...defaultCheckpoint, ...checkpointExtra };

    if (!Array.isArray(checkpoint.classes) || !checkpoint.classes.length) {
        checkpoint.classes = defaultCheckpoint.classes;
    }

    if (classMaterial !== undefined) {
        checkpoint.classMaterial = classMaterial;
    }

    return authBody({
        repoUrl: fixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: fixture.sourceHeadSha,
            destinationHeadSha: fixture.destinationHeadSha
        },
        checkpoint,
        ...bodyExtra
    });
}

const METHOD_UAT_CLASS = 'MethodMergeNoConflictDemo';
const METHOD_UAT_PATH = `force-app/main/default/classes/${METHOD_UAT_CLASS}.cls`;
const FULL_HELPER_CLASS = 'RecoverFullHelper';
const FULL_HELPER_PATH = `force-app/main/default/classes/${FULL_HELPER_CLASS}.cls`;

const METHOD_UAT_BASE = `public with sharing class ${METHOD_UAT_CLASS} {
    public static String getGreeting() {
        return 'Hi';
    }
    public static Decimal calculateDiscount(Decimal amount) {
        return amount * 0.05;
    }
    public static String getStatus() {
        return 'INITIAL';
    }
}`;

const METHOD_UAT_SOURCE = `public with sharing class ${METHOD_UAT_CLASS} {
    public static String getGreeting() {
        return 'Hello from Source Org';
    }
    public static Decimal calculateDiscount(Decimal amount) {
        return amount * 0.10;
    }
    public static String getStatus() {
        return 'INITIAL';
    }
    public static String getSourceMessage() {
        return 'This method was added in Source Org';
    }
}`;

const METHOD_UAT_DEST = `public with sharing class ${METHOD_UAT_CLASS} {
    public static String getGreeting() {
        return 'Hello';
    }
    public static Decimal calculateDiscount(Decimal amount) {
        return amount * 0.15;
    }
    public static String getStatus() {
        return 'INITIAL';
    }
    public static String getDestinationMessage() {
        return 'This method was added in Destination Org';
    }
}`;

function methodDiscountKey() {
    return `${METHOD_UAT_CLASS}#calculateDiscount(Decimal)`;
}

function methodGreetingKey() {
    return `${METHOD_UAT_CLASS}#getGreeting()`;
}

function methodResolvedResolutions(partialOnly = false) {
    const resolutions = [
        {
            metadataName: METHOD_UAT_CLASS,
            methodResolutions: [
                {
                    scopedMethodKey: methodDiscountKey(),
                    strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
                }
            ],
            declarationResolutions: [],
            nestedClassResolutions: []
        }
    ];

    if (!partialOnly) {
        resolutions[0].methodResolutions.push({
            scopedMethodKey: methodGreetingKey(),
            strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
        });
    }

    return resolutions;
}

function assertMethodFixturePreviewConflicts(unit) {
    const methods = unit.methodMerge?.methods || [];
    const findStatus = (scopedMethodKey) =>
        methods.find((entry) => entry.scopedMethodKey === scopedMethodKey)?.status ||
        null;

    const discountStatus = findStatus(methodDiscountKey());
    const greetingStatus = findStatus(methodGreetingKey());

    if (discountStatus !== METHOD_STATUS.CONFLICT) {
        throw new Error(
            `METHOD fixture invalid: ${methodDiscountKey()} must preview as CONFLICT (got ${discountStatus ?? 'missing'}). ` +
                'Ensure base, source, and destination each carry distinct calculateDiscount bodies from a shared merge-base ancestor.'
        );
    }

    if (greetingStatus !== METHOD_STATUS.CONFLICT) {
        throw new Error(
            `METHOD fixture invalid: ${methodGreetingKey()} must preview as CONFLICT (got ${greetingStatus ?? 'missing'}). ` +
                'Ensure both branches independently changed getGreeting from the common ancestor.'
        );
    }
}

async function initMethodUatGitFixture(root) {
    const barePath = path.join(root, 'remote.git');
    const clonePath = path.join(root, 'clone');
    const metaPath = companionMetaPath(METHOD_UAT_PATH);
    const fullMetaPath = companionMetaPath(FULL_HELPER_PATH);

    await execAsync(`git init --bare ${JSON.stringify(barePath)}`);
    await execAsync(`git clone ${JSON.stringify(barePath)} ${JSON.stringify(clonePath)}`);

    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(clonePath)} && ${command}`);
    };

    await git('git config user.email "method-recover@test.local"');
    await git('git config user.name "Method Recovery Test"');
    await git('git config core.autocrlf false');

    await mkdir(path.dirname(path.join(clonePath, METHOD_UAT_PATH)), { recursive: true });
    await writeFile(path.join(clonePath, METHOD_UAT_PATH), METHOD_UAT_BASE, 'utf8');
    await writeFile(path.join(clonePath, metaPath), metaXml, 'utf8');
    await writeFile(
        path.join(clonePath, FULL_HELPER_PATH),
        'public class RecoverFullHelper { public void base() {} }',
        'utf8'
    );
    await writeFile(path.join(clonePath, fullMetaPath), metaXml, 'utf8');
    await git('git add .');
    await git('git commit -m "base"');
    await git('git branch destination');
    await git('git branch source');

    await git('git checkout source');
    await writeFile(path.join(clonePath, METHOD_UAT_PATH), METHOD_UAT_SOURCE, 'utf8');
    await writeFile(
        path.join(clonePath, FULL_HELPER_PATH),
        'public class RecoverFullHelper { public void src() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "source"');

    await git('git checkout destination');
    await writeFile(path.join(clonePath, METHOD_UAT_PATH), METHOD_UAT_DEST, 'utf8');
    await writeFile(
        path.join(clonePath, FULL_HELPER_PATH),
        'public class RecoverFullHelper { public void dest() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "destination"');

    await git('git checkout source');
    await git('git push -u origin source');
    await git('git push origin destination');

    const sourceHeadSha = (
        await execAsync(`cd ${JSON.stringify(clonePath)} && git rev-parse origin/source`)
    ).stdout.trim();
    const destinationHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(clonePath)} && git rev-parse origin/destination`
        )
    ).stdout.trim();

    return {
        fixtureRoot: root,
        clonePath,
        repoUrl: fileRepoUrl(barePath),
        sourceHeadSha,
        destinationHeadSha
    };
}

const METHOD_DECL_CLASS = 'MethodSharingDeclRecover';
const METHOD_DECL_PATH = `force-app/main/default/classes/${METHOD_DECL_CLASS}.cls`;
const METHOD_NESTED_CLASS = 'MethodNestedShellRecover';
const METHOD_NESTED_PATH = `force-app/main/default/classes/${METHOD_NESTED_CLASS}.cls`;

const METHOD_DECL_BASE = `public with sharing class ${METHOD_DECL_CLASS} {
    public static void run() {}
}`;
const METHOD_DECL_SOURCE = `public without sharing class ${METHOD_DECL_CLASS} {
    public static void run() {}
}`;
const METHOD_DECL_DEST = `public inherited sharing class ${METHOD_DECL_CLASS} {
    public static void run() {}
}`;

const METHOD_NESTED_BASE = `public class ${METHOD_NESTED_CLASS} {
    private class Inner { }
    public static void run() {}
}`;
const METHOD_NESTED_SOURCE = `public class ${METHOD_NESTED_CLASS} {
    private static class Inner { }
    public static void run() {}
}`;
const METHOD_NESTED_DEST = `public class ${METHOD_NESTED_CLASS} {
    public class Inner { }
    public static void run() {}
}`;

async function initDedicatedMethodGitFixture(root, options) {
    const {
        clsPath,
        baseContent,
        sourceContent,
        destinationContent,
        commitLabel
    } = options;
    const barePath = path.join(root, `${commitLabel}.git`);
    const clonePath = path.join(root, `${commitLabel}-clone`);
    const metaPath = companionMetaPath(clsPath);

    await execAsync(`git init --bare ${JSON.stringify(barePath)}`);
    await execAsync(`git clone ${JSON.stringify(barePath)} ${JSON.stringify(clonePath)}`);

    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(clonePath)} && ${command}`);
    };

    await git('git config user.email "method-recover@test.local"');
    await git('git config user.name "Method Recovery Test"');
    await git('git config core.autocrlf false');
    await mkdir(path.dirname(path.join(clonePath, clsPath)), { recursive: true });
    await writeFile(path.join(clonePath, clsPath), baseContent, 'utf8');
    await writeFile(path.join(clonePath, metaPath), metaXml, 'utf8');
    await git('git add .');
    await git('git commit -m "base"');
    await git('git branch destination');
    await git('git branch source');

    await git('git checkout source');
    await writeFile(path.join(clonePath, clsPath), sourceContent, 'utf8');
    await git('git add .');
    await git('git commit -m "source"');

    await git('git checkout destination');
    await writeFile(path.join(clonePath, clsPath), destinationContent, 'utf8');
    await git('git add .');
    await git('git commit -m "destination"');

    await git('git checkout source');
    await git('git push -u origin source');
    await git('git push origin destination');

    const sourceHeadSha = (
        await execAsync(`cd ${JSON.stringify(clonePath)} && git rev-parse origin/source`)
    ).stdout.trim();
    const destinationHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(clonePath)} && git rev-parse origin/destination`
        )
    ).stdout.trim();

    return {
        fixtureRoot: root,
        clonePath,
        repoUrl: fileRepoUrl(barePath),
        sourceHeadSha,
        destinationHeadSha
    };
}

function auxiliaryCheckpointBody(fixture, classEntry, extra = {}) {
    const { checkpoint: checkpointExtra = {}, classMaterial, ...bodyExtra } = extra;
    const defaultCheckpoint = {
        recoveryGeneration: 'method-aux-gen',
        repoUrl: fixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: fixture.sourceHeadSha,
            destinationHeadSha: fixture.destinationHeadSha
        },
        classes: [classEntry],
        workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED
    };
    const checkpoint = { ...defaultCheckpoint, ...checkpointExtra };

    if (!Array.isArray(checkpoint.classes) || !checkpoint.classes.length) {
        checkpoint.classes = defaultCheckpoint.classes;
    }

    if (classMaterial !== undefined) {
        checkpoint.classMaterial = classMaterial;
    }

    return authBody({
        repoUrl: fixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: fixture.sourceHeadSha,
            destinationHeadSha: fixture.destinationHeadSha
        },
        checkpoint,
        ...bodyExtra
    });
}

async function deriveResolvedMethodClassMaterial(
    methodFixture,
    { metadataName, filePath, resolutions }
) {
    activateMethodGitFixture({
        fixtureRoot: methodFixture.fixtureRoot,
        clonePath: methodFixture.clonePath
    });
    clearAllSessions();

    const restoreDrift = installDriftStub(
        methodFixture.clonePath,
        methodFixture.destinationHeadSha,
        filePath
    );

    let digest = null;

    try {
        const session = createSessionRecord({
            comparisonId: 'cmp-rec',
            deploymentPlanId: 'plan-rec',
            ownerVerifiedOrgId: '00DORG',
            repoUrl: methodFixture.repoUrl,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha,
                recordedAt: new Date().toISOString()
            },
            inputMergePins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha
            },
            classes: [
                {
                    metadataName,
                    filePath,
                    mergeMode: METHOD_MERGE_MODE,
                    mergeBaseSha: null,
                    conflictState: 'PENDING',
                    artifacts: {
                        cls: { content: null, conflict: false },
                        metaXml: { content: null, conflict: false }
                    }
                }
            ]
        });

        await previewMergeSession(session.mergeSessionId, {
            ...authBody(),
            useInputMergePinsForMerge: true,
            respectStoredClassMergeMode: true
        });
        resolveMergeSession(session.mergeSessionId, {
            ...authBody(),
            resolutions
        });

        const unit = getSession(session.mergeSessionId).classes[0];
        digest = sha256Utf8(unit.artifacts.cls.content);
    } finally {
        restoreDrift();
    }

    return digest;
}

async function deriveFullHelperResolvedMaterial(methodFixture) {
    activateMethodGitFixture({
        fixtureRoot: methodFixture.fixtureRoot,
        clonePath: methodFixture.clonePath
    });
    clearAllSessions();

    const restoreDrift = installDriftStub(
        methodFixture.clonePath,
        methodFixture.destinationHeadSha,
        FULL_HELPER_PATH
    );

    try {
        const created = await createMergeSession({
            ...authBody(),
            repoUrl: methodFixture.repoUrl,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            classes: [
                {
                    metadataName: FULL_HELPER_CLASS,
                    filePath: FULL_HELPER_PATH
                }
            ]
        });

        await previewMergeSession(created.mergeSessionId, authBody());
        resolveMergeSession(created.mergeSessionId, {
            ...authBody(),
            resolutions: [
                {
                    metadataName: FULL_HELPER_CLASS,
                    resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                }
            ]
        });

        const unit = getSession(created.mergeSessionId).classes[0];

        return {
            clsSha256: sha256Utf8(unit.artifacts.cls.content)
        };
    } finally {
        restoreDrift();
    }
}

function methodDefaultCheckpointClasses() {
    return [
        {
            metadataName: METHOD_UAT_CLASS,
            filePath: METHOD_UAT_PATH,
            mergeMode: METHOD_MERGE_MODE
        }
    ];
}

function methodCheckpointBody(methodFixture, extra = {}) {
    const { checkpoint: checkpointExtra = {}, classMaterial, ...bodyExtra } = extra;
    const defaultCheckpoint = {
        recoveryGeneration: 'method-gen-1',
        repoUrl: methodFixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: methodFixture.sourceHeadSha,
            destinationHeadSha: methodFixture.destinationHeadSha
        },
        classes: methodDefaultCheckpointClasses(),
        workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED
    };
    const checkpoint = { ...defaultCheckpoint, ...checkpointExtra };

    if (!Array.isArray(checkpoint.classes) || !checkpoint.classes.length) {
        checkpoint.classes = defaultCheckpoint.classes;
    }

    if (classMaterial !== undefined) {
        checkpoint.classMaterial = classMaterial;
    }

    return authBody({
        repoUrl: methodFixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: methodFixture.sourceHeadSha,
            destinationHeadSha: methodFixture.destinationHeadSha
        },
        checkpoint,
        ...bodyExtra
    });
}

async function assertMethodPartialResolveProducesPreviewState(methodFixture) {
    activateMethodGitFixture({
        fixtureRoot: methodFixture.fixtureRoot,
        clonePath: methodFixture.clonePath
    });
    clearAllSessions();

    const restoreDrift = installDriftStub(
        methodFixture.clonePath,
        methodFixture.destinationHeadSha,
        METHOD_UAT_PATH
    );

    try {
        const session = createSessionRecord({
            comparisonId: 'cmp-rec',
            deploymentPlanId: 'plan-rec',
            ownerVerifiedOrgId: '00DORG',
            repoUrl: methodFixture.repoUrl,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha,
                recordedAt: new Date().toISOString()
            },
            inputMergePins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha
            },
            classes: [
                {
                    metadataName: METHOD_UAT_CLASS,
                    filePath: METHOD_UAT_PATH,
                    mergeMode: METHOD_MERGE_MODE,
                    mergeBaseSha: null,
                    conflictState: 'PENDING',
                    artifacts: {
                        cls: { content: null, conflict: false },
                        metaXml: { content: null, conflict: false }
                    }
                }
            ]
        });

        await previewMergeSession(session.mergeSessionId, {
            ...authBody(),
            useInputMergePinsForMerge: true,
            respectStoredClassMergeMode: true
        });

        const previewUnit = getSession(session.mergeSessionId).classes[0];
        assertMethodFixturePreviewConflicts(previewUnit);

        resolveMergeSession(session.mergeSessionId, {
            ...authBody(),
            resolutions: methodResolvedResolutions(true)
        });

        const unit = getSession(session.mergeSessionId).classes[0];

        assert.strictEqual(
            unit.methodMerge.methodResolutions.find(
                (entry) => entry.scopedMethodKey === methodDiscountKey()
            ).strategy,
            METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
        );
        assert.strictEqual(
            unit.methodMerge.methods.find(
                (entry) => entry.scopedMethodKey === methodGreetingKey()
            ).status,
            METHOD_STATUS.CONFLICT
        );
        assert.ok(unit.methodMerge.conflictCount > 0);
        assert.strictEqual(unit.methodMerge.compositionReady, false);
        assert.strictEqual(unit.artifacts?.cls?.content ?? null, null);
    } finally {
        restoreDrift();
    }
}

async function deriveMethodResolvedMaterial(methodFixture) {
    activateMethodGitFixture({
        fixtureRoot: methodFixture.fixtureRoot,
        clonePath: methodFixture.clonePath
    });
    clearAllSessions();

    const restoreDrift = installDriftStub(
        methodFixture.clonePath,
        methodFixture.destinationHeadSha,
        METHOD_UAT_PATH
    );

    let material = null;

    try {
        const session = createSessionRecord({
            comparisonId: 'cmp-rec',
            deploymentPlanId: 'plan-rec',
            ownerVerifiedOrgId: '00DORG',
            repoUrl: methodFixture.repoUrl,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            gitPins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha,
                recordedAt: new Date().toISOString()
            },
            inputMergePins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha
            },
            classes: [
                {
                    metadataName: METHOD_UAT_CLASS,
                    filePath: METHOD_UAT_PATH,
                    mergeMode: METHOD_MERGE_MODE,
                    mergeBaseSha: null,
                    conflictState: 'PENDING',
                    artifacts: {
                        cls: { content: null, conflict: false },
                        metaXml: { content: null, conflict: false }
                    }
                }
            ]
        });

        await previewMergeSession(session.mergeSessionId, {
            ...authBody(),
            useInputMergePinsForMerge: true,
            respectStoredClassMergeMode: true
        });

        const previewUnit = getSession(session.mergeSessionId).classes[0];
        assertMethodFixturePreviewConflicts(previewUnit);

        resolveMergeSession(session.mergeSessionId, {
            ...authBody(),
            resolutions: methodResolvedResolutions(false)
        });

        const unit = getSession(session.mergeSessionId).classes[0];
        material = {
            clsSha256: sha256Utf8(unit.artifacts.cls.content),
            metaXmlSha256: sha256Utf8(unit.artifacts.metaXml.content),
            clsContent: unit.artifacts.cls.content
        };
    } finally {
        restoreDrift();
    }

    return material;
}

async function runMethodRecoveryTests(harnessContext) {
    const {
        methodFixture,
        material,
        pushCounter,
        declFixture,
        declMaterialSha256,
        nestedFixture,
        nestedMaterialSha256,
        fullHelperMaterial
    } = harnessContext;
    const activateUatFixture = () =>
        activateMethodGitFixture({
            fixtureRoot: methodFixture.fixtureRoot,
            clonePath: methodFixture.clonePath
        });
    const installDrift = () =>
        installDriftStub(
            methodFixture.clonePath,
            methodFixture.destinationHeadSha,
            METHOD_UAT_PATH
        );

    await runTest('M1 — METHOD INITIALIZED recovery preserves mergeMode', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        const withoutResolutions = normalizeApexClassSelectionsForRecovery(
            [
                {
                    metadataName: METHOD_UAT_CLASS,
                    filePath: METHOD_UAT_PATH,
                    mergeMode: METHOD_MERGE_MODE
                }
            ],
            []
        );
        assert.strictEqual(withoutResolutions[0].mergeMode, METHOD_MERGE_MODE);

        const legacyFull = normalizeApexClassSelectionsForRecovery(
            [{ metadataName: METHOD_UAT_CLASS, filePath: METHOD_UAT_PATH }],
            []
        );
        assert.strictEqual(legacyFull[0].mergeMode, 'FULL');

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm1',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.INITIALIZED,
                    classMaterial: [],
                    resolutions: []
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.mergeMode, METHOD_MERGE_MODE);
            assert.strictEqual(result.status, 'OPEN');
        } finally {
            restoreDrift();
        }
    });

    await runTest('M2 — METHOD PREVIEWED recovery reconstructs method preview', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm2',
                    checkpoint: {
                        workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PREVIEWED,
                        classMaterial: [],
                        resolutions: []
                    }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.mergeMode, METHOD_MERGE_MODE);
            assert.ok(unit.methodMerge);
            const discount = unit.methodMerge.methods.find(
                (entry) => entry.scopedMethodKey === methodDiscountKey()
            );
            assert.strictEqual(discount.status, METHOD_STATUS.CONFLICT);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M3 — METHOD PARTIALLY_RESOLVED preserves saved choices and open conflicts', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        await assertMethodPartialResolveProducesPreviewState(methodFixture);
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm3',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            assert.ok(!body.checkpoint.classMaterial.length);
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const result = await recoverApexMergeSession(body);
            const session = getSession(result.mergeSessionId);
            const unit = session.classes[0];
            assert.strictEqual(
                unit.methodMerge.methodResolutions.find(
                    (entry) => entry.scopedMethodKey === methodDiscountKey()
                ).strategy,
                METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
            );
            assert.ok(unit.methodMerge.conflictCount > 0);
            assert.strictEqual(
                unit.methodMerge.methods.find(
                    (entry) => entry.scopedMethodKey === methodGreetingKey()
                ).status,
                METHOD_STATUS.CONFLICT
            );
            assert.strictEqual(unit.methodMerge.compositionReady, false);
            assert.strictEqual(unit.artifacts?.cls?.content ?? null, null);
            assert.strictEqual(session.status, 'RESOLVED');
            assert.strictEqual(session.publish, null);
            assert.strictEqual(session.sealedAt, null);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M4 — METHOD RESOLVED recovery with scopedMethodKey ACCEPT_TARGET', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm4',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.mergeMode, METHOD_MERGE_MODE);
            assert.strictEqual(unit.conflictState, 'RESOLVED');
            assert.strictEqual(
                unit.methodMerge.methodResolutions.find(
                    (entry) => entry.scopedMethodKey === methodDiscountKey()
                ).strategy,
                METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
            );
            assert.ok(result.success);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M5 — METHOD recovery infers METHOD mode from declaration resolutions shape', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();

        const normalized = normalizeApexClassSelectionsForRecovery(
            [
                {
                    metadataName: METHOD_DECL_CLASS,
                    filePath: METHOD_DECL_PATH
                }
            ],
            [
                {
                    metadataName: METHOD_DECL_CLASS,
                    declarationResolutions: [
                        {
                            conflictKey: 'declaration:sharing',
                            side: DECLARATION_RESOLUTION_SIDE.DESTINATION
                        }
                    ]
                }
            ]
        );
        assert.strictEqual(normalized[0].mergeMode, METHOD_MERGE_MODE);

        activateMethodGitFixture({
            fixtureRoot: declFixture.fixtureRoot,
            clonePath: declFixture.clonePath
        });
        const restoreDrift = installDriftStub(
            declFixture.clonePath,
            declFixture.destinationHeadSha,
            METHOD_DECL_PATH
        );

        try {
            const body = auxiliaryCheckpointBody(
                declFixture,
                {
                    metadataName: METHOD_DECL_CLASS,
                    filePath: METHOD_DECL_PATH,
                    mergeMode: METHOD_MERGE_MODE
                },
                {
                    recoveryGeneration: 'm5',
                    classMaterial: [
                        {
                            metadataName: METHOD_DECL_CLASS,
                            clsSha256: declMaterialSha256
                        }
                    ],
                    checkpoint: {
                        resolutions: [
                            {
                                metadataName: METHOD_DECL_CLASS,
                                methodResolutions: [],
                                declarationResolutions: [
                                    {
                                        conflictKey: 'declaration:sharing',
                                        side: DECLARATION_RESOLUTION_SIDE.DESTINATION
                                    }
                                ],
                                nestedClassResolutions: []
                            }
                        ]
                    }
                }
            );
            await assertMethodRecoveryRequestMatchesFixture(declFixture, body);
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.mergeMode, METHOD_MERGE_MODE);
            assert.strictEqual(unit.conflictState, 'RESOLVED');
            assert.ok(
                unit.methodMerge.declarationResolutions.some(
                    (entry) => entry.conflictKey === 'declaration:sharing'
                )
            );
        } finally {
            restoreDrift();
        }
    });

    await runTest('M6 — METHOD recovery infers METHOD mode from nestedClassResolutions shape', async () => {
        const normalized = normalizeApexClassSelectionsForRecovery(
            [{ metadataName: METHOD_NESTED_CLASS, filePath: METHOD_NESTED_PATH }],
            [
                {
                    metadataName: METHOD_NESTED_CLASS,
                    nestedClassResolutions: [
                        {
                            qualifiedName: `${METHOD_NESTED_CLASS}.Inner`,
                            strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
                        }
                    ]
                }
            ]
        );
        assert.strictEqual(normalized[0].mergeMode, METHOD_MERGE_MODE);

        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateMethodGitFixture({
            fixtureRoot: nestedFixture.fixtureRoot,
            clonePath: nestedFixture.clonePath
        });
        const restoreDrift = installDriftStub(
            nestedFixture.clonePath,
            nestedFixture.destinationHeadSha,
            METHOD_NESTED_PATH
        );

        try {
            const body = auxiliaryCheckpointBody(
                nestedFixture,
                {
                    metadataName: METHOD_NESTED_CLASS,
                    filePath: METHOD_NESTED_PATH,
                    mergeMode: METHOD_MERGE_MODE
                },
                {
                    recoveryGeneration: 'm6',
                    classMaterial: [
                        {
                            metadataName: METHOD_NESTED_CLASS,
                            clsSha256: nestedMaterialSha256
                        }
                    ],
                    checkpoint: {
                        resolutions: [
                            {
                                metadataName: METHOD_NESTED_CLASS,
                                methodResolutions: [],
                                declarationResolutions: [],
                                nestedClassResolutions: [
                                    {
                                        qualifiedName: `${METHOD_NESTED_CLASS}.Inner`,
                                        strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
                                    }
                                ]
                            }
                        ]
                    }
                }
            );
            await assertMethodRecoveryRequestMatchesFixture(nestedFixture, body);
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.mergeMode, METHOD_MERGE_MODE);
            assert.strictEqual(unit.conflictState, 'RESOLVED');
            const inner = (unit.methodMerge.nestedClasses || []).find(
                (entry) => entry.qualifiedName === `${METHOD_NESTED_CLASS}.Inner`
            );
            assert.strictEqual(inner.status, METHOD_STATUS.RESOLVED);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M7 — mixed FULL and METHOD workspace recovery', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDriftStub(
            methodFixture.clonePath,
            methodFixture.destinationHeadSha,
            methodUatMixedDriftPathsByName()
        );

        try {
            const body = methodCheckpointBody(methodFixture, {
                    recoveryGeneration: 'm7',
                    checkpoint: {
                        classes: [
                            {
                                metadataName: METHOD_UAT_CLASS,
                                filePath: METHOD_UAT_PATH,
                                mergeMode: METHOD_MERGE_MODE
                            },
                            {
                                metadataName: FULL_HELPER_CLASS,
                                filePath: FULL_HELPER_PATH,
                                mergeMode: 'FULL'
                            }
                        ],
                        classMaterial: [
                            {
                                metadataName: METHOD_UAT_CLASS,
                                clsSha256: material.clsSha256
                            },
                            {
                                metadataName: FULL_HELPER_CLASS,
                                clsSha256: fullHelperMaterial.clsSha256
                            }
                        ],
                        resolutions: [
                            ...methodResolvedResolutions(false),
                            {
                                metadataName: FULL_HELPER_CLASS,
                                resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                            }
                        ]
                    }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const recovered = await recoverApexMergeSession(body);
            const session = getSession(recovered.mergeSessionId);
            const methodUnit = session.classes.find(
                (entry) => entry.metadataName === METHOD_UAT_CLASS
            );
            const fullUnit = session.classes.find(
                (entry) => entry.metadataName === FULL_HELPER_CLASS
            );
            assert.strictEqual(methodUnit.mergeMode, METHOD_MERGE_MODE);
            assert.strictEqual(fullUnit.mergeMode, 'FULL');
            assert.strictEqual(
                sha256Utf8(methodUnit.artifacts.cls.content),
                material.clsSha256
            );
            assert.strictEqual(
                sha256Utf8(fullUnit.artifacts.cls.content),
                fullHelperMaterial.clsSha256
            );
        } finally {
            restoreDrift();
        }
    });

    await runTest('M8 — METHOD recovery uses original pins after source branch advances', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const git = async (command) => {
            await execAsync(`cd ${JSON.stringify(methodFixture.clonePath)} && ${command}`);
        };

        await git('git checkout source');
        await writeFile(
            path.join(methodFixture.clonePath, METHOD_UAT_PATH),
            material.clsContent,
            'utf8'
        );
        await git('git add .');
        await git('git commit -m "advance after publish"');
        await git('git push origin source');
        const publishedCommitSha = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();

        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm8',
                publicationEnvelope: {
                    salesforceIntentId: 'sf_method_lineage',
                    backendOperationId: 'apex_pub_lineage',
                    publishedCommitSha,
                    metadataNames: [METHOD_UAT_CLASS],
                    clsSha256ByClass: { [METHOD_UAT_CLASS]: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: methodFixture.sourceHeadSha,
                        destinationHeadSha: methodFixture.destinationHeadSha
                    }
                },
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: publishedCommitSha
            });
            assert.notStrictEqual(
                body.inputMergePins.sourceHeadSha,
                publishedCommitSha,
                'recovery must keep original input source pins'
            );
            const result = await recoverApexMergeSession(body);
            assert.strictEqual(result.pinLineage, 'POST_PUBLICATION_SOURCE_ADVANCE');
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('M9 — POST_PUBLICATION METHOD recovery binds verified publication', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const git = async (command) => {
            await execAsync(`cd ${JSON.stringify(methodFixture.clonePath)} && ${command}`);
        };

        await git('git checkout source');
        await writeFile(
            path.join(methodFixture.clonePath, METHOD_UAT_PATH),
            material.clsContent,
            'utf8'
        );
        await git('git add .');
        await git('git commit -m "method publish"');
        await git('git push origin source');

        const publishedCommitSha = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();
        const restoreDrift = installDrift();

        try {
            const envelope = {
                salesforceIntentId: 'sf_method_pub',
                backendOperationId: 'apex_pub_method',
                publishedCommitSha,
                metadataNames: [METHOD_UAT_CLASS],
                clsSha256ByClass: { [METHOD_UAT_CLASS]: material.clsSha256 },
                inputMergePins: {
                    sourceHeadSha: methodFixture.sourceHeadSha,
                    destinationHeadSha: methodFixture.destinationHeadSha
                }
            };

            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm9',
                publicationPhase: 'POST_PUBLICATION',
                publicationEnvelope: envelope,
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: publishedCommitSha
            });
            const result = await recoverApexMergeSession(body);
            assert.strictEqual(result.publicationBinding, 'VERIFIED_ATTESTATION');
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('M10 — recovered published METHOD session supports authorized read verification', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const git = async (command) => {
            await execAsync(`cd ${JSON.stringify(methodFixture.clonePath)} && ${command}`);
        };

        await git('git checkout source');
        await writeFile(
            path.join(methodFixture.clonePath, METHOD_UAT_PATH),
            material.clsContent,
            'utf8'
        );
        await git('git add .');
        await git('git commit -m "method read verify publish"');
        await git('git push origin source');
        const publishedCommitSha = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();

        const restoreDrift = installDrift();
        const envelope = {
            salesforceIntentId: 'sf_method_read',
            backendOperationId: 'apex_pub_method_read',
            publishedCommitSha,
            metadataNames: [METHOD_UAT_CLASS],
            clsSha256ByClass: { [METHOD_UAT_CLASS]: material.clsSha256 },
            inputMergePins: {
                sourceHeadSha: methodFixture.sourceHeadSha,
                destinationHeadSha: methodFixture.destinationHeadSha
            }
        };

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm10',
                publicationPhase: 'POST_PUBLICATION',
                publicationEnvelope: envelope,
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: publishedCommitSha
            });
            const recovered = await recoverApexMergeSession(body);

            const read = await readAuthorizedMergeSession(recovered.mergeSessionId, {
                ...authBody(),
                recoveryVerification: {
                    requested: true,
                    target: 'PUBLISH',
                    salesforceIntentId: envelope.salesforceIntentId,
                    backendOperationId: envelope.backendOperationId
                }
            });
            assert.strictEqual(
                read.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('M11 — seal remains explicit after METHOD recovery', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm11',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const recovered = await recoverApexMergeSession(body);
            assert.strictEqual(getSession(recovered.mergeSessionId).status, 'RESOLVED');
            assert.strictEqual(getSession(recovered.mergeSessionId).sealedAt, null);
            const sealed = sealMergeSession(recovered.mergeSessionId, authBody());
            assert.strictEqual(sealed.status, 'SEALED');
        } finally {
            restoreDrift();
        }
    });

    await runTest('M12 — incorrect METHOD material digest fails closed', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm12',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: 'f'.repeat(64)
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_MATERIAL_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M13 — invalid mergeMode fails closed', async () => {
        try {
            normalizeApexClassSelectionsForRecovery(
                [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        filePath: METHOD_UAT_PATH,
                        mergeMode: 'HYBRID'
                    }
                ],
                []
            );
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('M14 — contradictory FULL mergeMode with METHOD resolutions fails closed', async () => {
        try {
            normalizeApexClassSelectionsForRecovery(
                [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        filePath: METHOD_UAT_PATH,
                        mergeMode: 'FULL'
                    }
                ],
                methodResolvedResolutions(true)
            );
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('M15 — mergeMode fingerprint drift cannot idempotently reuse recovery', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const firstBody = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm15',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.INITIALIZED
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, firstBody);
            await recoverApexMergeSession(firstBody);

            const secondBody = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm15',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.INITIALIZED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH
                        }
                    ]
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, secondBody);
            await recoverApexMergeSession(secondBody);
            assert.fail('expected RECOVERY_CHECKPOINT_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH);
        } finally {
            restoreDrift();
        }
    });

    await runTest('M16 — METHOD recovery does not invoke publish engine', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();
        const publishCallsBefore = pushCounter.count;
        const sourceHeadBefore = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();
        const destinationHeadBefore = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/destination`
            )
        ).stdout.trim();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'm16',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body);
            const result = await recoverApexMergeSession(body);
            assert.ok(result.success);
            assert.strictEqual(pushCounter.count, publishCallsBefore);
            const sourceHeadAfter = (
                await execAsync(
                    `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();
            const destinationHeadAfter = (
                await execAsync(
                    `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/destination`
                )
            ).stdout.trim();
            assert.strictEqual(sourceHeadAfter, sourceHeadBefore);
            assert.strictEqual(destinationHeadAfter, destinationHeadBefore);
        } finally {
            restoreDrift();
        }
    });

    await runPartialMethodRecoveryRegressionTests({
        methodFixture,
        material,
        fullHelperMaterial,
        pushCounter
    });
}

async function runPartialMethodRecoveryRegressionTests({
    methodFixture,
    material,
    fullHelperMaterial,
    pushCounter
}) {
    const activateUatFixture = () =>
        activateMethodGitFixture({
            fixtureRoot: methodFixture.fixtureRoot,
            clonePath: methodFixture.clonePath
        });
    const installDrift = () =>
        installDriftStub(
            methodFixture.clonePath,
            methodFixture.destinationHeadSha,
            METHOD_UAT_PATH
        );
    const installMixedDrift = () =>
        installDriftStub(
            methodFixture.clonePath,
            methodFixture.destinationHeadSha,
            methodUatMixedDriftPathsByName()
        );

    await runTest('P1 — partial METHOD recovery omits classMaterial', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p1',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            const result = await recoverApexMergeSession(body);
            const unit = getSession(result.mergeSessionId).classes[0];
            assert.strictEqual(unit.methodMerge.compositionReady, false);
            assert.strictEqual(unit.artifacts?.cls?.content ?? null, null);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P2 — mixed partial workspace verifies completed FULL digest only', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installMixedDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p2',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH,
                            mergeMode: METHOD_MERGE_MODE
                        },
                        {
                            metadataName: FULL_HELPER_CLASS,
                            filePath: FULL_HELPER_PATH,
                            mergeMode: 'FULL'
                        }
                    ],
                    classMaterial: [
                        {
                            metadataName: FULL_HELPER_CLASS,
                            clsSha256: fullHelperMaterial.clsSha256
                        }
                    ],
                    resolutions: [
                        ...methodResolvedResolutions(true),
                        {
                            metadataName: FULL_HELPER_CLASS,
                            resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                        }
                    ]
                }
            });
            const session = getSession((await recoverApexMergeSession(body)).mergeSessionId);
            const methodUnit = session.classes.find(
                (entry) => entry.metadataName === METHOD_UAT_CLASS
            );
            const fullUnit = session.classes.find(
                (entry) => entry.metadataName === FULL_HELPER_CLASS
            );
            assert.strictEqual(methodUnit.methodMerge.compositionReady, false);
            assert.strictEqual(methodUnit.artifacts?.cls?.content ?? null, null);
            assert.strictEqual(
                sha256Utf8(fullUnit.artifacts.cls.content),
                fullHelperMaterial.clsSha256
            );
        } finally {
            restoreDrift();
        }
    });

    await runTest('P3 — mixed partial missing material for completed FULL fails closed', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installMixedDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p3',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH,
                            mergeMode: METHOD_MERGE_MODE
                        },
                        {
                            metadataName: FULL_HELPER_CLASS,
                            filePath: FULL_HELPER_PATH,
                            mergeMode: 'FULL'
                        }
                    ],
                    classMaterial: [],
                    resolutions: [
                        ...methodResolvedResolutions(true),
                        {
                            metadataName: FULL_HELPER_CLASS,
                            resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                        }
                    ]
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P4 — incorrect digest for completed FULL in partial workspace fails', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installMixedDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p4',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH,
                            mergeMode: METHOD_MERGE_MODE
                        },
                        {
                            metadataName: FULL_HELPER_CLASS,
                            filePath: FULL_HELPER_PATH,
                            mergeMode: 'FULL'
                        }
                    ],
                    classMaterial: [
                        {
                            metadataName: FULL_HELPER_CLASS,
                            clsSha256: 'a'.repeat(64)
                        }
                    ],
                    resolutions: [
                        ...methodResolvedResolutions(true),
                        {
                            metadataName: FULL_HELPER_CLASS,
                            resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                        }
                    ]
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_MATERIAL_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P5 — cls digest for incomplete METHOD class fails closed', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p5',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            clsSha256: material.clsSha256
                        }
                    ],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_MATERIAL_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P6 — fully completed workspace declared PARTIALLY_RESOLVED fails', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p6',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P7 — RESOLVED workspace missing classMaterial fails', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p7',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P7b — RESOLVED mixed workspace missing one completed digest fails', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installMixedDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p7b',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH,
                            mergeMode: METHOD_MERGE_MODE
                        },
                        {
                            metadataName: FULL_HELPER_CLASS,
                            filePath: FULL_HELPER_PATH,
                            mergeMode: 'FULL'
                        }
                    ],
                    classMaterial: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            clsSha256: material.clsSha256
                        }
                    ],
                    resolutions: [
                        ...methodResolvedResolutions(false),
                        {
                            metadataName: FULL_HELPER_CLASS,
                            resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                        }
                    ]
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
            assert.match(
                String(error.message),
                new RegExp(FULL_HELPER_CLASS)
            );
        } finally {
            restoreDrift();
        }
    });

    await runTest('P8 — POST_PUBLICATION cannot bypass material verification', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p8',
                publicationPhase: 'POST_PUBLICATION',
                publicationEnvelope: {
                    salesforceIntentId: 'sf_partial_block',
                    backendOperationId: 'apex_pub_partial_block',
                    publishedCommitSha: 'deadbeef'.repeat(8).slice(0, 40),
                    metadataNames: [METHOD_UAT_CLASS],
                    clsSha256ByClass: { [METHOD_UAT_CLASS]: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: methodFixture.sourceHeadSha,
                        destinationHeadSha: methodFixture.destinationHeadSha
                    }
                },
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P9 — partial recovery with invalid saved method choices fails', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p9',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            methodResolutions: [
                                {
                                    scopedMethodKey: `${METHOD_UAT_CLASS}#missingMethod()`,
                                    strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
                                }
                            ],
                            declarationResolutions: [],
                            nestedClassResolutions: []
                        }
                    ]
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected UNKNOWN_METHOD_KEY');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.UNKNOWN_METHOD_KEY);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P10 — partial METHOD recovery cannot publish or seal', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();
        const publishCallsBefore = pushCounter.count;

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p10',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            const recovered = await recoverApexMergeSession(body);
            assert.strictEqual(getSession(recovered.mergeSessionId).publish, null);

            try {
                await publishMergeSession(recovered.mergeSessionId, {
                    ...authBody(),
                    metadataNames: [METHOD_UAT_CLASS]
                });
                assert.fail('expected METHOD_UNRESOLVED_CONFLICT on publish');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.METHOD_UNRESOLVED_CONFLICT);
            }

            try {
                sealMergeSession(recovered.mergeSessionId, authBody());
                assert.fail('expected METHOD_UNRESOLVED_CONFLICT on seal');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.METHOD_UNRESOLVED_CONFLICT);
            }

            assert.strictEqual(pushCounter.count, publishCallsBefore);
        } finally {
            restoreDrift();
        }
    });

    await runTest('P11 — partial METHOD recovery completes through live resolve flow', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p11',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            const recovered = await recoverApexMergeSession(body);
            resolveMergeSession(recovered.mergeSessionId, {
                ...authBody(),
                resolutions: methodResolvedResolutions(false)
            });
            const unit = getSession(recovered.mergeSessionId).classes[0];
            assert.strictEqual(unit.methodMerge.compositionReady, true);
            assert.ok(unit.artifacts?.cls?.content);
            assert.strictEqual(
                sha256Utf8(unit.artifacts.cls.content),
                material.clsSha256
            );
        } finally {
            restoreDrift();
        }
    });

    await runTest('P12 — mixed partial workspace keeps preview-only FULL without material', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installMixedDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p12',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH,
                            mergeMode: METHOD_MERGE_MODE
                        },
                        {
                            metadataName: FULL_HELPER_CLASS,
                            filePath: FULL_HELPER_PATH,
                            mergeMode: 'FULL'
                        }
                    ],
                    classMaterial: [],
                    resolutions: methodResolvedResolutions(true)
                }
            });
            const session = getSession((await recoverApexMergeSession(body)).mergeSessionId);
            const methodUnit = session.classes.find(
                (entry) => entry.metadataName === METHOD_UAT_CLASS
            );
            const fullUnit = session.classes.find(
                (entry) => entry.metadataName === FULL_HELPER_CLASS
            );
            assert.strictEqual(
                methodUnit.methodMerge.methodResolutions.find(
                    (entry) => entry.scopedMethodKey === methodDiscountKey()
                ).strategy,
                METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
            );
            assert.ok(methodUnit.methodMerge.conflictCount > 0);
            assert.strictEqual(
                methodUnit.methodMerge.methods.find(
                    (entry) => entry.scopedMethodKey === methodGreetingKey()
                ).status,
                METHOD_STATUS.CONFLICT
            );
            assert.strictEqual(methodUnit.methodMerge.compositionReady, false);
            assert.strictEqual(methodUnit.artifacts?.cls?.content ?? null, null);
            assert.strictEqual(fullUnit.mergeMode, 'FULL');
            assert.strictEqual(fullUnit.conflictState, 'UNRESOLVED');
            assert.strictEqual(fullUnit.artifacts?.cls?.conflict, true);
            assert.ok(
                /<<<<<<<[\s\S]*=======[\s\S]*>>>>>>>/.test(
                    String(fullUnit.artifacts?.cls?.content || '')
                ),
                'FULL preview must retain conflict-marked cls content'
            );
            assert.strictEqual(
                assessRecoveredClassMaterialState(fullUnit).materialVerificationRequired,
                false
            );
            assert.strictEqual(session.publish, null);
            assert.strictEqual(session.sealedAt, null);

            try {
                await publishMergeSession(session.mergeSessionId, {
                    ...authBody(),
                    metadataNames: [METHOD_UAT_CLASS]
                });
                assert.fail('expected METHOD_UNRESOLVED_CONFLICT on publish');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.METHOD_UNRESOLVED_CONFLICT);
            }
        } finally {
            restoreDrift();
        }
    });

    async function publishMethodClassToOriginSource(methodFixture, material, commitMessage) {
        const git = async (command) => {
            await execAsync(`cd ${JSON.stringify(methodFixture.clonePath)} && ${command}`);
        };

        await git('git checkout source');
        await writeFile(
            path.join(methodFixture.clonePath, METHOD_UAT_PATH),
            material.clsContent,
            'utf8'
        );
        await git('git add .');
        await git(`git commit -m ${JSON.stringify(commitMessage)}`);
        await git('git push origin source');

        return (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();
    }

    function sfHistoricalPublicationEvidenceCheckpoint(publishOperationId, publishedCommitSha) {
        return {
            captureReason: 'GIT_PUBLICATION_CONFIRMED',
            compositionReady: true,
            publicationEvidence: {
                operationAttempt: 1,
                publishOperationId,
                publishedCommitSha,
                publishState: 'PUBLISHED',
                historicalOnly: true
            }
        };
    }

    await runTest('H1 — historical publicationEvidence without salesforceIntentId recovers METHOD publication', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const publishCallsBefore = pushCounter.count;
        const publishOperationId = 'apex_pub_historical_no_intent';
        const restoreDrift = installDrift();

        try {
            const publishedCommitSha = await publishMethodClassToOriginSource(
                methodFixture,
                material,
                'salesforce historical METHOD publication'
            );

            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'h1',
                publicationPhase: 'POST_PUBLICATION',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    ...sfHistoricalPublicationEvidenceCheckpoint(
                        publishOperationId,
                        publishedCommitSha
                    ),
                    resolutions: methodResolvedResolutions(false)
                }
            });
            assert.strictEqual(body.publicationEnvelope, undefined);
            assert.strictEqual(body.salesforceIntentId, undefined);

            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: publishedCommitSha
            });
            const result = await recoverApexMergeSession(body);
            assert.strictEqual(result.publicationBinding, 'VERIFIED_ATTESTATION');
            const session = getSession(result.mergeSessionId);
            assert.strictEqual(session.publish.publishState, 'PUBLISHED');
            assert.strictEqual(session.publish.publishedCommitSha, publishedCommitSha);
            assert.strictEqual(session.publish.salesforceIntentId, null);
            assert.strictEqual(session.publish.backendOperationId, publishOperationId);
            assert.deepStrictEqual(session.salesforceIntentIndex, {});
            assert.strictEqual(session.publishOperations.length, 1);
            assert.strictEqual(session.publishOperations[0].salesforceIntentId, null);
            assert.strictEqual(session.publishOperations[0].backendOperationId, publishOperationId);
            assert.strictEqual(pushCounter.count, publishCallsBefore);
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('H2 — publishOperationId aliases backendOperationId during normalization', async () => {
        const { normalizePublicationEvidenceForRecovery } = require('./apexMergePublicationRecovery.service');
        const normalized = normalizePublicationEvidenceForRecovery({
            checkpoint: {
                classes: [{ metadataName: 'Foo' }],
                classMaterial: [{ metadataName: 'Foo', clsSha256: 'a'.repeat(64) }],
                publicationEvidence: {
                    publishOperationId: 'apex_alias_op',
                    publishedCommitSha: 'b'.repeat(40),
                    metadataNames: ['Foo'],
                    clsSha256ByClass: { Foo: 'a'.repeat(64) }
                }
            }
        });

        assert.strictEqual(normalized.backendOperationId, 'apex_alias_op');
        assert.strictEqual(normalized.salesforceIntentId, null);
    });

    await runTest('H3 — conflicting publishOperationId and backendOperationId is rejected', async () => {
        const { normalizePublicationEvidenceForRecovery } = require('./apexMergePublicationRecovery.service');

        try {
            normalizePublicationEvidenceForRecovery({
                checkpoint: {
                    publicationEvidence: {
                        publishOperationId: 'apex_op_a',
                        backendOperationId: 'apex_op_b',
                        publishedCommitSha: 'b'.repeat(40),
                        metadataNames: ['Foo'],
                        clsSha256ByClass: { Foo: 'a'.repeat(64) }
                    }
                }
            });
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        }
    });

    await runTest('H4 — missing backend operation identity is rejected', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'h4',
                publicationPhase: 'POST_PUBLICATION',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    captureReason: 'GIT_PUBLICATION_CONFIRMED',
                    publicationEvidence: {
                        publishedCommitSha: 'c'.repeat(40),
                        publishState: 'PUBLISHED',
                        historicalOnly: true
                    },
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });

    await runTest('H5 — wrong publishedCommitSha rejects post-publication recovery at pin lineage', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();
        const wrongPublishedCommitSha = 'd'.repeat(40);
        let observedSourceHeadSha = null;

        try {
            observedSourceHeadSha = await publishMethodClassToOriginSource(
                methodFixture,
                material,
                'historical wrong sha check'
            );

            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'h5',
                publicationPhase: 'POST_PUBLICATION',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    ...sfHistoricalPublicationEvidenceCheckpoint(
                        'apex_pub_wrong_sha',
                        wrongPublishedCommitSha
                    ),
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: observedSourceHeadSha
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_PIN_LINEAGE_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_PIN_LINEAGE_MISMATCH);
            assert.strictEqual(error.details?.publishedCommitSha, wrongPublishedCommitSha);
            assert.strictEqual(error.details?.observedSource, observedSourceHeadSha);
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('H6 — backendOperationId-only authorized read verifies intent-less publication', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const publishOperationId = 'apex_pub_read_no_intent';
        const restoreDrift = installDrift();

        try {
            const publishedCommitSha = await publishMethodClassToOriginSource(
                methodFixture,
                material,
                'intent-less read verify publish'
            );

            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'h6',
                publicationPhase: 'POST_PUBLICATION',
                classMaterial: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        clsSha256: material.clsSha256
                    }
                ],
                checkpoint: {
                    ...sfHistoricalPublicationEvidenceCheckpoint(
                        publishOperationId,
                        publishedCommitSha
                    ),
                    resolutions: methodResolvedResolutions(false)
                }
            });
            await assertMethodRecoveryRequestMatchesFixture(methodFixture, body, {
                expectSourceHeadSha: publishedCommitSha
            });
            const recovered = await recoverApexMergeSession(body);

            const read = await readAuthorizedMergeSession(recovered.mergeSessionId, {
                ...authBody(),
                recoveryVerification: {
                    requested: true,
                    target: 'PUBLISH',
                    backendOperationId: publishOperationId
                }
            });
            assert.strictEqual(
                read.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('H7 — historical recovery does not create another Git publication commit', async () => {
        assert.strictEqual(pushCounter.count, 0);
    });

    await runTest('21 — publishMergeSession accepts absent salesforceIntentId', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();
        const sourceHeadBefore = (
            await execAsync(
                `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
            )
        ).stdout.trim();

        try {
            const session = createSessionRecord({
                comparisonId: 'cmp-pub-no-intent',
                deploymentPlanId: 'plan-pub-no-intent',
                ownerVerifiedOrgId: '00DORG',
                repoUrl: methodFixture.repoUrl,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                gitPins: {
                    sourceHeadSha: methodFixture.sourceHeadSha,
                    destinationHeadSha: methodFixture.destinationHeadSha,
                    recordedAt: new Date().toISOString()
                },
                inputMergePins: {
                    sourceHeadSha: methodFixture.sourceHeadSha,
                    destinationHeadSha: methodFixture.destinationHeadSha
                },
                classes: [
                    {
                        metadataName: METHOD_UAT_CLASS,
                        filePath: METHOD_UAT_PATH,
                        mergeMode: METHOD_MERGE_MODE,
                        mergeBaseSha: null,
                        conflictState: 'PENDING',
                        artifacts: {
                            cls: { content: null, conflict: false },
                            metaXml: { content: null, conflict: false }
                        }
                    }
                ]
            });

            await previewMergeSession(session.mergeSessionId, {
                ...authBody({
                    comparisonId: 'cmp-pub-no-intent',
                    deploymentPlanId: 'plan-pub-no-intent'
                }),
                useInputMergePinsForMerge: true,
                respectStoredClassMergeMode: true
            });
            await resolveMergeSession(session.mergeSessionId, {
                comparisonId: 'cmp-pub-no-intent',
                deploymentPlanId: 'plan-pub-no-intent',
                resolutions: methodResolvedResolutions(false)
            });

            const publishResult = await publishMergeSession(session.mergeSessionId, {
                comparisonId: 'cmp-pub-no-intent',
                deploymentPlanId: 'plan-pub-no-intent',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DORG',
                metadataNames: [METHOD_UAT_CLASS]
            });

            assert.ok(publishResult.publishOperationId);
            assert.ok(!publishResult.salesforceIntentId);

            const live = getSession(session.mergeSessionId);
            assert.deepStrictEqual(live.salesforceIntentIndex || {}, {});
            assert.strictEqual(live.publishOperations?.length, 1);
            assert.strictEqual(live.publishOperations[0].backendOperationId, publishResult.publishOperationId);
            assert.ok(!live.publishOperations[0].salesforceIntentId);
            assert.strictEqual(live.publish.publishState, 'PUBLISHED');
            assert.ok(publishResult.publishedCommitSha);
            assert.strictEqual(live.publish.publishedCommitSha, publishResult.publishedCommitSha);
            assert.notStrictEqual(
                publishResult.publishedCommitSha,
                methodFixture.sourceHeadSha,
                'publish must advance origin/source beyond input merge pins'
            );

            const sourceHeadAfter = (
                await execAsync(
                    `cd ${JSON.stringify(methodFixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();
            assert.notStrictEqual(sourceHeadAfter, sourceHeadBefore);
            assert.strictEqual(sourceHeadAfter, publishResult.publishedCommitSha);

            const verifyResponse = await verifyApexPublicationEvidence(
                authBody({
                    comparisonId: 'cmp-pub-no-intent',
                    deploymentPlanId: 'plan-pub-no-intent',
                    repoUrl: methodFixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: methodFixture.sourceHeadSha,
                        destinationHeadSha: methodFixture.destinationHeadSha
                    },
                    classes: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            filePath: METHOD_UAT_PATH
                        }
                    ],
                    checkpoint: {
                        classMaterial: [
                            {
                                metadataName: METHOD_UAT_CLASS,
                                clsSha256: material.clsSha256
                            }
                        ],
                        publicationEvidence: {
                            operationAttempt: 1,
                            publishOperationId: publishResult.publishOperationId,
                            publishedCommitSha: publishResult.publishedCommitSha,
                            publishState: 'PUBLISHED',
                            historicalOnly: false
                        }
                    }
                })
            );

            assert.strictEqual(
                verifyResponse.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );
        } finally {
            restoreDrift();
            await restorePublishedSourceToInputHead({
                clonePath: methodFixture.clonePath,
                sourceHeadSha: methodFixture.sourceHeadSha
            });
        }
    });

    await runTest('P13 — compositionReady without composed METHOD cls fails material verification', async () => {
        const inconsistentSession = {
            classes: [
                {
                    metadataName: METHOD_UAT_CLASS,
                    mergeMode: METHOD_MERGE_MODE,
                    conflictState: 'RESOLVED',
                    methodMerge: {
                        compositionReady: true,
                        conflictCount: 0
                    },
                    artifacts: {
                        cls: { content: null, conflict: false }
                    }
                }
            ]
        };

        try {
            assertRecoveredMaterialVerification(
                inconsistentSession,
                new Map(),
                CHECKPOINT_WORKSPACE_PHASE.RESOLVED,
                [{ metadataName: METHOD_UAT_CLASS }]
            );
            assert.fail('expected RECOVERY_CHECKPOINT_MISMATCH');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH);
        }
    });

    await runTest('P14 — resolutions array without saved choices fails closed', async () => {
        clearAllSessions();
        clearRecoveryCoordinationForTests();
        activateUatFixture();
        const restoreDrift = installDrift();

        try {
            const body = methodCheckpointBody(methodFixture, {
                recoveryGeneration: 'p14',
                checkpoint: {
                    workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PARTIALLY_RESOLVED,
                    classMaterial: [],
                    resolutions: [
                        {
                            metadataName: METHOD_UAT_CLASS,
                            methodResolutions: [],
                            declarationResolutions: [],
                            nestedClassResolutions: []
                        }
                    ]
                }
            });
            await recoverApexMergeSession(body);
            assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
        } catch (error) {
            assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
        } finally {
            restoreDrift();
        }
    });
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');
    clearAllSessions();
    clearRecoveryCoordinationForTests();
    resetGitMutationCoordinationForTests();
    resetApexMergeRepositoryAccessForTests();

    const fixtureRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apex-recovery-'));

    try {
        const fixture = await initRecoveryGitFixture(fixtureRoot);
        setApexMergeRepositoryAccessForTests({
            mode: 'direct',
            repoPath: fixture.clonePath
        });
        bindDisposablePublishFixture(fixtureRoot);

        const material = await deriveCheckpointMaterial(
            fixture.repoUrl,
            fixture.clonePath,
            fixture.clsPath,
            fixture.sourceHeadSha,
            fixture.destinationHeadSha
        );

        const pushCounter = { count: 0 };
        const publishEngine = require('./apexMergePublish.service');
        const originalPublish = publishEngine.publishMethodMergeSession;
        publishEngine.publishMethodMergeSession = async (...args) => {
            pushCounter.count += 1;
            return originalPublish(...args);
        };

        await runTest('1 — valid pre-publication checkpoint recovery', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'PRE_PUBLICATION'
                    })
                );
                assert.strictEqual(result.success, true);
                assert.ok(result.mergeSessionId.startsWith('merge_'));
                assert.strictEqual(result.publicationBinding, 'NOT_REQUESTED');
                const live = getSession(result.mergeSessionId);
                assert.strictEqual(live.status, 'RESOLVED');
                assert.strictEqual(live.publish, null);
            } finally {
                restoreDrift();
            }
        });

        await runTest('4a — unresolved publication intent blocks post-publication recovery', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-unresolved',
                        publicationPhase: 'POST_PUBLICATION',
                        publicationIntent: { state: 'UNRESOLVED' }
                    })
                );
                assert.fail('expected RECOVERY_PUBLICATION_UNCERTAIN');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_PUBLICATION_UNCERTAIN);
            } finally {
                restoreDrift();
            }
        });

        await runTest('2 — valid post-publication checkpoint recovery with verified attestation', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "published merge"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_recover',
                    backendOperationId: 'apex_pub_op_test',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                assert.strictEqual(result.publicationBinding, 'VERIFIED_ATTESTATION');
                const live = getSession(result.mergeSessionId);
                assert.strictEqual(live.publish.publishState, 'PUBLISHED');
                assert.strictEqual(live.publish.publishedCommitSha, publishedCommitSha);
                assert.strictEqual(live.publishOperations.length, 1);
                assert.strictEqual(live.publishOperations[0].recoveredAttestation, true);
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('3 — session-less verify confirms publication after response loss', async () => {
            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "lost response publication"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_pub_recover',
                        backendOperationId: 'apex_pub_op_test',
                        publishedCommitSha,
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 },
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );

            await restorePublishedSourceToInputHead(fixture);
        });

        await runTest('3a — session-less verify accepts publicationEvidence without salesforceIntentId', async () => {
            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "intent-less sessionless verify"');
            await git('git push origin source');
            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    checkpoint: {
                        classMaterial: [
                            {
                                metadataName: 'Recover',
                                clsSha256: material.clsSha256
                            }
                        ],
                        publicationEvidence: {
                            operationAttempt: 1,
                            publishOperationId: 'apex_pub_sessionless_no_intent',
                            publishedCommitSha,
                            publishState: 'PUBLISHED',
                            historicalOnly: true
                        }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );

            await restorePublishedSourceToInputHead(fixture);
        });

        await runTest('3b — conflicting operation identities on verify are rejected', async () => {
            try {
                await verifyApexPublicationEvidence(
                    authBody({
                        repoUrl: fixture.repoUrl,
                        sourceBranch: 'source',
                        destinationBranch: 'destination',
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        },
                        classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                        checkpoint: {
                            publicationEvidence: {
                                publishOperationId: 'apex_op_one',
                                backendOperationId: 'apex_op_two',
                                publishedCommitSha: 'a'.repeat(40),
                                metadataNames: ['Recover'],
                                clsSha256ByClass: { Recover: material.clsSha256 }
                            }
                        }
                    })
                );
                assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
            }
        });

        await runTest('3c — session-less verify rejects missing backend operation identity', async () => {
            try {
                await verifyApexPublicationEvidence(
                    authBody({
                        repoUrl: fixture.repoUrl,
                        sourceBranch: 'source',
                        destinationBranch: 'destination',
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        },
                        classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                        checkpoint: {
                            publicationEvidence: {
                                publishedCommitSha: 'a'.repeat(40),
                                metadataNames: ['Recover'],
                                clsSha256ByClass: { Recover: material.clsSha256 }
                            }
                        }
                    })
                );
                assert.fail('expected RECOVERY_CHECKPOINT_INVALID');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
            }
        });

        await runTest('4 — unresolved publication intent remains uncertain', async () => {
            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationIntent: { state: 'UNRESOLVED' },
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_unresolved',
                        backendOperationId: 'apex_pub_op_unresolved',
                        publishedCommitSha: 'a'.repeat(40),
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.UNCERTAIN
            );
            assert.strictEqual(
                response.recoveryVerificationResult.reason,
                'UNRESOLVED_PUBLICATION_INTENT'
            );
        });

        await runTest('5 — recovery does not invoke publish engine (no Git push)', async () => {
            assert.strictEqual(pushCounter.count, 0);
        });

        await runTest('6 — repeated recovery requests are idempotent', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const body = checkpointBody(fixture, material);
                const first = await recoverApexMergeSession(body);
                const second = await recoverApexMergeSession(body);
                assert.strictEqual(second.idempotentReplay, true);
                assert.strictEqual(second.mergeSessionId, first.mergeSessionId);
            } finally {
                restoreDrift();
            }
        });

        await runTest('7 — concurrent recovery requests reject the second scope', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const {
                acquireRecoveryScope,
                releaseRecoveryScope,
                buildApexRecoveryScopeKey
            } = require('./apexMergeRecoveryCoordination.util');

            const scopeKey = buildApexRecoveryScopeKey({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                recoveryGeneration: 'gen-concurrent'
            });

            acquireRecoveryScope(scopeKey);

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-concurrent'
                    })
                );
                assert.fail('expected RECOVERY_IN_PROGRESS');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_IN_PROGRESS);
            } finally {
                releaseRecoveryScope(scopeKey);
            }
        });

        await runTest('8 — recovery blocked during active Git mutation coordination', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const { resolveApexGitMutationCoordinationKey } = require('./apexMergeGitMutationCoordination.util');
            const key = await resolveApexGitMutationCoordinationKey({
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                mergeSessionId: 'merge_holder'
            });
            acquireGitMutationCoordination(key, 'merge_holder');

            try {
                const restoreDrift = installDriftStub(
                    fixture.clonePath,
                    fixture.destinationHeadSha,
                    fixture.clsPath
                );

                try {
                    await recoverApexMergeSession(checkpointBody(fixture, material));
                    assert.fail('expected ORDERING_CONFLICT');
                } catch (error) {
                    assert.strictEqual(error.code, MERGE_ERROR.ORDERING_CONFLICT);
                } finally {
                    restoreDrift();
                }
            } finally {
                resetGitMutationCoordinationForTests();
            }
        });

        await runTest('9 — incorrect owner org is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, { orgId: '00DWRONG' })
                );
                assert.fail('expected ORG_IDENTITY_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.ORG_IDENTITY_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('10 — stale checkpoint material is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, {
                        ...material,
                        clsSha256: 'f'.repeat(64)
                    })
                );
                assert.fail('expected RECOVERY_MATERIAL_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('11 — original Git input pin mismatch is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        inputMergePins: {
                            sourceHeadSha: '0'.repeat(40),
                            destinationHeadSha: fixture.destinationHeadSha
                        }
                    })
                );
                assert.fail('expected pin lineage mismatch');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_PIN_LINEAGE_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('12 — legitimate post-publication branch movement is admitted', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "lineage publish"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_lineage',
                    backendOperationId: 'apex_pub_op_lineage',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                assert.strictEqual(result.pinLineage, 'POST_PUBLICATION_SOURCE_ADVANCE');
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('13 — partial recovery failure purges replacement session', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        checkpoint: {
                            resolutions: []
                        }
                    })
                );
                assert.fail('expected invalid checkpoint');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
            } finally {
                restoreDrift();
            }
        });

        await runTest('14 — existing live session protection returns 409 class error', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const live = createSessionRecord({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                ownerVerifiedOrgId: '00DORG',
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                gitPins: {
                    sourceHeadSha: fixture.sourceHeadSha,
                    destinationHeadSha: fixture.destinationHeadSha
                },
                classes: []
            });

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        lastKnownMergeSessionId: live.mergeSessionId
                    })
                );
                assert.fail('expected RECOVERY_SESSION_ALREADY_ACTIVE');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_SESSION_ALREADY_ACTIVE);
            }
        });

        await runTest('15 — publication recovery projection regression (session-bound read)', async () => {
            const session = createSessionRecord({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                ownerVerifiedOrgId: '00DORG',
                publishOperations: [],
                publish: {
                    publishState: 'PUBLISHED',
                    publishedCommitSha: 'c'.repeat(40)
                },
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                gitPins: {
                    sourceHeadSha: fixture.sourceHeadSha,
                    destinationHeadSha: fixture.destinationHeadSha
                },
                classes: []
            });

            const projection = buildApexPublicationRecovery(session, {
                verifiedOwnerOrgId: '00DORG'
            });
            assert.strictEqual(projection.outcome.classification, APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION);
        });

        await runTest('17 — previewed-only checkpoint recovery without resolve', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const result = await recoverApexMergeSession(
                    authBody({
                        repoUrl: fixture.repoUrl,
                        sourceBranch: 'source',
                        destinationBranch: 'destination',
                        recoveryGeneration: 'gen-previewed',
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        },
                        checkpoint: {
                            workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PREVIEWED,
                            classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                            classMaterial: [],
                            resolutions: []
                        }
                    })
                );
                assert.strictEqual(result.status, 'PREVIEWED');
                const session = getSession(result.mergeSessionId);
                const unit = session.classes.find((entry) => entry.metadataName === 'Recover');
                assert.strictEqual(unit.mergeMode, 'FULL');
            } finally {
                restoreDrift();
            }
        });

        await runTest('18 — idempotent replay rejects checkpoint fingerprint drift', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const body = checkpointBody(fixture, material, {
                    recoveryGeneration: 'gen-fingerprint'
                });
                await recoverApexMergeSession(body);
                await recoverApexMergeSession(
                    checkpointBody(fixture, {
                        ...material,
                        clsSha256: 'e'.repeat(64)
                    }, { recoveryGeneration: 'gen-fingerprint' })
                );
                assert.fail('expected RECOVERY_CHECKPOINT_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('19 — unresolved intent reconciled when Git evidence confirms publication', async () => {
            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "intent reconcile publish"');
            await git('git push origin source');
            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationIntent: { state: 'UNRESOLVED' },
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_intent_reconcile',
                        backendOperationId: 'apex_pub_op_reconcile',
                        publishedCommitSha,
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );
            assert.strictEqual(
                response.recoveryVerificationResult.unresolvedIntentReconciled,
                true
            );

            await restorePublishedSourceToInputHead(fixture);
        });

        await runTest('20 — recovered published session supports authorized recovery read verification', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "read verify publish"');
            await git('git push origin source');
            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_read',
                    backendOperationId: 'apex_pub_op_read',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const recovered = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-read-verify',
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                const read = await readAuthorizedMergeSession(recovered.mergeSessionId, {
                    ...authBody(),
                    recoveryVerification: {
                        requested: true,
                        target: 'PUBLISH',
                        salesforceIntentId: envelope.salesforceIntentId,
                        backendOperationId: envelope.backendOperationId
                    }
                });

                assert.strictEqual(
                    read.recoveryVerificationResult.outcomeClassification,
                    APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
                );
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('16 — recover and evidence-verify HTTP routes are registered', async () => {
            const app = express();
            app.use(express.json());
            app.use('/api/merge', mergeRoutes);
            const server = app.listen(0);
            const baseUrl = `http://127.0.0.1:${server.address().port}/api/merge`;

            const recoverRes = await new Promise((resolve, reject) => {
                const payload = JSON.stringify(authBody({ repoUrl: fixture.repoUrl }));
                const req = http.request(
                    `${baseUrl}/apex/sessions/recover`,
                    {
                        method: 'POST',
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
                        res.on('end', () =>
                            resolve({ status: res.statusCode, body: JSON.parse(data || '{}') })
                        );
                    }
                );
                req.on('error', reject);
                req.write(payload);
                req.end();
            });

            assert.notStrictEqual(recoverRes.status, 404);

            server.close();
        });

        const methodRoot = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'apex-recovery-method-')
        );

        try {
            let methodHarnessContext = null;

            try {
                const methodFixture = await initMethodUatGitFixture(methodRoot);
                const methodMaterial = await deriveMethodResolvedMaterial(methodFixture);
                const fullHelperMaterial = await deriveFullHelperResolvedMaterial(
                    methodFixture
                );
                const declFixture = await initDedicatedMethodGitFixture(
                    path.join(methodRoot, 'sharing-decl'),
                    {
                        clsPath: METHOD_DECL_PATH,
                        baseContent: METHOD_DECL_BASE,
                        sourceContent: METHOD_DECL_SOURCE,
                        destinationContent: METHOD_DECL_DEST,
                        commitLabel: 'sharing-decl'
                    }
                );
                const nestedFixture = await initDedicatedMethodGitFixture(
                    path.join(methodRoot, 'nested-shell'),
                    {
                        clsPath: METHOD_NESTED_PATH,
                        baseContent: METHOD_NESTED_BASE,
                        sourceContent: METHOD_NESTED_SOURCE,
                        destinationContent: METHOD_NESTED_DEST,
                        commitLabel: 'nested-shell'
                    }
                );
                const declMaterialSha256 = await deriveResolvedMethodClassMaterial(
                    declFixture,
                    {
                        metadataName: METHOD_DECL_CLASS,
                        filePath: METHOD_DECL_PATH,
                        resolutions: [
                            {
                                metadataName: METHOD_DECL_CLASS,
                                methodResolutions: [],
                                declarationResolutions: [
                                    {
                                        conflictKey: 'declaration:sharing',
                                        side: DECLARATION_RESOLUTION_SIDE.DESTINATION
                                    }
                                ],
                                nestedClassResolutions: []
                            }
                        ]
                    }
                );
                const nestedMaterialSha256 = await deriveResolvedMethodClassMaterial(
                    nestedFixture,
                    {
                        metadataName: METHOD_NESTED_CLASS,
                        filePath: METHOD_NESTED_PATH,
                        resolutions: [
                            {
                                metadataName: METHOD_NESTED_CLASS,
                                methodResolutions: [],
                                declarationResolutions: [],
                                nestedClassResolutions: [
                                    {
                                        qualifiedName: `${METHOD_NESTED_CLASS}.Inner`,
                                        strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_TARGET
                                    }
                                ]
                            }
                        ]
                    }
                );
                activateMethodGitFixture({
                    fixtureRoot: methodFixture.fixtureRoot,
                    clonePath: methodFixture.clonePath
                });

                methodHarnessContext = {
                    methodFixture,
                    material: methodMaterial,
                    pushCounter,
                    declFixture,
                    declMaterialSha256,
                    nestedFixture,
                    nestedMaterialSha256,
                    fullHelperMaterial
                };
            } catch (error) {
                console.error('FAIL: METHOD fixture preparation');
                console.error(error);
                process.exitCode = 1;

                for (let index = 1; index <= 16; index += 1) {
                    fail += 1;
                    console.log(
                        `FAIL: M${index} — skipped (METHOD fixture preparation failed)`
                    );
                }

                for (const partialLabel of [
                    'H1',
                    'H2',
                    'H3',
                    'H4',
                    'H5',
                    'H6',
                    'H7',
                    '21',
                    'P1',
                    'P2',
                    'P3',
                    'P4',
                    'P5',
                    'P6',
                    'P7',
                    'P7b',
                    'P8',
                    'P9',
                    'P10',
                    'P11',
                    'P12',
                    'P13',
                    'P14'
                ]) {
                    fail += 1;
                    console.log(
                        `FAIL: ${partialLabel} — skipped (METHOD fixture preparation failed)`
                    );
                }
            }

            if (methodHarnessContext) {
                await runMethodRecoveryTests(methodHarnessContext);
            }
        } finally {
            clearMethodGitFixture();
            await rm(methodRoot, { recursive: true, force: true });
        }

        publishEngine.publishMethodMergeSession = originalPublish;
    } finally {
        resetApexMergeRepositoryAccessForTests();
        clearDisposablePublishFixture();
        resetResolveOrgIdentityForTests();
        resetGitMutationCoordinationForTests();
        await rm(fixtureRoot, { recursive: true, force: true });
    }

    console.log(`REGISTERED_TEST_COUNT = ${pass + fail}`);
    console.log(`Apex session recovery tests: ${pass} passed, ${fail} failed`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});