'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const {
    assertRemoteBranchHeadMatches,
    assertCommitExists,
    resolveImmutableSourceCommit
} = require('../deploymentWorkspace.service');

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

async function initRepoWithBranchHead(content = 'pin-test\n') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-src-'));
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 't'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'payload.txt'), content);
    await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
  await execFileAsync('git', ['branch', '-M', 'Gym'], { cwd: dir });
    await execFileAsync('git', ['update-ref', 'refs/remotes/origin/Gym', 'HEAD'], {
        cwd: dir
    });
    return { dir, sha: stdout.trim() };
}

async function main() {
    await run('pinned SHA resolves to exact commit', async () => {
        const { dir, sha } = await initRepoWithBranchHead();
        const resolved = await resolveImmutableSourceCommit(dir, 'Gym', sha);
        assert.strictEqual(resolved.toLowerCase(), sha.toLowerCase());
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await run('stale branch tip rejects mismatched sourceCommitSha', async () => {
        const { dir, sha } = await initRepoWithBranchHead('v1\n');
        fs.writeFileSync(path.join(dir, 'payload.txt'), 'v2\n');
        await execFileAsync('git', ['add', 'payload.txt'], { cwd: dir });
        await execFileAsync('git', ['commit', '-m', 'advance'], { cwd: dir });
        await execFileAsync('git', ['update-ref', 'refs/remotes/origin/Gym', 'HEAD'], {
            cwd: dir
        });

        await assert.rejects(
            () => assertRemoteBranchHeadMatches(dir, 'Gym', sha),
            /does not match|mismatch|HEAD/i
        );
        fs.rmSync(dir, { recursive: true, force: true });
    });

    await run('missing commit SHA rejected', async () => {
        const { dir } = await initRepoWithBranchHead();
        await assert.rejects(
            () => assertCommitExists(dir, 'f'.repeat(40)),
            /not a valid Git commit/i
        );
        fs.rmSync(dir, { recursive: true, force: true });
    });

    console.log(`deployment pinned source handoff tests: ${pass} passed, ${fail} failed`);
}

main();