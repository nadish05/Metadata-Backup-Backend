'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LwcMergeSessionError } = require('./lwcMergeSession.errors');
const {
    buildPrePublishInventory,
    stagePublicationPlan,
    verifyStagedIndexMatchesPlan,
    verifyNoChangeBundleTree,
    shouldStageEntry
} = require('./lwcMergePublishStaging.service');
const {
    runGit,
    readIndexEntry,
    readStagedBlobBytes,
    listStagedPaths,
    configureLocalGitIdentity,
    stageBlobAtPath,
    writeGitBlob
} = require('./lwcMergePublishGit.util');
const { shellQuote } = require('../apexMerge/apexMergeGit.service');

let passCount = 0;
let failCount = 0;

const BUNDLE_DIR = 'force-app/main/default/lwc/demo';
const REGISTERED_TEST_COUNT = 17;

function bundlePath(name) {
    return `${BUNDLE_DIR}/${name}`;
}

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

async function initRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-staging-')
    );

    await execFileAsync('git', ['-C', repoPath, 'init'], {
        maxBuffer: 10 * 1024 * 1024
    });
    await configureLocalGitIdentity(repoPath);

    return repoPath;
}

async function commitFiles(repoPath, files, message) {
    for (const [relativePath, content] of Object.entries(files)) {
        const absolute = path.join(repoPath, ...relativePath.split('/'));

        await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
        await fs.promises.writeFile(absolute, content);
    }

    if (Object.keys(files).length) {
        await execFileAsync(
            'git',
            ['-C', repoPath, 'add', '--', ...Object.keys(files)],
            { maxBuffer: 10 * 1024 * 1024 }
        );
    }

    await execFileAsync(
        'git',
        ['-C', repoPath, 'commit', '-m', message, '--allow-empty'],
        { maxBuffer: 10 * 1024 * 1024 }
    );
    return execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD']).then((result) =>
        result.stdout.trim()
    );
}

function artifactMeta(bytes) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

    return {
        finalArtifactSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        finalArtifactByteLength: buffer.length
    };
}

function buildSession(artifacts = new Map()) {
    return { sealedArtifacts: artifacts };
}

function planEntry(overrides) {
    return {
        bundleIdentity: 'demo::bundle',
        bundleDirectory: BUNDLE_DIR,
        relativePath: bundlePath('file.js'),
        proposedAction: PROPOSED_ACTION.MODIFY,
        deleted: false,
        finalGitMode: '100644',
        artifactId: 'art-1',
        ...artifactMeta(Buffer.from('next', 'utf8')),
        ...overrides
    };
}

async function main() {
    await runTest('shouldStageEntry skips delete when source tree already absent', () => {
        assert.strictEqual(
            shouldStageEntry(
                planEntry({ deleted: true, proposedAction: PROPOSED_ACTION.DELETE }),
                { prePublishExists: false }
            ),
            false
        );
        assert.strictEqual(
            shouldStageEntry(
                planEntry({ deleted: true, proposedAction: PROPOSED_ACTION.DELETE }),
                { prePublishExists: true }
            ),
            true
        );
    });

    await runTest('shouldStageEntry skips NO_CHANGE when source already matches', () => {
        const bytes = Buffer.from('same', 'utf8');
        const meta = artifactMeta(bytes);

        assert.strictEqual(
            shouldStageEntry(
                planEntry({
                    proposedAction: PROPOSED_ACTION.NO_CHANGE,
                    ...meta
                }),
                {
                    prePublishExists: true,
                    prePublishSha256: meta.finalArtifactSha256,
                    prePublishByteLength: meta.finalArtifactByteLength,
                    prePublishGitMode: '100644'
                }
            ),
            false
        );
    });

    await runTest('source-absent delete requires no staged diff', async () => {
        const repoPath = await initRepo();
        const head = await commitFiles(repoPath, {}, 'empty');

        const pre = {
            relativePath: bundlePath('gone.js'),
            prePublishExists: false,
            prePublishSha256: null,
            prePublishByteLength: 0,
            prePublishGitMode: null
        };
        const entry = planEntry({
            relativePath: bundlePath('gone.js'),
            deleted: true,
            proposedAction: PROPOSED_ACTION.DELETE,
            artifactId: null
        });

        const changed = await stagePublicationPlan(
            repoPath,
            buildSession(),
            [entry],
            [pre]
        );

        assert.deepStrictEqual(changed, []);
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);
        const index = await readIndexEntry(repoPath, entry.relativePath);

        assert.strictEqual(index.exists, false);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('source-present delete stages removal in index', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('remove-me.js');
        const head = await commitFiles(
            repoPath,
            { [relativePath]: 'remove' },
            'add-remove-me'
        );
        await runGit(repoPath, `checkout ${head}`);

        const pre = (
            await buildPrePublishInventory(repoPath, head, [
                planEntry({
                    relativePath,
                    deleted: true,
                    proposedAction: PROPOSED_ACTION.DELETE,
                    artifactId: null
                })
            ])
        )[0];
        const entry = planEntry({
            relativePath,
            deleted: true,
            proposedAction: PROPOSED_ACTION.DELETE,
            artifactId: null
        });

        const changed = await stagePublicationPlan(
            repoPath,
            buildSession(),
            [entry],
            [pre]
        );

        assert.deepStrictEqual(changed, [relativePath]);
        assert.ok((await listStagedPaths(repoPath)).includes(relativePath));
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);
        assert.strictEqual(
            (await readIndexEntry(repoPath, relativePath)).exists,
            false
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('add file stages blob and verifies index bytes', async () => {
        const repoPath = await initRepo();
        const head = await commitFiles(repoPath, {}, 'empty');
        await runGit(repoPath, `checkout ${head}`);

        const relativePath = bundlePath('new.js');
        const bytes = Buffer.from('brand-new', 'utf8');
        const meta = artifactMeta(bytes);
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.ADD,
            artifactId: 'art-new',
            ...meta
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const session = buildSession(new Map([['art-new', bytes]]));

        const changed = await stagePublicationPlan(repoPath, session, [entry], [pre]);

        assert.deepStrictEqual(changed, [relativePath]);
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('modified file stages and verifies exact bytes', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('mod.js');
        const head = await commitFiles(repoPath, { [relativePath]: 'old' }, 'old');
        await runGit(repoPath, `checkout ${head}`);

        const bytes = Buffer.from('new', 'utf8');
        const meta = artifactMeta(bytes);
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.MODIFY,
            artifactId: 'art-mod',
            ...meta
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const session = buildSession(new Map([['art-mod', bytes]]));
        const changed = await stagePublicationPlan(repoPath, session, [entry], [pre]);

        assert.deepStrictEqual(changed, [relativePath]);
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unchanged NO_CHANGE file produces no staged diff', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('same.js');
        const bytes = Buffer.from('same-content', 'utf8');
        const head = await commitFiles(repoPath, { [relativePath]: bytes }, 'same');
        await runGit(repoPath, `checkout ${head}`);

        const meta = artifactMeta(bytes);
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.NO_CHANGE,
            artifactId: 'art-same',
            ...meta
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const session = buildSession(new Map([['art-same', bytes]]));
        const changed = await stagePublicationPlan(repoPath, session, [entry], [pre]);

        assert.deepStrictEqual(changed, []);
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('mode-only change stages and verifies final mode', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('mode.js');
        const bytes = Buffer.from('mode-test', 'utf8');
        const head = await commitFiles(repoPath, { [relativePath]: bytes }, 'mode');
        await runGit(repoPath, `checkout ${head}`);

        const meta = artifactMeta(bytes);
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.NO_CHANGE,
            artifactId: 'art-mode',
            finalGitMode: '100755',
            ...meta
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const session = buildSession(new Map([['art-mode', bytes]]));
        const changed = await stagePublicationPlan(repoPath, session, [entry], [pre]);

        assert.deepStrictEqual(changed, [relativePath]);
        await verifyStagedIndexMatchesPlan(repoPath, [entry], changed);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verify rejects missing expected staged modification', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('missing-stage.js');
        const head = await commitFiles(repoPath, { [relativePath]: 'old' }, 'old');
        await runGit(repoPath, `checkout ${head}`);

        const bytes = Buffer.from('new', 'utf8');
        const meta = artifactMeta(bytes);
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.MODIFY,
            artifactId: 'art-missing',
            ...meta
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];

        await assert.rejects(
            () => verifyStagedIndexMatchesPlan(repoPath, [entry], [relativePath]),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verify rejects deleted file still present in index', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('still-there.js');
        const head = await commitFiles(repoPath, { [relativePath]: 'stay' }, 'stay');
        await runGit(repoPath, `checkout ${head}`);

        const entry = planEntry({
            relativePath,
            deleted: true,
            proposedAction: PROPOSED_ACTION.DELETE,
            artifactId: null
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const changed = await stagePublicationPlan(
            repoPath,
            buildSession(),
            [entry],
            [pre]
        );

        await stageBlobAtPath(repoPath, relativePath, Buffer.from('stay'), '100644');

        await assert.rejects(
            () => verifyStagedIndexMatchesPlan(repoPath, [entry], changed),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verify rejects unexpected extra staged path', async () => {
        const repoPath = await initRepo();
        const head = await commitFiles(repoPath, {}, 'empty');
        await runGit(repoPath, `checkout ${head}`);

        const entry = planEntry({
            relativePath: bundlePath('planned.js'),
            proposedAction: PROPOSED_ACTION.ADD,
            artifactId: 'art-x',
            ...artifactMeta(Buffer.from('x', 'utf8'))
        });

        await stageBlobAtPath(
            repoPath,
            bundlePath('evil.js'),
            Buffer.from('evil', 'utf8'),
            '100644'
        );

        await assert.rejects(
            () => verifyStagedIndexMatchesPlan(repoPath, [entry], []),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verify rejects staged bytes that do not match manifest', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('bad-bytes.js');
        const head = await commitFiles(repoPath, { [relativePath]: 'old' }, 'old');
        await runGit(repoPath, `checkout ${head}`);

        const manifestBytes = Buffer.from('manifest-bytes', 'utf8');
        const corruptBytes = Buffer.from('manifest-byteX', 'utf8');

        assert.strictEqual(corruptBytes.length, manifestBytes.length);

        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.MODIFY,
            artifactId: 'art-bad',
            ...artifactMeta(manifestBytes)
        });
        const pre = (
            await buildPrePublishInventory(repoPath, head, [entry])
        )[0];
        const session = buildSession(new Map([['art-bad', manifestBytes]]));
        const changed = await stagePublicationPlan(repoPath, session, [entry], [pre]);

        const stagedBefore = await readStagedBlobBytes(repoPath, relativePath);

        assert.deepStrictEqual(stagedBefore, manifestBytes);

        const corruptBlobId = await writeGitBlob(repoPath, corruptBytes);

        await runGit(
            repoPath,
            `update-index --cacheinfo 100644,${corruptBlobId},${shellQuote(
                relativePath
            )}`
        );

        await assert.rejects(
            () => verifyStagedIndexMatchesPlan(repoPath, [entry], changed),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verifyNoChangeBundleTree accepts already-absent deletion', async () => {
        const repoPath = await initRepo();
        const head = await commitFiles(repoPath, {}, 'empty-tree');
        await runGit(repoPath, `checkout ${head}`);

        const entry = planEntry({
            relativePath: bundlePath('absent.js'),
            deleted: true,
            proposedAction: PROPOSED_ACTION.NO_CHANGE,
            artifactId: null
        });

        await verifyNoChangeBundleTree(repoPath, head, [entry], runGit);

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest(
        'verifyNoChangeBundleTree rejects deletion still present on source',
        async () => {
            const repoPath = await initRepo();
            const relativePath = bundlePath('still-present.js');
            const head = await commitFiles(
                repoPath,
                { [relativePath]: 'stay' },
                'with-file'
            );
            await runGit(repoPath, `checkout ${head}`);

            const entry = planEntry({
                relativePath,
                deleted: true,
                proposedAction: PROPOSED_ACTION.DELETE,
                artifactId: null
            });

            await assert.rejects(
                () => verifyNoChangeBundleTree(repoPath, head, [entry], runGit),
                (error) =>
                    error.code === LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED
            );

            await fs.promises.rm(repoPath, { recursive: true, force: true });
        }
    );

    await runTest('verifyNoChangeBundleTree rejects incorrect manifest bytes', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('byte-check.js');
        const head = await commitFiles(
            repoPath,
            { [relativePath]: 'actual' },
            'bytes'
        );
        await runGit(repoPath, `checkout ${head}`);

        const bytes = Buffer.from('manifest-not-actual', 'utf8');
        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.NO_CHANGE,
            artifactId: 'art-bc',
            ...artifactMeta(bytes)
        });

        await assert.rejects(
            () => verifyNoChangeBundleTree(repoPath, head, [entry], runGit),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('verifyNoChangeBundleTree rejects incorrect manifest mode', async () => {
        const repoPath = await initRepo();
        const relativePath = bundlePath('mode-check.js');
        const bytes = Buffer.from('#!/usr/bin/env node\n', 'utf8');
        const head = await commitFiles(repoPath, { [relativePath]: bytes }, 'mode');
        await stageBlobAtPath(repoPath, relativePath, bytes, '100755', runGit);
        await runGit(repoPath, 'commit -m "exec"');
        const execHead = (
            await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'])
        ).stdout
            .toString()
            .trim();

        const entry = planEntry({
            relativePath,
            proposedAction: PROPOSED_ACTION.NO_CHANGE,
            artifactId: 'art-mc',
            finalGitMode: '100644',
            ...artifactMeta(bytes)
        });

        await assert.rejects(
            () => verifyNoChangeBundleTree(repoPath, execHead, [entry], runGit),
            (error) => error.code === LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest(
        'verifyNoChangeBundleTree accepts mixed unchanged and absent deletion',
        async () => {
            const repoPath = await initRepo();
            const keepPath = bundlePath('keep.js');
            const head = await commitFiles(
                repoPath,
                { [keepPath]: 'keep\n' },
                'keep-only'
            );
            await runGit(repoPath, `checkout ${head}`);

            const keepBytes = Buffer.from('keep\n', 'utf8');
            const keepEntry = planEntry({
                relativePath: keepPath,
                proposedAction: PROPOSED_ACTION.NO_CHANGE,
                artifactId: 'art-keep',
                ...artifactMeta(keepBytes)
            });
            const absentEntry = planEntry({
                relativePath: bundlePath('gone.js'),
                deleted: true,
                proposedAction: PROPOSED_ACTION.NO_CHANGE,
                artifactId: null
            });

            await verifyNoChangeBundleTree(
                repoPath,
                head,
                [keepEntry, absentEntry],
                runGit
            );

            await fs.promises.rm(repoPath, { recursive: true, force: true });
        }
    );

    console.log(
        `\nLWC publish staging tests: ${passCount} passed, ${failCount} failed, ${passCount + failCount} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();