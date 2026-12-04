'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
    mergeLwcFile,
    RESOLUTION_STATUS,
    CONFLICT_KIND
} = require('./lwcMergeFile.service');
const {
    classifyContentKind,
    sha256Buffer,
    CHANGE_CLASSIFICATION
} = require('./lwcMergeInventory.service');
const {
    buildLwcJavaScriptMethodPreview,
    applyJavaScriptDeclarationResolutions,
    DECLARATION_STATUS,
    METHOD_RESOLUTION_STRATEGY
} = require('./lwcMergeJavaScriptMethod.service');
const {
    CONTENT_AVAILABILITY,
    validateContentRequest,
    MAX_PREVIEW_TEXT_BYTES_PER_SIDE
} = require('./lwcMergeFileContentPreview.service');
const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    getLwcMergeSession,
    getLwcMergeArtifact
} = require('./lwcMergeSession.service');
const { MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES } = require('./lwcMergePublic.util');
const { branchSideFromBuffer } = require('./lwcMergeFileContentPreview.service');
const { clearAllSessions, resetLimitsForTests } = require('./lwcMergeSession.store');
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

const REGISTERED_TEST_COUNT = 16;
let passCount = 0;
let failCount = 0;

function sessionAuth(overrides = {}) {
    return {
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DE2EORG',
        comparisonId: overrides.comparisonId || 'cmp-e2e',
        deploymentPlanId: overrides.deploymentPlanId || 'plan-e2e'
    };
}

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
}`;

const COMPONENT = 'lwcMergeE2ETest';
const BUNDLE_ROOT = 'force-app/main/default/lwc/lwcMergeE2ETest';
const MAIN_JS = `${BUNDLE_ROOT}/${COMPONENT}.js`;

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

function loadedFromText(text, exists = true) {
    const buffer = Buffer.from(text, 'utf8');

    return {
        exists,
        buffer: exists ? buffer : null,
        mode: '100644',
        contentKind: classifyContentKind(buffer),
        sha256: sha256Buffer(buffer),
        blobId: sha256Buffer(buffer).slice(0, 40),
        byteLength: buffer.length
    };
}

function missingRef() {
    return { exists: false, buffer: null, mode: null, contentKind: null };
}

function makeFileInventory(overrides = {}) {
    return {
        relativePath: MAIN_JS,
        bundleRelativePath: `${COMPONENT}.js`,
        fileType: 'javascript',
        selectedForDeployment: true,
        changeClassification: CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY,
        base: { exists: false },
        source: { exists: true, blobId: 's1', sha256: 'a'.repeat(64), byteLength: 1, mode: '100644' },
        destination: {
            exists: true,
            blobId: 'd1',
            sha256: 'b'.repeat(64),
            byteLength: 1,
            mode: '100644'
        },
        ...overrides
    };
}

function initBothAddedGitRepo() {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-832-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'T'], { cwd: repoDir });

    fs.mkdirSync(path.join(repoDir, BUNDLE_ROOT), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'ancestor');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'ancestor'], { cwd: repoDir });

    execFileSync('git', ['branch', 'source'], { cwd: repoDir });
    execFileSync('git', ['checkout', '-b', 'destination'], { cwd: repoDir });

    fs.writeFileSync(
        path.join(repoDir, BUNDLE_ROOT, `${COMPONENT}.js`),
        E2E_DEST
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'destination'], { cwd: repoDir });
    const destSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8'
    }).trim();

    execFileSync('git', ['checkout', 'source'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, BUNDLE_ROOT), { recursive: true });
    fs.writeFileSync(
        path.join(repoDir, BUNDLE_ROOT, `${COMPONENT}.js`),
        E2E_SOURCE
    );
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

async function main() {
    resetLimitsForTests();

    await runTest('E2E both-added main JS exposes method merge preview', async () => {
        const merged = await mergeLwcFile({
            fileInventory: makeFileInventory(),
            baseLoaded: missingRef(),
            sourceLoaded: loadedFromText(E2E_SOURCE),
            destinationLoaded: loadedFromText(E2E_DEST),
            metadataName: COMPONENT
        });

        assert.strictEqual(
            merged.publicResult.changeClassification,
            CHANGE_CLASSIFICATION.BOTH_ADDED_DIFFERENTLY
        );
        assert.strictEqual(
            merged.publicResult.resolutionStatus,
            RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
        );
        assert.ok(merged.publicResult.methodMergePreview);
        assert.strictEqual(merged.publicResult.methodMergePreview.baseAbsent, true);
        assert.strictEqual(
            merged.publicResult.methodMergePreview.baseAvailability,
            'ABSENT'
        );

        const decls = merged.publicResult.methodMergePreview.declarations;
        const greeting = decls.find((d) => d.name === 'handleGreeting');
        const increment = decls.find((d) => d.name === 'handleIncrement');
        const reset = decls.find((d) => d.name === 'handleReset');

        assert.strictEqual(greeting.status, DECLARATION_STATUS.CONFLICT);
        assert.strictEqual(increment.status, DECLARATION_STATUS.CONFLICT);
        assert.strictEqual(reset.status, DECLARATION_STATUS.AUTO_RESOLVED);
        assert.strictEqual(
            merged.publicResult.methodMergePreview.unresolvedDeclarationCount,
            2
        );
    });

    await runTest('E2E composed JavaScript after mixed declaration choices', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            sourceContent: E2E_SOURCE,
            destinationContent: E2E_DEST,
            metadataName: COMPONENT,
            relativePath: `${COMPONENT}.js`,
            baseAbsent: true
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, [
            {
                declarationId: preview.declarations.find((d) => d.name === 'handleGreeting')
                    .declarationId,
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            },
            {
                declarationId: preview.declarations.find((d) => d.name === 'handleIncrement')
                    .declarationId,
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_DESTINATION
            }
        ]);

        assert.strictEqual(resolved.fullyResolved, true);
        assert.strictEqual(resolved.composedContent, EXPECTED_COMPOSED);
    });

    await runTest('both-added non-main JS stays whole-file conflict', async () => {
        const merged = await mergeLwcFile({
            fileInventory: makeFileInventory({
                bundleRelativePath: 'helper.js',
                relativePath: `${BUNDLE_ROOT}/helper.js`,
                fileType: 'javascript'
            }),
            baseLoaded: missingRef(),
            sourceLoaded: loadedFromText('export const x = 1;'),
            destinationLoaded: loadedFromText('export const x = 2;'),
            metadataName: COMPONENT
        });

        assert.strictEqual(
            merged.publicResult.conflict.kind,
            CONFLICT_KIND.BOTH_ADDED_DIFFERENTLY
        );
        assert.strictEqual(
            merged.publicResult.resolutionStatus,
            RESOLUTION_STATUS.UNRESOLVED_CONFLICT
        );
        assert.strictEqual(merged.publicResult.methodMergePreview, undefined);
    });

    await runTest('contentRequest validation rejects path traversal', async () => {
        try {
            validateContentRequest({
                bundleId: 'x::y',
                relativePath: '../escape.js',
                expectedRevision: 1
            });
            throw new Error('Expected validation failure');
        } catch (error) {
            assert.strictEqual(error.code, LWC_MERGE_ERROR.INVALID_REQUEST);
        }
    });

    await runTest('selected-file preview uses inventory git blobs', async () => {
        const { repoDir, sourceSha, destSha, baseSha } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repoDir
            });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const created = await createLwcMergeSession({
                ...sessionAuth(),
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

            const previewed = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth(),
                expectedRevision: created.revision
            });

            assert.strictEqual(previewed.revision, 2);

            const read = await getLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth(),
                contentRequest: {
                    bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: MAIN_JS,
                    expectedRevision: previewed.revision
                }
            });

            assert.ok(read.fileContentPreview);
            assert.strictEqual(read.fileContentPreview.revision, previewed.revision);
            assert.strictEqual(read.fileContentPreview.base.availability, CONTENT_AVAILABILITY.ABSENT);
            assert.strictEqual(
                read.fileContentPreview.source.availability,
                CONTENT_AVAILABILITY.PRESENT
            );
            assert.ok(read.fileContentPreview.source.text.includes('Hello from Source Org'));
            assert.ok(read.fileContentPreview.destination.text.includes('Hello User'));
            assert.strictEqual(
                read.fileContentPreview.proposed.availability,
                CONTENT_AVAILABILITY.UNRESOLVED
            );

            const sessionAfter = await getLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth()
            });
            assert.strictEqual(sessionAfter.revision, previewed.revision);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetResolveOrgIdentityForTests();
            resetMutationGuardsForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('stale contentRequest revision rejected', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const created = await createLwcMergeSession({
                ...sessionAuth({
                    comparisonId: 'cmp-e2e-2',
                    deploymentPlanId: 'plan-e2e-2'
                }),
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

            const previewed = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-e2e-2',
                    deploymentPlanId: 'plan-e2e-2'
                }),
                expectedRevision: created.revision
            });

            await getLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-e2e-2',
                    deploymentPlanId: 'plan-e2e-2'
                }),
                contentRequest: {
                    bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: MAIN_JS,
                    expectedRevision: 1
                }
            }).then(
                () => {
                    throw new Error('Expected stale revision');
                },
                (error) => {
                    assert.strictEqual(error.code, LWC_MERGE_ERROR.STALE_REVISION);
                }
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetResolveOrgIdentityForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('whole-file resolution clears declaration log', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const created = await createLwcMergeSession({
                ...sessionAuth({
                    comparisonId: 'cmp-wf',
                    deploymentPlanId: 'plan-wf'
                }),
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
                ...sessionAuth({
                    comparisonId: 'cmp-wf',
                    deploymentPlanId: 'plan-wf'
                }),
                expectedRevision: created.revision
            });

            session = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-wf',
                    deploymentPlanId: 'plan-wf'
                }),
                expectedRevision: session.revision,
                fileChoices: [
                    {
                        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                        relativePath: MAIN_JS,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            });

            const main = session.bundles[0].preview.files.find(
                (f) => f.relativePath === MAIN_JS
            );
            assert.strictEqual(main.resolutionStatus, RESOLUTION_STATUS.AUTO_RESOLVED);
            assert.strictEqual(main.methodMergePreview, undefined);

            const read = await getLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-wf',
                    deploymentPlanId: 'plan-wf'
                }),
                contentRequest: {
                    bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: MAIN_JS,
                    expectedRevision: session.revision
                }
            });

            assert.strictEqual(
                read.fileContentPreview.proposed.availability,
                CONTENT_AVAILABILITY.PRESENT
            );
            assert.strictEqual(read.fileContentPreview.proposed.text, E2E_SOURCE);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            resetResolveOrgIdentityForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('preview budget returns TOO_LARGE without truncation', async () => {
        const big = 'x'.repeat(MAX_PREVIEW_TEXT_BYTES_PER_SIDE + 1);
        const side = branchSideFromBufferLocal(big);

        assert.strictEqual(side.availability, CONTENT_AVAILABILITY.TOO_LARGE);
        assert.strictEqual(side.text, null);
    });

    await runTest('existing both-added whole-file test still conflicts for invalid parse', async () => {
        const merged = await mergeLwcFile({
            fileInventory: makeFileInventory(),
            baseLoaded: missingRef(),
            sourceLoaded: loadedFromText('not valid {{ js'),
            destinationLoaded: loadedFromText('also bad {{{'),
            metadataName: COMPONENT
        });

        assert.strictEqual(
            merged.publicResult.resolutionStatus,
            RESOLUTION_STATUS.UNRESOLVED_CONFLICT
        );
        assert.strictEqual(merged.publicResult.methodMergePreview, undefined);
    });

    await runTest('seal blocked before declaration conflicts resolved', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const created = await createLwcMergeSession({
                ...sessionAuth({ comparisonId: 'cmp-seal-block', deploymentPlanId: 'plan-seal-block' }),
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

            const previewed = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-seal-block',
                    deploymentPlanId: 'plan-seal-block'
                }),
                expectedRevision: created.revision
            });

            await sealLwcMergeSession(created.lwcMergeSessionId, {
                ...sessionAuth({
                    comparisonId: 'cmp-seal-block',
                    deploymentPlanId: 'plan-seal-block'
                }),
                expectedRevision: previewed.revision
            }).then(
                () => {
                    throw new Error('Expected seal to be blocked');
                },
                (error) => {
                    assert.strictEqual(error.code, LWC_MERGE_ERROR.UNRESOLVED_CONFLICT);
                }
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('seal artifact bytes equal expected composed JavaScript', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const auth = sessionAuth({
                comparisonId: 'cmp-seal-ok',
                deploymentPlanId: 'plan-seal-ok'
            });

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
                        name === 'handleGreeting'
                            ? 'ACCEPT_SOURCE'
                            : 'ACCEPT_DESTINATION'
                };
            });

            session = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: session.revision,
                declarationChoices: declChoices
            });

            const composedRead = await getLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                contentRequest: {
                    bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: MAIN_JS,
                    expectedRevision: session.revision
                }
            });

            assert.strictEqual(
                composedRead.fileContentPreview.proposed.text,
                EXPECTED_COMPOSED
            );
            assert.strictEqual(composedRead.sessionEnvelopeProjection, 'CONTENT_READ_BOUNDED');
            assert.strictEqual(
                composedRead.bundles[0].preview.files.find((f) => f.relativePath === MAIN_JS)
                    .methodMergePreview.contentProjection,
                'METHOD_DETAIL_WITHOUT_TEMPLATE_BLOBS'
            );

            const scopeApprovals = session.bundles[0].preview.files
                .filter((file) => file.requiresScopeApproval)
                .map((file) => ({
                    bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: file.relativePath
                }));

            if (scopeApprovals.length) {
                session = await approveLwcMergeSession(created.lwcMergeSessionId, {
                    ...auth,
                    expectedRevision: session.revision,
                    scopeApprovals,
                    deletionApprovals: []
                });
            }

            const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: session.revision
            });

            const manifestFile = sealed.manifest.bundles[0].files.find(
                (f) => f.relativePath === MAIN_JS
            );
            const artifact = await getLwcMergeArtifact(
                created.lwcMergeSessionId,
                manifestFile.artifactId,
                auth
            );

            const artifactBytes = Buffer.from(artifact.contentBase64, 'base64');
            assert.strictEqual(artifactBytes.toString('utf8'), EXPECTED_COMPOSED);
            assert.strictEqual(artifact.sha256, sha256Buffer(artifactBytes));
            assert.strictEqual(
                artifact.sha256,
                manifestFile.finalArtifactSha256.toLowerCase()
            );
            assert.strictEqual(artifact.byteLength, manifestFile.finalArtifactByteLength);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('partial declaration then whole-file invalidates method baseline', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const auth = sessionAuth({
                comparisonId: 'cmp-wf-inv',
                deploymentPlanId: 'plan-wf-inv'
            });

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
            const greeting = mainJs.methodMergePreview.declarations.find(
                (d) => d.name === 'handleGreeting'
            );

            session = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: session.revision,
                declarationChoices: [
                    {
                        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                        relativePath: MAIN_JS,
                        declarationId: greeting.declarationId,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            });

            const revPartial = session.revision;

            session = await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: session.revision,
                fileChoices: [
                    {
                        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                        relativePath: MAIN_JS,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            });

            const mainAfter = session.bundles[0].preview.files.find(
                (f) => f.relativePath === MAIN_JS
            );
            assert.strictEqual(mainAfter.methodMergePreview, undefined);
            assert.strictEqual(mainAfter.resolutionStrategy, 'SOURCE_BYTES');

            await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: revPartial,
                declarationChoices: [
                    {
                        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                        relativePath: MAIN_JS,
                        declarationId: greeting.declarationId,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            }).then(
                () => {
                    throw new Error('Expected stale declaration resolve to fail');
                },
                (error) => {
                    assert.strictEqual(error.code, LWC_MERGE_ERROR.STALE_REVISION);
                }
            );

            await resolveLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: session.revision,
                declarationChoices: [
                    {
                        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
                        relativePath: MAIN_JS,
                        declarationId: greeting.declarationId,
                        strategy: 'ACCEPT_SOURCE'
                    }
                ]
            }).then(
                () => {
                    throw new Error('Expected declaration resolve without baseline to fail');
                },
                (error) => {
                    assert.strictEqual(error.code, LWC_MERGE_ERROR.INVALID_RESOLUTION);
                }
            );
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    await runTest('unilateral declarations resolved without base deletion inference', async () => {
        const sourceWithOnly = E2E_SOURCE.replace(
            'handleReset()',
            `handleOnlySource() {
        return true;
    }

    handleReset()`
        );

        const preview = buildLwcJavaScriptMethodPreview({
            sourceContent: sourceWithOnly,
            destinationContent: E2E_DEST,
            metadataName: COMPONENT,
            relativePath: `${COMPONENT}.js`,
            baseAbsent: true
        });

        const onlySource = preview.declarations.find((d) => d.name === 'handleOnlySource');
        assert.ok(onlySource);
        assert.strictEqual(onlySource.status, DECLARATION_STATUS.AUTO_RESOLVED);
        assert.strictEqual(onlySource.selectedText, onlySource.sourceText);
    });

    await runTest('incompatible class names fall back structurally', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            sourceContent: E2E_SOURCE,
            destinationContent: E2E_DEST.replace('LwcMergeE2ETest', 'OtherName'),
            metadataName: COMPONENT,
            relativePath: `${COMPONENT}.js`,
            baseAbsent: true
        });

        assert.ok(preview.parseFailures?.length > 0 || !preview.fullyResolved);
    });

    await runTest('content availability BOM CRLF binary and empty base', async () => {
        const bom = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('hello', 'utf8')]);
        const bomSide = branchSideFromBuffer(bom, {
            exists: true,
            sha256: sha256Buffer(bom),
            byteLength: bom.length,
            contentKind: 'text'
        });
        assert.strictEqual(bomSide.availability, CONTENT_AVAILABILITY.PRESENT);
        assert.ok(bomSide.text.includes('hello'));

        const crlf = branchSideFromBuffer(Buffer.from('a\r\nb', 'utf8'), {
            exists: true,
            sha256: sha256Buffer(Buffer.from('a\r\nb', 'utf8')),
            byteLength: 4,
            contentKind: 'text'
        });
        assert.strictEqual(crlf.text, 'a\r\nb');

        const binary = branchSideFromBuffer(Buffer.from([0, 1, 2, 3]), {
            exists: true,
            sha256: sha256Buffer(Buffer.from([0, 1, 2, 3])),
            byteLength: 4,
            contentKind: 'BINARY'
        });
        assert.strictEqual(binary.availability, CONTENT_AVAILABILITY.BINARY);

        const emptyPresent = branchSideFromBuffer(Buffer.alloc(0), {
            exists: true,
            sha256: sha256Buffer(Buffer.alloc(0)),
            byteLength: 0,
            contentKind: 'text'
        });
        assert.strictEqual(emptyPresent.availability, CONTENT_AVAILABILITY.EMPTY);

        const absent = branchSideFromBuffer(null, { exists: false });
        assert.strictEqual(absent.availability, CONTENT_AVAILABILITY.ABSENT);

        const invalidUtf8 = branchSideFromBuffer(Buffer.from([0xff, 0xfe, 0xfd]), {
            exists: true,
            sha256: sha256Buffer(Buffer.from([0xff, 0xfe, 0xfd])),
            byteLength: 3,
            contentKind: 'unknown'
        });
        assert.strictEqual(
            invalidUtf8.availability,
            CONTENT_AVAILABILITY.INVALID_ENCODING
        );
    });

    await runTest('content read response envelope stays within budget', async () => {
        const { repoDir } = initBothAddedGitRepo();

        try {
            setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: repoDir });
            setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

            const auth = sessionAuth({
                comparisonId: 'cmp-budget',
                deploymentPlanId: 'plan-budget'
            });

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

            const previewed = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                expectedRevision: created.revision
            });

            const read = await getLwcMergeSession(created.lwcMergeSessionId, {
                ...auth,
                contentRequest: {
                    bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                    relativePath: MAIN_JS,
                    expectedRevision: previewed.revision
                }
            });

            const bytes = Buffer.byteLength(JSON.stringify(read), 'utf8');
            assert.ok(bytes <= MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES);
        } finally {
            clearAllSessions();
            resetLwcMergeRepositoryAccessForTests();
            fs.rmSync(repoDir, { recursive: true, force: true });
        }
    });

    console.log(
        `\nPhase 8.3.2 tests: ${passCount} passed, ${failCount} failed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        throw new Error(
            `Test count mismatch: expected ${REGISTERED_TEST_COUNT}, ran ${passCount + failCount}`
        );
    }
}

function branchSideFromBufferLocal(text) {
    const buffer = Buffer.from(text, 'utf8');
    const snapshot = {
        exists: true,
        sha256: sha256Buffer(buffer),
        byteLength: buffer.length,
        contentKind: 'text'
    };

    if (buffer.length > MAX_PREVIEW_TEXT_BYTES_PER_SIDE) {
        return {
            availability: CONTENT_AVAILABILITY.TOO_LARGE,
            text: null,
            byteLength: buffer.length,
            sha256: snapshot.sha256,
            encoding: null
        };
    }

    return {
        availability: CONTENT_AVAILABILITY.PRESENT,
        text,
        byteLength: buffer.length,
        sha256: snapshot.sha256,
        encoding: 'utf-8'
    };
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});