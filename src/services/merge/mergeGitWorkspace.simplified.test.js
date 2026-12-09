'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const { buildLwcGitWorkspaceStatus } = require('./mergeGitWorkspaceStatus.util');
const {
    performLwcPublishedFileReview,
    performApexPublishedFileReview
} = require('./mergePublishedFileReview.service');
const { performLwcReadOnlyVerification } = require('../lwcMerge/lwcMergePublicationRecovery.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('../lwcMerge/lwcMergeSessionGit.util');
const {
    registerDisposableRepositoryWriteAuthorization,
    resetDisposableRepositoryWriteAuthorization
} = require('../lwcMerge/lwcMergePublishAuth.util');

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

async function initPublishedFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-pub-review-'));
    await execFileAsync('git', ['init', '-b', 'Gym'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 't'], { cwd: dir });

    const bundleDir = path.join(dir, 'force-app', 'main', 'default', 'lwc', 'demo');
    fs.mkdirSync(bundleDir, { recursive: true });
    const content = 'export default class Demo {}\n';
    fs.writeFileSync(path.join(bundleDir, 'demo.js'), content);
    await execFileAsync('git', ['add', '.'], { cwd: dir });
    await execFileAsync('git', ['commit', '-m', 'publish'], { cwd: dir });
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir });
    const sha = stdout.trim();
    const sha256 = crypto.createHash('sha256').update(Buffer.from(content)).digest('hex');
    const rel = 'force-app/main/default/lwc/demo/demo.js';

    return {
        dir,
        sha,
        rel,
        content,
        sha256,
        session: {
            lwcMergeSessionId: 'lwc_merge_test',
            repoUrl: 'https://github.com/example/approved.git',
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            comparisonId: 'cmp',
            deploymentPlanId: 'plan',
            manifest: {
                bundles: [{ bundleIdentity: 'demo', bundleDirectory: 'force-app/main/default/lwc/demo' }]
            },
            publication: {
                publicationId: 'pub_1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: sha,
                observedRemoteHeadSha: sha,
                changedPaths: [rel],
                freshRemoteVerification: true,
                verificationScope: 'fresh_remote_observation',
                reconciliation: {
                    remoteMutationProven: true,
                    currentPathsVerified: true,
                    observedRemoteHeadSha: sha
                },
                pathInventory: [
                    {
                        relativePath: rel,
                        deleted: false,
                        proposedAction: 'MODIFY',
                        prePublishExists: true,
                        prePublishSha256: sha256,
                        postPublishSha256: sha256,
                        postPublishExists: true
                    }
                ]
            }
        }
    };
}

async function main() {
    resetLwcMergeRepositoryAccessForTests();
    resetDisposableRepositoryWriteAuthorization();

    await run('gitWorkspaceStatus marks fresh publish authoritative', () => {
        const status = buildLwcGitWorkspaceStatus({
            sourceBranch: 'Gym',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: 'a'.repeat(40),
                observedRemoteHeadSha: 'a'.repeat(40),
                changedPaths: ['x'],
                freshRemoteVerification: true,
                verificationScope: 'fresh_remote_observation',
                reconciliation: { remoteMutationProven: true, currentPathsVerified: true }
            }
        });
        assert.strictEqual(status.remoteVerificationSucceeded, true);
        assert.strictEqual(status.historicalResponseOnly, false);
    });

    await run('git operation confirmation without salesforceIntentId', async () => {
        const session = {
            lwcMergeSessionId: 'sess',
            gitPins: { sourceHeadSha: 'b'.repeat(40) },
            publication: {
                publishOperationId: 'lwc_pub_op_1',
                publishState: LWC_PUBLISH_STATE.NO_CHANGES,
                reconciliation: { currentPathsVerified: true },
                pathInventory: [{ relativePath: 'x', deleted: false }]
            }
        };

        const result = await performLwcReadOnlyVerification(session, {
            target: 'PUBLISH'
        });
        assert.strictEqual(result.recoveryVerificationResult.authoritativeTerminalResolution, true);
    });

    await run('published-file list reads scope from pathInventory', async () => {
        const fixture = await initPublishedFixture();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        const listed = await performLwcPublishedFileReview(fixture.session, {
            requested: true,
            mode: 'list',
            target: 'PUBLISH'
        });

        assert.strictEqual(listed.publishedFileReview.fileCount, 1);
        assert.strictEqual(
            listed.publishedFileReview.files[0].relativePath,
            fixture.rel
        );
        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('published-file content comes from Git at SHA', async () => {
        const fixture = await initPublishedFixture();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        const content = await performLwcPublishedFileReview(fixture.session, {
            requested: true,
            mode: 'content',
            target: 'PUBLISH',
            relativePath: fixture.rel
        });

        assert.ok(content.publishedFileReview.file.content.includes('export default'));
        assert.strictEqual(content.publishedFileReview.file.exists, true);
        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('unauthorized published-file path rejected', async () => {
        const fixture = await initPublishedFixture();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        await assert.rejects(() =>
            performLwcPublishedFileReview(fixture.session, {
                requested: true,
                mode: 'content',
                target: 'PUBLISH',
                relativePath: '../secrets.env'
            })
        );
        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('published-file content stable when remote branch advances', async () => {
        const fixture = await initPublishedFixture();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        fs.writeFileSync(
            path.join(fixture.dir, 'force-app', 'main', 'default', 'lwc', 'demo', 'drift.js'),
            'export const drift = true;\n'
        );
        await execFileAsync('git', ['add', '.'], { cwd: fixture.dir });
        await execFileAsync('git', ['commit', '-m', 'advance'], { cwd: fixture.dir });

        const content = await performLwcPublishedFileReview(fixture.session, {
            requested: true,
            mode: 'content',
            target: 'PUBLISH',
            relativePath: fixture.rel
        });

        assert.ok(content.publishedFileReview.file.content.includes('export default'));
        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('revert review uses revert commit inventory', async () => {
        const fixture = await initPublishedFixture();
        fixture.session.publication.revertState = LWC_REVERT_STATE.REVERTED;
        fixture.session.publication.revertCommitSha = fixture.sha;
        fixture.session.publication.revertAttemptEvidence = {
            pathInventory: [
                {
                    relativePath: fixture.rel,
                    deleted: false,
                    changeStatus: 'RESTORED'
                }
            ]
        };

        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        const listed = await performLwcPublishedFileReview(fixture.session, {
            requested: true,
            mode: 'list',
            target: 'REVERT'
        });
        assert.strictEqual(listed.publishedFileReview.target, 'REVERT');
        assert.strictEqual(listed.publishedFileReview.commitSha, fixture.sha);
        assert.strictEqual(listed.publishedFileReview.files[0].relativePath, fixture.rel);

        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('Apex published-file list includes class and companion metadata', async () => {
        const listed = await performApexPublishedFileReview(
            {
                repoUrl: 'https://github.com/example/repo.git',
                sourceBranch: 'Gym',
                manifest: { mergeManifestId: 'manifest-1' },
                publish: {
                    publishedCommitSha: 'e'.repeat(40),
                    publishedClasses: [
                        {
                            metadataName: 'Foo',
                            filePath: 'force-app/main/default/classes/Foo.cls'
                        },
                        {
                            metadataName: 'Bar',
                            filePath: 'force-app/main/default/classes/Bar.cls'
                        }
                    ]
                }
            },
            { requested: true, mode: 'list', target: 'PUBLISH' }
        );

        assert.strictEqual(listed.publishedFileReview.fileCount, 4);
        assert.ok(
            listed.publishedFileReview.files.some(
                (file) => file.relativePath.endsWith('Foo.cls-meta.xml')
            )
        );
    });

    await run('wrong commit SHA rejected for published-file review', async () => {
        const fixture = await initPublishedFixture();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        await assert.rejects(() =>
            performLwcPublishedFileReview(fixture.session, {
                requested: true,
                mode: 'list',
                target: 'PUBLISH',
                commitSha: 'c'.repeat(40)
            })
        );
        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    console.log(`merge git workspace simplified tests: ${pass} passed, ${fail} failed`);
}

main();