'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);

const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const {
    verifyPublicationCommitTreeIntegrity,
    verifyRevertCommitTreeIntegrity
} = require('./lwcMergePublishTreeIntegrity.service');
const {
    buildPrePublishInventory,
    stagePublicationPlan
} = require('./lwcMergePublishStaging.service');
const {
    runGit,
    configureLocalGitIdentity,
    revParseHead,
    stageBlobAtPath
} = require('./lwcMergePublishGit.util');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 16;

const BUNDLE = 'force-app/main/default/lwc/sample';
const UNRELATED = 'force-app/main/default/classes/Unrelated.cls';
const MAIN_JS = `${BUNDLE}/main.js`;
const DELETE_ME_JS = `${BUNDLE}/delete-me.js`;
const SIBLING_JS = `${BUNDLE}/sibling.js`;
const ADDED_JS = `${BUNDLE}/added.js`;

async function gitLsTreePath(repoPath, treeRef, filePath) {
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-C', repoPath, 'ls-tree', treeRef, '--', filePath],
            { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
        );

        return String(stdout || '').trim() || null;
    } catch {
        return null;
    }
}

function assertPublishRejectedWithDetails(error, detailsExpect = {}) {
    if (error?.code !== LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED) {
        return false;
    }

    const details = error.details || {};

    if (detailsExpect.missingPaths) {
        for (const entry of detailsExpect.missingPaths) {
            if (!details.missingPaths?.includes(entry)) {
                return false;
            }
        }
    }

    if (detailsExpect.unexpectedPaths) {
        for (const entry of detailsExpect.unexpectedPaths) {
            if (!details.unexpectedPaths?.includes(entry)) {
                return false;
            }
        }
    }

    if (detailsExpect.mismatchedPaths) {
        for (const entry of detailsExpect.mismatchedPaths) {
            if (!details.mismatchedPaths?.includes(entry)) {
                return false;
            }
        }
    }

    if (detailsExpect.parentMismatch && !String(error.message || '').includes('parent')) {
        return false;
    }

    return true;
}

function assertRevertRejectedWithDetails(error, detailsExpect = {}) {
    if (error?.code !== LWC_MERGE_ERROR.REVERT_GIT_ERROR) {
        return false;
    }

    const details = error.details || {};

    if (detailsExpect.missingPaths) {
        for (const entry of detailsExpect.missingPaths) {
            if (!details.missingPaths?.includes(entry)) {
                return false;
            }
        }
    }

    if (detailsExpect.unexpectedPaths) {
        for (const entry of detailsExpect.unexpectedPaths) {
            if (!details.unexpectedPaths?.includes(entry)) {
                return false;
            }
        }
    }

    if (detailsExpect.mismatchedPaths) {
        for (const entry of detailsExpect.mismatchedPaths) {
            if (!details.mismatchedPaths?.includes(entry)) {
                return false;
            }
        }
    }

    return true;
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

async function git(repoPath, args) {
    await execFileAsync('git', ['-C', repoPath, ...args], {
        maxBuffer: 10 * 1024 * 1024
    });
}

async function writeFileUtf8(repoPath, relativePath, content) {
    const absolute = path.join(repoPath, ...relativePath.split('/'));
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true });
    await fs.promises.writeFile(absolute, content, 'utf8');
}

async function commitAll(repoPath, message) {
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', message]);
}

function artifactFromBytes(bytes) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    const artifactId = `art_${crypto.randomUUID()}`;

    return {
        artifactId,
        finalArtifactSha256: crypto
            .createHash('sha256')
            .update(buffer)
            .digest('hex'),
        finalArtifactByteLength: buffer.length,
        bytes: buffer
    };
}

async function createBaseRepository() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-tree-int-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'tree@test.local']);
    await git(repoPath, ['config', 'user.name', 'Tree Integrity Test']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    await writeFileUtf8(repoPath, `${BUNDLE}/main.js`, 'export const v = 1;\n');
    await writeFileUtf8(repoPath, `${BUNDLE}/sibling.js`, 'export const s = 1;\n');
    await writeFileUtf8(repoPath, `${BUNDLE}/delete-me.js`, 'export const d = 1;\n');
    await writeFileUtf8(repoPath, UNRELATED, 'public class Unrelated {}\n');
    await commitAll(repoPath, 'source-base');

    const sourcePin = await revParseHead(repoPath, 'HEAD', runGit);

    return { repoPath, sourcePin };
}

function buildSession(sealedArtifacts, bundles) {
    return {
        sealedArtifacts,
        manifest: {
            bundles: [
                {
                    bundleIdentity: 'sample::bundle',
                    bundleDirectory: BUNDLE,
                    files: bundles
                }
            ]
        }
    };
}

function planEntry(relativePath, artifact, overrides = {}) {
    return {
        bundleIdentity: 'sample::bundle',
        bundleDirectory: BUNDLE,
        relativePath,
        proposedAction: overrides.proposedAction || PROPOSED_ACTION.MODIFY,
        deleted: Boolean(overrides.deleted),
        finalGitMode: overrides.finalGitMode || '100644',
        finalArtifactSha256: artifact?.finalArtifactSha256 || null,
        finalArtifactByteLength: artifact?.finalArtifactByteLength || 0,
        artifactId: artifact?.artifactId || null
    };
}

async function main() {
    await runTest('correct publication tree accepted', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            [planEntry(MAIN_JS, artifact)]
        );
        const plan = [planEntry(MAIN_JS, artifact)];
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await configureLocalGitIdentity(repoPath, runGit);
        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await runGit(repoPath, 'commit -m "publish"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await verifyPublicationCommitTreeIntegrity({
            repoPath,
            sourceParentSha: sourcePin,
            candidateCommitSha: head,
            session,
            plan,
            prePublishInventory: inventory,
            git: runGit
        });

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unexpected committed file addition rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await writeFileUtf8(
            repoPath,
            `${BUNDLE}/unexpected.js`,
            'export const bad = true;\n'
        );
        await git(repoPath, ['add', `${BUNDLE}/unexpected.js`]);
        await runGit(repoPath, 'commit -m "bad"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    unexpectedPaths: [`${BUNDLE}/unexpected.js`]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unexpected unrelated file modification rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await writeFileUtf8(repoPath, UNRELATED, 'public class Changed {}\n');
        await git(repoPath, ['add', UNRELATED]);
        await runGit(repoPath, 'commit -m "bad unrelated"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    mismatchedPaths: [UNRELATED]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unexpected unrelated file deletion rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await git(repoPath, ['rm', UNRELATED]);
        await runGit(repoPath, 'commit -m "delete unrelated"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    missingPaths: [UNRELATED]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unexpected unchanged sibling modification rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await writeFileUtf8(
            repoPath,
            `${BUNDLE}/sibling.js`,
            'export const s = 9;\n'
        );
        await git(repoPath, ['add', `${BUNDLE}/sibling.js`]);
        await runGit(repoPath, 'commit -m "sibling drift"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    mismatchedPaths: [SIBLING_JS]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('missing expected approved addition rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const mainArtifact = artifactFromBytes('export const v = 2;\n');
        const newArtifact = artifactFromBytes('export const added = true;\n');
        const plan = [
            planEntry(`${BUNDLE}/main.js`, mainArtifact),
            planEntry(`${BUNDLE}/new-file.js`, newArtifact)
        ];
        const session = buildSession(
            new Map([
                [mainArtifact.artifactId, mainArtifact.bytes],
                [newArtifact.artifactId, newArtifact.bytes]
            ]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(
            repoPath,
            session,
            [plan[0]],
            [inventory[0]],
            runGit
        );
        await runGit(repoPath, 'commit -m "missing add"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    missingPaths: [`${BUNDLE}/new-file.js`]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('incorrect approved file deletion rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const plan = [
            planEntry(DELETE_ME_JS, null, {
                deleted: true,
                proposedAction: PROPOSED_ACTION.DELETE
            })
        ];
        const session = buildSession(new Map(), plan);
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        assert.ok(
            await gitLsTreePath(repoPath, sourcePin, DELETE_ME_JS),
            'delete-me.js must exist in source commit (direct ls-tree)'
        );
        assert.ok(inventory[0].prePublishExists);

        await runGit(repoPath, 'commit -m "no delete staged" --allow-empty');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        assert.ok(
            await gitLsTreePath(repoPath, head, DELETE_ME_JS),
            'candidate must retain delete-me.js (direct ls-tree)'
        );

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    unexpectedPaths: [DELETE_ME_JS]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('incorrect committed blob identity rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stageBlobAtPath(
            repoPath,
            `${BUNDLE}/main.js`,
            Buffer.from('export const v = 999;\n', 'utf8'),
            '100644',
            runGit
        );
        await runGit(repoPath, 'commit -m "wrong bytes"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    mismatchedPaths: [MAIN_JS]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('incorrect committed mode rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [
            planEntry(`${BUNDLE}/main.js`, artifact, { finalGitMode: '100644' })
        ];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stageBlobAtPath(
            repoPath,
            `${BUNDLE}/main.js`,
            artifact.bytes,
            '100755',
            runGit
        );
        await runGit(repoPath, 'commit -m "wrong mode"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: sourcePin,
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) =>
                assertPublishRejectedWithDetails(error, {
                    mismatchedPaths: [MAIN_JS]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('unexpected candidate parent rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await runGit(repoPath, 'commit -m "good"');
        const head = await revParseHead(repoPath, 'HEAD', runGit);

        await assert.rejects(
            () =>
                verifyPublicationCommitTreeIntegrity({
                    repoPath,
                    sourceParentSha: 'a'.repeat(40),
                    candidateCommitSha: head,
                    session,
                    plan,
                    prePublishInventory: inventory,
                    git: runGit
                }),
            (error) => assertPublishRejectedWithDetails(error, { parentMismatch: true })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('correct compensating revert tree accepted', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(MAIN_JS, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await runGit(repoPath, 'commit -m "published"');
        const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

        const pre = inventory[0];
        await runGit(repoPath, `checkout ${publishedHead}`);
        await stageBlobAtPath(
            repoPath,
            pre.relativePath,
            Buffer.from('export const v = 1;\n', 'utf8'),
            pre.prePublishGitMode,
            runGit
        );
        await runGit(repoPath, 'commit -m "revert"');
        const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

        const pathInventory = [
            {
                relativePath: pre.relativePath,
                prePublishExists: true,
                prePublishGitBlobId: pre.prePublishGitBlobId,
                prePublishGitMode: pre.prePublishGitMode,
                postPublishExists: true,
                postPublishSha256: artifact.finalArtifactSha256
            }
        ];

        await verifyRevertCommitTreeIntegrity({
            repoPath,
            preRevertHeadSha: publishedHead,
            candidateCommitSha: revertHead,
            affectedPathInventory: pathInventory,
            git: runGit
        });

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('revert that fails to restore original bytes rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await runGit(repoPath, 'commit -m "published"');
        const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

        const pre = inventory[0];
        await stageBlobAtPath(
            repoPath,
            pre.relativePath,
            Buffer.from('export const v = 9;\n', 'utf8'),
            pre.prePublishGitMode,
            runGit
        );
        await runGit(repoPath, 'commit -m "bad revert"');
        const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

        assert.ok(
            await gitLsTreePath(repoPath, revertHead, pre.relativePath),
            'incorrect revert bytes candidate must still contain main.js'
        );
        assert.notStrictEqual(
            (await gitLsTreePath(repoPath, revertHead, pre.relativePath))?.split(/\s+/)[2],
            pre.prePublishGitBlobId
        );

        await assert.rejects(
            () =>
                verifyRevertCommitTreeIntegrity({
                    repoPath,
                    preRevertHeadSha: publishedHead,
                    candidateCommitSha: revertHead,
                    affectedPathInventory: [
                        {
                            relativePath: pre.relativePath,
                            prePublishExists: true,
                            prePublishGitBlobId: pre.prePublishGitBlobId,
                            prePublishGitMode: pre.prePublishGitMode,
                            postPublishExists: true
                        }
                    ],
                    git: runGit
                }),
            (error) =>
                assertRevertRejectedWithDetails(error, {
                    mismatchedPaths: [pre.relativePath]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest('revert that fails to restore original mode rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes(
            Buffer.from('#!/usr/bin/env node\n', 'utf8')
        );
        const runJs = `${BUNDLE}/run.js`;
        const runBytes = Buffer.from('#!/usr/bin/env node\n', 'utf8');
        const plan = [
            planEntry(runJs, artifact, { finalGitMode: '100644' })
        ];

        await stageBlobAtPath(repoPath, runJs, runBytes, '100755', runGit);
        await runGit(repoPath, 'commit -m "add run"');
        const sourcePin2 = await revParseHead(repoPath, 'HEAD', runGit);

        assert.match(
            await gitLsTreePath(repoPath, sourcePin2, runJs),
            /^100755\b/
        );

        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin2,
            plan,
            runGit
        );

        assert.strictEqual(inventory[0].prePublishGitMode, '100755');

        await stageBlobAtPath(repoPath, runJs, artifact.bytes, '100644', runGit);
        await runGit(repoPath, 'commit -m "mode publish"');
        const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

        assert.match(
            await gitLsTreePath(repoPath, publishedHead, runJs),
            /^100644\b/
        );
        assert.notStrictEqual(sourcePin2, publishedHead);

        await runGit(repoPath, 'commit -m "mode revert fail" --allow-empty');
        const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

        assert.match(
            await gitLsTreePath(repoPath, revertHead, runJs),
            /^100644\b/,
            'incorrect revert candidate must retain wrong mode'
        );
        assert.ok(await gitLsTreePath(repoPath, revertHead, runJs));

        await assert.rejects(
            () =>
                verifyRevertCommitTreeIntegrity({
                    repoPath,
                    preRevertHeadSha: publishedHead,
                    candidateCommitSha: revertHead,
                    affectedPathInventory: [
                        {
                            relativePath: runJs,
                            prePublishExists: true,
                            prePublishGitBlobId: inventory[0].prePublishGitBlobId,
                            prePublishGitMode: inventory[0].prePublishGitMode,
                            postPublishExists: true
                        }
                    ],
                    git: runGit
                }),
            (error) =>
                assertRevertRejectedWithDetails(error, {
                    mismatchedPaths: [runJs]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    await runTest(
        'revert that incorrectly preserves a publication-added file rejected',
        async () => {
            const { repoPath, sourcePin } = await createBaseRepository();
            const added = artifactFromBytes('export const added = true;\n');
            const plan = [planEntry(ADDED_JS, added)];
            const session = buildSession(
                new Map([[added.artifactId, added.bytes]]),
                plan
            );
            const inventory = await buildPrePublishInventory(
                repoPath,
                sourcePin,
                plan,
                runGit
            );

            assert.strictEqual(
                await gitLsTreePath(repoPath, sourcePin, ADDED_JS),
                null,
                'added.js must be absent before publication'
            );

            await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
            await runGit(repoPath, 'commit -m "added publish"');
            const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

            assert.ok(
                await gitLsTreePath(repoPath, publishedHead, ADDED_JS),
                'added.js must exist in published commit'
            );

            const affectedPathInventory = [
                {
                    relativePath: ADDED_JS,
                    prePublishExists: false,
                    postPublishExists: true
                }
            ];

            await runGit(repoPath, 'commit -m "noop" --allow-empty');
            const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

            assert.ok(
                await gitLsTreePath(repoPath, revertHead, ADDED_JS),
                'incorrect revert candidate must retain added.js'
            );

            await assert.rejects(
                () =>
                    verifyRevertCommitTreeIntegrity({
                        repoPath,
                        preRevertHeadSha: publishedHead,
                        candidateCommitSha: revertHead,
                        affectedPathInventory,
                        git: runGit
                    }),
                (error) =>
                    assertRevertRejectedWithDetails(error, {
                        unexpectedPaths: [ADDED_JS]
                    })
            );

            await fs.promises.rm(repoPath, { recursive: true, force: true });
        }
    );

    await runTest(
        'revert that overwrites an unaffected later change rejected',
        async () => {
            const { repoPath, sourcePin } = await createBaseRepository();
            const artifact = artifactFromBytes('export const v = 2;\n');
            const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
            const session = buildSession(
                new Map([[artifact.artifactId, artifact.bytes]]),
                plan
            );
            const inventory = await buildPrePublishInventory(
                repoPath,
                sourcePin,
                plan,
                runGit
            );

            await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
            await runGit(repoPath, 'commit -m "publish"');
            const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

            await writeFileUtf8(
                repoPath,
                `${BUNDLE}/sibling.js`,
                'export const s = 99;\n'
            );
            await git(repoPath, ['add', `${BUNDLE}/sibling.js`]);
            await runGit(repoPath, 'commit -m "later sibling"');
            const preRevertHead = await revParseHead(repoPath, 'HEAD', runGit);

            assert.ok(
                await gitLsTreePath(repoPath, preRevertHead, SIBLING_JS),
                'later sibling change must exist on pre-revert HEAD'
            );

            const pre = inventory[0];
            await stageBlobAtPath(
                repoPath,
                pre.relativePath,
                Buffer.from('export const v = 1;\n', 'utf8'),
                pre.prePublishGitMode,
                runGit
            );
            await stageBlobAtPath(
                repoPath,
                SIBLING_JS,
                Buffer.from('export const s = 2;\n', 'utf8'),
                '100644',
                runGit
            );
            await runGit(repoPath, 'commit -m "revert overwrite"');
            const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

            const preRevertSibling = await gitLsTreePath(
                repoPath,
                preRevertHead,
                SIBLING_JS
            );
            const revertSibling = await gitLsTreePath(
                repoPath,
                revertHead,
                SIBLING_JS
            );
            assert.notStrictEqual(preRevertSibling, revertSibling);

            await assert.rejects(
                () =>
                    verifyRevertCommitTreeIntegrity({
                        repoPath,
                        preRevertHeadSha: preRevertHead,
                        candidateCommitSha: revertHead,
                        affectedPathInventory: [
                            {
                                relativePath: pre.relativePath,
                                prePublishExists: true,
                                prePublishGitBlobId: pre.prePublishGitBlobId,
                                prePublishGitMode: pre.prePublishGitMode,
                                postPublishExists: true
                            }
                        ],
                        git: runGit
                    }),
                (error) =>
                    assertRevertRejectedWithDetails(error, {
                        mismatchedPaths: [SIBLING_JS]
                    })
            );

            await fs.promises.rm(repoPath, { recursive: true, force: true });
        }
    );

    await runTest('revert that modifies unrelated metadata rejected', async () => {
        const { repoPath, sourcePin } = await createBaseRepository();
        const artifact = artifactFromBytes('export const v = 2;\n');
        const plan = [planEntry(`${BUNDLE}/main.js`, artifact)];
        const session = buildSession(
            new Map([[artifact.artifactId, artifact.bytes]]),
            plan
        );
        const inventory = await buildPrePublishInventory(
            repoPath,
            sourcePin,
            plan,
            runGit
        );

        await stagePublicationPlan(repoPath, session, plan, inventory, runGit);
        await runGit(repoPath, 'commit -m "publish"');
        const publishedHead = await revParseHead(repoPath, 'HEAD', runGit);

        const pre = inventory[0];
        await stageBlobAtPath(
            repoPath,
            pre.relativePath,
            Buffer.from('export const v = 1;\n', 'utf8'),
            pre.prePublishGitMode,
            runGit
        );
        await writeFileUtf8(repoPath, UNRELATED, 'public class Tampered {}\n');
        await git(repoPath, ['add', UNRELATED]);
        await runGit(repoPath, 'commit -m "revert tamper unrelated"');
        const revertHead = await revParseHead(repoPath, 'HEAD', runGit);

        assert.notStrictEqual(
            await gitLsTreePath(repoPath, publishedHead, UNRELATED),
            await gitLsTreePath(repoPath, revertHead, UNRELATED)
        );

        await assert.rejects(
            () =>
                verifyRevertCommitTreeIntegrity({
                    repoPath,
                    preRevertHeadSha: publishedHead,
                    candidateCommitSha: revertHead,
                    affectedPathInventory: [
                        {
                            relativePath: pre.relativePath,
                            prePublishExists: true,
                            prePublishGitBlobId: pre.prePublishGitBlobId,
                            prePublishGitMode: pre.prePublishGitMode,
                            postPublishExists: true
                        }
                    ],
                    git: runGit
                }),
            (error) =>
                assertRevertRejectedWithDetails(error, {
                    mismatchedPaths: [UNRELATED]
                })
        );

        await fs.promises.rm(repoPath, { recursive: true, force: true });
    });

    console.log(
        `\nTree integrity tests complete: ${passCount}/${REGISTERED_TEST_COUNT} passed, ${failCount} failed`
    );

    if (passCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();