'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    sealLwcMergeSession,
    getLwcMergeSession
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    resetLimitsForTests,
    setLimitsForTests,
    readSessionRaw,
    updateSession,
    SESSION_STATUS
} = require('./lwcMergeSession.store');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');
const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { isEligibleForHistoricalContentInspection } = require('./lwcMergeHistoricalInspection.util');
const { sha256Buffer } = require('./lwcMergeInventory.service');

const COMPONENT = 'lwcMergeE2ETest';
const BUNDLE_ROOT = `force-app/main/default/lwc/${COMPONENT}`;
const MAIN_JS = `${BUNDLE_ROOT}/${COMPONENT}.js`;

const E2E_SOURCE = `import { LightningElement } from 'lwc';

export default class LwcMergeE2ETest extends LightningElement {
    count = 0;
    message = 'Welcome';

    handleGreeting() {
        this.message = 'Hello from Source Org!';
    }

    handleIncrement() {
        this.count += 1;
    }

    handleReset() {
        this.count = 0;
        this.message = 'Welcome';
    }
}
`;

const E2E_DEST = `import { LightningElement } from 'lwc';

export default class LwcMergeE2ETest extends LightningElement {
    count = 0;
    message = 'Welcome';

    handleGreeting() {
        this.message = 'Hello User';
    }

    handleIncrement() {
        this.count += 5;
    }

    handleReset() {
        this.count = 0;
        this.message = 'Welcome';
    }
}
`;

const EXPECTED_COMPOSED = `import { LightningElement } from 'lwc';

export default class LwcMergeE2ETest extends LightningElement {
    count = 0;
    message = 'Welcome';

    handleGreeting() {
        this.message = 'Hello from Source Org!';
    }

    handleIncrement() {
        this.count += 5;
    }

    handleReset() {
        this.count = 0;
        this.message = 'Welcome';
    }
}
`;

const REGISTERED_TEST_COUNT = 25;
let passCount = 0;
let failCount = 0;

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

function sessionAuth(overrides = {}) {
    return {
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DHISTORG',
        comparisonId: overrides.comparisonId || 'cmp-hist',
        deploymentPlanId: overrides.deploymentPlanId || 'plan-hist'
    };
}

function initBothAddedGitRepo() {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-hist-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: repoDir });

    fs.mkdirSync(path.join(repoDir, BUNDLE_ROOT), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'ancestor');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'ancestor'], { cwd: repoDir });

    execFileSync('git', ['branch', 'source'], { cwd: repoDir });
    execFileSync('git', ['checkout', '-b', 'destination'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, MAIN_JS), E2E_DEST);
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'destination'], { cwd: repoDir });
    const destSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8'
    }).trim();

    execFileSync('git', ['checkout', 'source'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, BUNDLE_ROOT), { recursive: true });
    fs.writeFileSync(path.join(repoDir, MAIN_JS), E2E_SOURCE);
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'source'], { cwd: repoDir });
    const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8'
    }).trim();

    execFileSync('git', ['update-ref', 'refs/remotes/origin/source', sourceSha], {
        cwd: repoDir
    });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/destination', destSha], {
        cwd: repoDir
    });

    return { repoDir, sourceSha, destSha };
}

function advanceRemoteBranch(repoDir, branch, mutate) {
    execFileSync('git', ['checkout', branch], { cwd: repoDir });
    mutate(repoDir);
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', `advance-${branch}`], { cwd: repoDir });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8'
    }).trim();
    execFileSync('git', ['update-ref', `refs/remotes/origin/${branch}`, sha], {
        cwd: repoDir
    });
    return sha;
}

async function buildResolvedSealedSession(repoDir, auth) {
    setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    const created = await createLwcMergeSession({
        ...auth,
        repoUrl: 'file://local',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT,
                selectedFilePaths: [MAIN_JS]
            }
        ]
    });

    let session = await previewLwcMergeSession(created.lwcMergeSessionId, {
        ...auth,
        expectedRevision: created.revision
    });

    const mainJs = session.bundles[0].preview.files.find(
        (f) => f.relativePath === MAIN_JS
    );
    const declChoices = ['handleGreeting', 'handleIncrement'].map((name) => {
        const entry = mainJs.methodMergePreview.declarations.find((d) => d.name === name);
        return {
            bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
            relativePath: MAIN_JS,
            declarationId: entry.declarationId,
            strategy:
                name === 'handleGreeting' ? 'ACCEPT_SOURCE' : 'ACCEPT_DESTINATION'
        };
    });

    session = await resolveLwcMergeSession(created.lwcMergeSessionId, {
        ...auth,
        expectedRevision: session.revision,
        declarationChoices: declChoices
    });

    const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...auth,
        expectedRevision: session.revision
    });

    return {
        sessionId: created.lwcMergeSessionId,
        auth,
        revision: sealed.revision,
        sourceSha: readSessionRaw(created.lwcMergeSessionId).gitPins.sourceHeadSha
    };
}

async function readContent(sessionId, auth, revision) {
    return getLwcMergeSession(sessionId, {
        ...auth,
        contentRequest: {
            bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
            relativePath: MAIN_JS,
            expectedRevision: revision
        }
    });
}

function markPublished(sessionId, publishState = LWC_PUBLISH_STATE.PUBLISHED) {
    const session = readSessionRaw(sessionId);
    updateSession(sessionId, {
        publication: {
            ...(session.publication || {}),
            publicationId: session.publication?.publicationId || 'pub-test',
            publishState,
            publishInProgress: false,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            publishedCommitSha: 'c'.repeat(40),
            prePublishSourceHeadSha: session.gitPins.sourceHeadSha,
            prePublishDestinationHeadSha: session.gitPins.destinationHeadSha,
            manifestDigest: session.manifest?.integrityDigest,
            publishedAt: new Date().toISOString()
        }
    });
}

async function main() {
    resetLimitsForTests();
    resetMutationGuardsForTests();

    await runTest('active merge unchanged HEADs returns ACTIVE scope', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const auth = sessionAuth();
            const created = await createLwcMergeSession({
                ...auth,
                repoUrl: 'file://local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [MAIN_JS]
                    }
                ]
            });
            const session = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: created.revision
            });

            const read = await readContent(
                created.lwcMergeSessionId,
                auth,
                session.revision
            );
            assert.strictEqual(read.fileContentPreview.inspectionScope, 'ACTIVE');
            assert.ok(read.fileContentPreview.source.text.includes('Hello from Source'));
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('active merge external source drift rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);
            const auth = sessionAuth();
            const created = await createLwcMergeSession({
                ...auth,
                repoUrl: 'file://local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [MAIN_JS]
                    }
                ]
            });
            const session = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: created.revision
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'drift.txt'), 'x');
            });

            await assert.rejects(
                () => readContent(created.lwcMergeSessionId, auth, session.revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetResolveOrgIdentityForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('active merge external destination drift rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);
            const auth = sessionAuth();
            const created = await createLwcMergeSession({
                ...auth,
                repoUrl: 'file://local',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                bundles: [
                    {
                        metadataName: COMPONENT,
                        bundleDirectory: BUNDLE_ROOT,
                        selectedFilePaths: [MAIN_JS]
                    }
                ]
            });
            const session = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: created.revision
            });
            advanceRemoteBranch(repoDir, 'destination', (dir) => {
                fs.writeFileSync(path.join(dir, 'drift.txt'), 'y');
            });

            await assert.rejects(
                () => readContent(created.lwcMergeSessionId, auth, session.revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetResolveOrgIdentityForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('sealed unpublished session with drift rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'drift.txt'), 'z');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('published session historical read after source HEAD movement', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, MAIN_JS), 'export const drift = true;\n');
            });

            const session = readSessionRaw(sessionId);
            const manifestFile = session.manifest.bundles[0].files.find(
                (f) => f.relativePath === MAIN_JS
            );
            const read = await readContent(sessionId, auth, revision);
            assert.strictEqual(read.fileContentPreview.inspectionScope, 'HISTORICAL');
            assert.strictEqual(
                read.fileContentPreview.proposed.sha256,
                manifestFile.finalArtifactSha256.toLowerCase()
            );
            assert.ok(read.fileContentPreview.source.text.includes('Hello from Source'));
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('reverted session historical read after source HEAD movement', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            const session = readSessionRaw(sessionId);
            updateSession(sessionId, {
                publication: {
                    ...session.publication,
                    revertState: LWC_REVERT_STATE.REVERTED,
                    revertCommitSha: 'd'.repeat(40)
                }
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, MAIN_JS), 'export const afterRevert = 1;\n');
            });

            const read = await readContent(sessionId, auth, revision);
            assert.strictEqual(read.fileContentPreview.inspectionScope, 'HISTORICAL');
            assert.strictEqual(read.fileContentPreview.base.availability, 'ABSENT');
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('NO_CHANGES publication allows historical read with drift', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId, LWC_PUBLISH_STATE.NO_CHANGES);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'noise.txt'), 'n');
            });

            const read = await readContent(sessionId, auth, revision);
            assert.strictEqual(read.fileContentPreview.inspectionScope, 'HISTORICAL');
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('historical read survives unrelated destination movement', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'destination', (dir) => {
                fs.writeFileSync(path.join(dir, MAIN_JS), 'totally different destination\n');
            });

            const read = await readContent(sessionId, auth, revision);
            assert.strictEqual(read.fileContentPreview.inspectionScope, 'HISTORICAL');
            assert.ok(read.fileContentPreview.destination.text.includes('Hello User'));
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('PUBLISH_OUTCOME_UNKNOWN ineligible for historical bypass', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            const session = readSessionRaw(sessionId);
            updateSession(sessionId, {
                publication: {
                    ...(session.publication || {}),
                    publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN,
                    publishInProgress: false
                }
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '1');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('REVERT_OUTCOME_UNKNOWN ineligible even when published', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            const session = readSessionRaw(sessionId);
            updateSession(sessionId, {
                publication: {
                    ...session.publication,
                    revertState: LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN
                }
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '2');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('corrupted sealed artifact rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            const session = readSessionRaw(sessionId);
            const entry = session.manifest.bundles[0].files.find(
                (f) => f.relativePath === MAIN_JS
            );
            const corrupted = new Map(session.sealedArtifacts);
            corrupted.set(entry.artifactId, Buffer.from('corrupt bytes'));
            updateSession(sessionId, { sealedArtifacts: corrupted });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '3');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.INVALID_MANIFEST
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('historical source bytes ignore current branch tip content', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, MAIN_JS), 'export const tip = "changed";\n');
            });

            const read = await readContent(sessionId, auth, revision);
            assert.ok(!read.fileContentPreview.source.text.includes('tip'));
            assert.ok(read.fileContentPreview.source.text.includes('handleGreeting'));
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('stale expected revision rejected on historical read', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '4');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, 1),
                (error) => error.code === LWC_MERGE_ERROR.STALE_REVISION
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('historical read does not change revision or publication evidence', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '5');
            });

            const before = readSessionRaw(sessionId);
            const pubBefore = JSON.stringify(before.publication);

            await readContent(sessionId, auth, revision);

            const after = readSessionRaw(sessionId);
            assert.strictEqual(after.revision, before.revision);
            assert.strictEqual(JSON.stringify(after.publication), pubBefore);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('unauthorized org rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            setResolveOrgIdentityForTests(async () => '00DOTHERORG');

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.ORG_IDENTITY_MISMATCH
            );
        } finally {
            clearAllSessions();
            resetResolveOrgIdentityForTests();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('correlation mismatch rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);

            await assert.rejects(
                () =>
                    readContent(sessionId, { ...auth, comparisonId: 'wrong' }, revision),
                (error) => error.code === LWC_MERGE_ERROR.CORRELATION_MISMATCH
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('expired session rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            setLimitsForTests({ ttlMs: 1, maxAgeMs: 1 });
            updateSession(sessionId, {
                createdAt: new Date(Date.now() - 60_000).toISOString(),
                sealedAt: new Date(Date.now() - 60_000).toISOString()
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.SESSION_NOT_FOUND
            );
        } finally {
            resetLimitsForTests();
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('predicate unit checks reverting and failed states', async () => {
        const session = {
            status: SESSION_STATUS.SEALED,
            manifest: { bundles: [{ bundleIdentity: 'b', files: [{}] }] },
            bundles: [
                {
                    inventory: { files: [{}] },
                    preview: { files: [{}] }
                }
            ],
            sealedArtifacts: new Map(),
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERTING
            }
        };
        assert.strictEqual(isEligibleForHistoricalContentInspection(session), false);
    });

    await runTest('PUBLISH_FAILED ineligible for historical bypass', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            const session = readSessionRaw(sessionId);
            updateSession(sessionId, {
                publication: {
                    ...(session.publication || {}),
                    publishState: LWC_PUBLISH_STATE.PUBLISH_FAILED,
                    publishInProgress: false
                }
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '9');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('missing sealed artifact map entry rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            updateSession(sessionId, { sealedArtifacts: new Map() });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '6');
            });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('invalid bundle identity rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);

            await assert.rejects(
                () =>
                    getLwcMergeSession(sessionId, {
                        ...auth,
                        contentRequest: {
                            bundleId: 'missing::bundle',
                            relativePath: MAIN_JS,
                            expectedRevision: revision
                        }
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNKNOWN_BUNDLE
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('unknown file path rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);

            await assert.rejects(
                () =>
                    getLwcMergeSession(sessionId, {
                        ...auth,
                        contentRequest: {
                            bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                            relativePath: `${BUNDLE_ROOT}/missing.js`,
                            expectedRevision: revision
                        }
                    }),
                (error) => error.code === LWC_MERGE_ERROR.UNKNOWN_FILE
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('historical read does not alter deployment freshRemoteVerification', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            const session = readSessionRaw(sessionId);
            updateSession(sessionId, {
                publication: {
                    publicationId: 'pub-1',
                    publishState: LWC_PUBLISH_STATE.PUBLISHED,
                    revertState: LWC_REVERT_STATE.NOT_REVERTED,
                    freshRemoteVerification: false,
                    verificationScope: 'historical_stored_evidence',
                    publishedCommitSha: 'e'.repeat(40),
                    prePublishSourceHeadSha: session.gitPins.sourceHeadSha,
                    prePublishDestinationHeadSha: session.gitPins.destinationHeadSha
                }
            });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '7');
            });

            const beforePub = readSessionRaw(sessionId).publication.freshRemoteVerification;
            const read = await readContent(sessionId, auth, revision);
            const afterPub = readSessionRaw(sessionId).publication.freshRemoteVerification;
            assert.strictEqual(beforePub, false);
            assert.strictEqual(afterPub, false);
            assert.notStrictEqual(read.publication.freshRemoteVerification, true);
            assert.ok(read.readiness);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('revision bump rejects historical content read', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '10');
            });
            updateSession(sessionId, { revision: revision + 1 });

            await assert.rejects(
                () => readContent(sessionId, auth, revision),
                (error) => error.code === LWC_MERGE_ERROR.STALE_REVISION
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('missing inventory blob fails content read', async () => {
        const { repoDir } = initBothAddedGitRepo();
        try {
            const auth = sessionAuth();
            const { sessionId, revision } = await buildResolvedSealedSession(repoDir, auth);
            markPublished(sessionId);
            const session = readSessionRaw(sessionId);
            const invFile = session.bundles[0].inventory.files.find(
                (f) => f.relativePath === MAIN_JS
            );
            invFile.source.blobId = '0'.repeat(40);
            updateSession(sessionId, { bundles: session.bundles });
            advanceRemoteBranch(repoDir, 'source', (dir) => {
                fs.writeFileSync(path.join(dir, 'x.txt'), '8');
            });

            await assert.rejects(() => readContent(sessionId, auth, revision));
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    console.log(
        `\nHistorical inspection tests: ${passCount} passed, ${failCount} failed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        throw new Error(
            `Test count mismatch: expected ${REGISTERED_TEST_COUNT}, ran ${passCount + failCount}`
        );
    }
}

main();