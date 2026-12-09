'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    prepareLwcValidationBindingGate,
    assertPinnedSourceValidationRecordMatches
} = require('../deploymentLwcValidationBinding.service');
const deploymentValidationStatusStore = require('../deploymentValidationStatus.store');
const deploymentCheckOnlyGateService = require('../deploymentCheckOnlyGate.service');
const {
    resolveImmutableSourceCommit,
    listRepositoryFilesAtCommit
} = require('../deploymentWorkspace.service');

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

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

function expectCode(promise, code) {
    return promise.then(
        () => {
            throw new Error(`Expected ${code}`);
        },
        (error) => {
            assert.ok(error instanceof DeploymentLwcBindingError);
            assert.strictEqual(error.code, code);
        }
    );
}

function seedPinnedValidation(sha) {
    const validationId = deploymentValidationStatusStore.createJob();
    deploymentValidationStatusStore.completeJob(validationId, {
        validatedSourceCommitSha: sha,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
        deploymentReadiness: { canDeploy: true },
        deploymentExecution: null
    });
    return validationId;
}

async function initPinRepo(initial = 'payload-v1\n') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-pin-'));
    await execFileAsync('git', ['init', '-b', 'Gym'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 't'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'payload.txt'), initial);
    await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
    const sha = stdout.trim();
    await execFileAsync('git', ['update-ref', 'refs/remotes/origin/Gym', sha], {
        cwd: dir
    });
    return { dir, sha };
}

async function main() {
    deploymentValidationStatusStore.clearAllJobs();

    await run('standalone sourceCommitSha does not trigger incomplete binding', async () => {
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                repoUrl: 'https://github.com/example/repo.git',
                sourceBranch: 'Gym',
                sourceCommitSha: COMMIT_A
            },
            deploymentMode: 'VALIDATE',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, false);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_A);
    });

    await run('deploy without validatedValidationId blocks pinned source', async () => {
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: {
                    repoUrl: 'https://github.com/example/repo.git',
                    sourceBranch: 'Gym',
                    sourceCommitSha: COMMIT_A
                },
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.MISSING_VALIDATED_VALIDATION_ID
        );
    });

    await run('validate A deploy B rejected at gate', async () => {
        const validationId = seedPinnedValidation(COMMIT_A);
        await expectCode(
            Promise.resolve().then(() =>
                assertPinnedSourceValidationRecordMatches(
                    {
                        validatedValidationId: validationId,
                        sourceCommitSha: COMMIT_B
                    },
                    COMMIT_B
                )
            ),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await run('validate A deploy A accepted at gate', async () => {
        const validationId = seedPinnedValidation(COMMIT_A);
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                repoUrl: 'https://github.com/example/repo.git',
                sourceBranch: 'Gym',
                sourceCommitSha: COMMIT_A,
                validatedValidationId: validationId
            },
            deploymentMode: 'DEPLOY',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_A);
    });

    await run('stale pinned source rejected when branch advances past pin', async () => {
        const { dir, sha } = await initPinRepo('authoritative\n');
        fs.writeFileSync(path.join(dir, 'payload.txt'), 'branch-tip\n');
        await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
        await execFileAsync('git', ['commit', '-m', 'tip'], { cwd: dir });
        await execFileAsync('git', ['update-ref', 'refs/remotes/origin/Gym', 'HEAD'], {
            cwd: dir
        });

        await assert.rejects(
            () => resolveImmutableSourceCommit(dir, 'Gym', sha),
            /does not match required commit/i
        );

        fs.rmSync(dir, { recursive: true, force: true });
    });

    await run('pinned source resolves to exact commit at validation workspace entry', async () => {
        const { dir, sha } = await initPinRepo('authoritative\n');
        const resolved = await resolveImmutableSourceCommit(dir, 'Gym', sha);
        assert.strictEqual(resolved.toLowerCase(), sha.toLowerCase());
        const files = await listRepositoryFilesAtCommit(dir, resolved);
        assert.ok(files.some((entry) => entry.endsWith('payload.txt')));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    console.log(
        `deployment pinned source validation handoff tests: ${pass} passed, ${fail} failed`
    );
}

main();