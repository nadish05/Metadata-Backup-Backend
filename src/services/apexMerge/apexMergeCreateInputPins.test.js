'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { exec } = require('child_process');

const execAsync = util.promisify(exec);
const writeFile = util.promisify(fs.writeFile);
const mkdir = util.promisify(fs.mkdir);
const rm = util.promisify(fs.rm);

const { clearAllSessions, getSession } = require('./mergeSession.store');
const { createMergeSession, readAuthorizedMergeSession } = require('./mergeSession.service');
const {
    setApexMergeRepositoryAccessForTests,
    resetApexMergeRepositoryAccessForTests
} = require('./apexMergeGit.service');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { companionMetaPath } = require('./apexMergePaths.util');

const metaXml =
    '<?xml version="1.0"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>59.0</apiVersion></ApexClass>';

function runTest(name, fn) {
    return Promise.resolve()
        .then(() => fn())
        .then(() => console.log(`PASS: ${name}`))
        .catch((error) => {
            console.error(`FAIL: ${name}`);
            console.error(error);
            process.exitCode = 1;
        });
}

function fileRepoUrl(barePath) {
    const normalized = barePath.replace(/\\/g, '/');
    return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

async function initMinimalMergeRepository(fixtureRoot) {
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');
    const clsPath = 'force-app/main/default/classes/Demo.cls';
    const metaPath = companionMetaPath(clsPath);

    await execAsync(`git init --bare ${JSON.stringify(barePath)}`);
    await execAsync(
        `git clone ${JSON.stringify(barePath)} ${JSON.stringify(clonePath)}`
    );

    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(clonePath)} && ${command}`);
    };

    await git('git config user.email "pins@test.local"');
    await git('git config user.name "Pins Test"');
    await git('git config core.autocrlf false');
    await mkdir(path.dirname(path.join(clonePath, clsPath)), { recursive: true });
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Demo { }',
        'utf8'
    );
    await writeFile(path.join(clonePath, metaPath), metaXml, 'utf8');
    await git('git add .');
    await git('git commit -m "base"');
    await git('git branch destination');
    await git('git branch source');
    await git('git checkout source');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Demo { public void src() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "source"');
    await git('git checkout destination');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Demo { public void dest() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "destination"');
    await git('git checkout source');
    await git('git push -u origin source');
    await git('git push origin destination');

    return {
        clonePath,
        repoUrl: fileRepoUrl(barePath)
    };
}

function authBody(extra = {}) {
    return {
        comparisonId: 'cmp-create-pins',
        deploymentPlanId: 'plan-create-pins',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DCREATEPINS',
        ...extra
    };
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DCREATEPINS');

    const root = path.join(os.tmpdir(), `apex-create-input-pins-${Date.now()}`);
    let fixture = null;

    try {
        fixture = await initMinimalMergeRepository(root);
        setApexMergeRepositoryAccessForTests({
            mode: 'direct',
            repoPath: fixture.clonePath
        });

        let created;

        await runTest(
            'create session response includes inputMergePins matching stored session',
            async () => {
                clearAllSessions();

                created = await createMergeSession({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    comparisonId: 'cmp-create-pins',
                    deploymentPlanId: 'plan-create-pins',
                    classes: [{ metadataName: 'Demo' }],
                    refreshToken: 'rt',
                    instanceUrl: 'https://example.my.salesforce.com',
                    orgId: '00DCREATEPINS'
                });

                assert.strictEqual(created.success, true);
                assert.strictEqual(created.status, 'OPEN');
                assert.ok(created.mergeSessionId);
                assert.ok(created.gitPins?.recordedAt);
                assert.ok(created.gitPins.sourceHeadSha);
                assert.ok(created.gitPins.destinationHeadSha);
                assert.ok(created.inputMergePins);
                assert.strictEqual(
                    created.inputMergePins.sourceHeadSha,
                    created.gitPins.sourceHeadSha
                );
                assert.strictEqual(
                    created.inputMergePins.destinationHeadSha,
                    created.gitPins.destinationHeadSha
                );
                assert.strictEqual(created.comparisonId, 'cmp-create-pins');
                assert.strictEqual(created.deploymentPlanId, 'plan-create-pins');
                assert.strictEqual(created.classes.length, 1);
                assert.strictEqual(created.classes[0].metadataName, 'Demo');

                const stored = getSession(created.mergeSessionId);
                assert.deepStrictEqual(created.inputMergePins, {
                    sourceHeadSha: stored.inputMergePins.sourceHeadSha,
                    destinationHeadSha: stored.inputMergePins.destinationHeadSha
                });
                assert.strictEqual(
                    stored.inputMergePins.sourceHeadSha,
                    stored.gitPins.sourceHeadSha
                );
                assert.strictEqual(
                    stored.inputMergePins.destinationHeadSha,
                    stored.gitPins.destinationHeadSha
                );
            }
        );

        await runTest(
            'authorized read returns the same immutable inputMergePins as create',
            async () => {
                const response = await readAuthorizedMergeSession(
                    created.mergeSessionId,
                    authBody()
                );

                assert.deepStrictEqual(
                    response.inputMergePins,
                    created.inputMergePins
                );
                assert.deepStrictEqual(response.gitPins, created.gitPins);
            }
        );
    } finally {
        resetApexMergeRepositoryAccessForTests();
        resetResolveOrgIdentityForTests();
        try {
            await rm(root, { recursive: true, force: true });
        } catch {
            // ignore cleanup errors
        }
    }

    if (process.exitCode) {
        throw new Error('One or more tests failed');
    }

    console.log('All Apex create inputMergePins tests completed.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});