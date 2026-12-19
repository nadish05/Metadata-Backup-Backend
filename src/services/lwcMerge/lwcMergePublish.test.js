'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');
const crypto = require('crypto');

const execFileAsync = util.promisify(execFile);
const mkdir = util.promisify(fs.mkdir);
const writeFile = util.promisify(fs.writeFile);
const rm = util.promisify(fs.rm);

const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession,
    publishLwcMergeSession,
    revertLwcMergePublication,
    getLwcMergeArtifact
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    resetLimitsForTests,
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
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const { resetMutationGuardsForTests } = require('./lwcMergeSessionMutation.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { CHANGE_CLASSIFICATION } = require('./lwcMergeInventory.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const {
    publishLwcMergeInRepo,
    assertSealedSessionEligible
} = require('./lwcMergePublish.service');
const { generateOperationId } = require('./lwcMergePublishEvidence.util');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const {
    stageBlobAtPath,
    runGit: lwcPublishRunGit
} = require('./lwcMergePublishGit.util');
const { assertPublishExecutionEligibility } = require('./lwcMergePublishIntegrity.service');
const { getSession } = require('./lwcMergeSession.store');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 13;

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
        maxBuffer: 50 * 1024 * 1024
    });
}

async function listCommitChangedPaths(repoPath, commitSha) {
    const { stdout } = await execFileAsync(
        'git',
        [
            '-C',
            repoPath,
            'diff-tree',
            '--no-commit-id',
            '--name-only',
            '-r',
            commitSha
        ],
        { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
    );

    return String(stdout || '')
        .trim()
        .split('\n')
        .map((entry) => entry.replace(/\\/g, '/'))
        .filter(Boolean);
}

async function getRemoteUrl(repoPath, remoteName = 'origin') {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'remote', 'get-url', remoteName],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return String(stdout || '').trim();
}

function resolveCanonicalRepoPath(urlOrPath) {
    let value = String(urlOrPath || '').trim();

    if (!value) {
        return '';
    }

    if (/^file:\/\//i.test(value)) {
        value = decodeURIComponent(value.replace(/^file:\/\//i, ''));

        if (process.platform === 'win32' && value.startsWith('/')) {
            const driveMatch = value.match(/^\/([A-Za-z]:)(\/.*)?$/);

            if (driveMatch) {
                value = `${driveMatch[1]}${driveMatch[2] || ''}`;
            }
        }
    }

    return path.resolve(value.replace(/\//g, path.sep));
}

async function assertCloneOriginMatchesBare(clonePath, barePath) {
    let originUrl;

    try {
        originUrl = await getRemoteUrl(clonePath, 'origin');
    } catch (error) {
        throw new Error(
            `Clone is missing expected origin remote: ${error.message || error}`
        );
    }

    const expected = resolveCanonicalRepoPath(barePath);
    const actual = resolveCanonicalRepoPath(originUrl);

    if (actual !== expected) {
        throw new Error(
            `Clone origin URL does not match bare remote (expected ${expected}, got ${actual}, raw ${originUrl}).`
        );
    }
}

async function revParse(repoPath, ref = 'HEAD') {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-parse', ref],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return stdout.trim();
}

async function gitShowBytes(repoPath, ref, filePath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'show', `${ref}:${filePath}`],
        { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
    );

    return Buffer.from(stdout);
}

async function gitLsTreeMode(repoPath, ref, filePath) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'ls-tree', ref, '--', filePath],
        { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
    );
    const match = String(stdout || '').trim().match(/^(\d{6})/);

    return match ? match[1] : null;
}

function assertManifestCoversPreview(sealedSession, approvedSession) {
    const previewPaths = new Set(
        (approvedSession.bundles[0].preview.files || []).map(
            (file) => file.relativePath
        )
    );
    const manifestPaths = new Set(
        (sealedSession.manifest.bundles[0].files || []).map(
            (file) => file.relativePath
        )
    );

    for (const relativePath of previewPaths) {
        assert.ok(
            manifestPaths.has(relativePath),
            `sealed manifest missing preview path ${relativePath}`
        );
    }
}

async function showBlobSha(repoPath, ref, filePath) {
    try {
        const { stdout } = await execFileAsync(
            'git',
            ['-C', repoPath, 'show', `${ref}:${filePath}`],
            { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
        );

        return crypto.createHash('sha256').update(stdout).digest('hex');
    } catch (error) {
        return null;
    }
}

const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';
const COMPONENT = 'customerDashboard';
const UNRELATED_CLS_PATH =
    'force-app/main/default/classes/Unrelated.cls';
const HELPER_BASE = 'export const helper = "base";';
const HELPER_SOURCE = 'export const helper = "source-change";';
const HELPER_DESTINATION = 'export const helper = "destination-change";';
const FIXTURE_BIN_SOURCE_BYTES = Buffer.from([0x00, 0x01, 0x02, 0xff]);
const FIXTURE_BIN_DESTINATION_BYTES = Buffer.from([0x10, 0x20, 0x30, 0x40]);
const MODE_TARGET_BYTES = Buffer.from('export const modeTarget = 1;\n', 'utf8');
const DELETABLE_SOURCE = 'export const deletable = true;\n';
const BYTES_BOM = '\uFEFFexport const bom = true;\n';
const BYTES_CRLF = 'a\r\nb\r\n';
const BYTES_LF = 'a\nb\n';
const BYTES_NO_NEWLINE = 'no newline';
const BYTES_EMPTY = '';

function bundleFile(relativeName) {
    return `${BUNDLE_ROOT}/${relativeName}`;
}

async function writeBundleFile(repoPath, relativeName, content) {
    const absolute = path.join(repoPath, ...bundleFile(relativeName).split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });

    if (Buffer.isBuffer(content)) {
        await writeFile(absolute, content);
    } else {
        await writeFile(absolute, content ?? '', 'utf8');
    }
}

async function commitAll(repoPath, message) {
    await writeFile(
        path.join(repoPath, '.publish-fixture-marker'),
        `${message}:${Date.now()}\n`,
        'utf8'
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', message]);
}

const BASE_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    customers = [];

    loadCustomers() {
        return this.customers;
    }

    calculateTotal() {
        return 0;
    }
}`;

async function seedPublishRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-publish-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync(
        'git',
        ['clone', barePath, clonePath],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    await assertCloneOriginMatchesBare(clonePath, barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const baseFiles = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': BASE_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': HELPER_BASE,
        'unaffected-sibling.js': 'export const sibling = 1;\n',
        'legacy.js': 'export const legacy = true;',
        'deletable.js': DELETABLE_SOURCE,
        'modeTarget.js': MODE_TARGET_BYTES.toString('utf8'),
        'nested/deep.txt': 'nested deep\n',
        'bytes-bom.js': BYTES_BOM,
        'bytes-crlf.txt': BYTES_CRLF,
        'bytes-lf.txt': BYTES_LF,
        'bytes-no-newline.txt': BYTES_NO_NEWLINE,
        'bytes-empty.txt': BYTES_EMPTY,
        'fixture.bin': FIXTURE_BIN_SOURCE_BYTES
    };

    for (const [name, content] of Object.entries(baseFiles)) {
        await writeBundleFile(clonePath, name, content);
    }

    const unrelatedClassAbsolute = path.join(clonePath, ...UNRELATED_CLS_PATH.split('/'));
    await mkdir(path.dirname(unrelatedClassAbsolute), { recursive: true });
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated {}', 'utf8');

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    const sourceFiles = {
        ...baseFiles,
        'customerDashboard.js': BASE_JS.replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.length;\n    }\n\n    handleRefresh() {\n        this.loadCustomers();\n    }'
        ),
        'customerDashboard.css': 'h1 { color: red; }\n',
        'customerDashboard.html':
            '<template><h1>Dashboard</h1><button>Refresh</button></template>',
        'helper.js': HELPER_SOURCE
    };

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);
    for (const [name, content] of Object.entries(sourceFiles)) {
        await writeBundleFile(clonePath, name, content);
    }

    await rm(path.join(clonePath, ...bundleFile('legacy.js').split('/')), {
        force: true
    });
    await stageBlobAtPath(
        clonePath,
        bundleFile('modeTarget.js'),
        MODE_TARGET_BYTES,
        '100755',
        lwcPublishRunGit
    );
    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    const destinationFiles = {
        ...baseFiles,
        'customerDashboard.js': BASE_JS.replace(
            'loadCustomers() {\n        return this.customers;\n    }',
            'loadCustomers(force) {\n        return force ? [] : this.customers;\n    }'
        ).replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
        ),
        'customerDashboard.css': 'h1 { color: green; }\n',
        'helper.js': HELPER_DESTINATION,
        'fixture.bin': FIXTURE_BIN_DESTINATION_BYTES
    };

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);
    for (const [name, content] of Object.entries(destinationFiles)) {
        await writeBundleFile(clonePath, name, content);
    }

    await rm(path.join(clonePath, ...bundleFile('deletable.js').split('/')), {
        force: true
    });

    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);

    await assertCloneOriginMatchesBare(clonePath, barePath);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        bundleIdentity: `${COMPONENT}::${BUNDLE_ROOT}`,
        async cleanup() {
            resetLwcMergeRepositoryAccessForTests();
            clearDisposablePublishFixture();
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

const MOCK_ORG_ID = '00D000000000MOCK';

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: MOCK_ORG_ID,
        comparisonId: 'cmp-publish-1',
        deploymentPlanId: 'plan-publish-1',
        ...overrides
    };
}

function formatSealReadinessDiagnostics(approved) {
    const bundle = approved.bundles?.[0];
    const files = bundle?.preview?.files || [];
    const requirements = approved.readiness?.requirements || {};

    const unresolvedFiles = files
        .filter(
            (file) =>
                file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
                file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
        )
        .map((file) => ({
            relativePath: file.relativePath,
            bundleRelativePath: file.bundleRelativePath,
            resolutionStatus: file.resolutionStatus,
            conflictKind: file.conflict?.kind || null,
            methodMergeFullyResolved:
                file.methodMergePreview?.fullyResolved ?? null,
            pendingDeclarations: (file.methodMergePreview?.declarations || [])
                .filter((entry) =>
                    ['CONFLICT', 'DELETION_PENDING', 'UNRESOLVED'].includes(
                        entry.status
                    )
                )
                .map((entry) => ({
                    declarationId: entry.declarationId,
                    status: entry.status
                }))
        }));

    return JSON.stringify(
        {
            revision: approved.revision,
            readyToSeal: approved.readiness?.readyToSeal,
            requirements,
            unresolvedFiles,
            filesRequiringScopeApproval: files
                .filter((file) => file.requiresScopeApproval)
                .map((file) => file.relativePath),
            filesRequiringDeletionConfirmation: files
                .filter((file) => file.requiresDeletionConfirmation)
                .map((file) => file.relativePath)
        },
        null,
        2
    );
}

function assertReadyToSealBeforeSeal(approved) {
    const requirements = approved.readiness?.requirements || {};

    assert.strictEqual(
        approved.readiness?.readyToSeal,
        true,
        formatSealReadinessDiagnostics(approved)
    );
    assert.strictEqual(requirements.unresolvedFiles, 0);
    assert.strictEqual(requirements.missingScopeApprovals, 0);
    assert.strictEqual(requirements.missingDeletionApprovals, 0);
    assert.strictEqual(requirements.bundleRemovalReviews, 0);
    assert.strictEqual(requirements.structuralBlockers, 0);
    assert.strictEqual(requirements.orderingBlockers, 0);

    const mainJs = approved.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.js'
    );

    assert.ok(mainJs);
    assert.notStrictEqual(
        mainJs.resolutionStatus,
        RESOLUTION_STATUS.UNRESOLVED_CONFLICT
    );
    assert.strictEqual(mainJs.methodMergePreview?.fullyResolved, true);
    assert.strictEqual(mainJs.methodMergePreview?.structuralVerification?.verified, true);

    const loadCustomersDeclaration = (
        mainJs.methodMergePreview?.declarations || []
    ).find((entry) => entry.declarationId.includes('loadCustomers'));

    if (loadCustomersDeclaration) {
        assert.notStrictEqual(loadCustomersDeclaration.status, 'CONFLICT');
    }

    const calculateTotalDeclaration = (
        mainJs.methodMergePreview?.declarations || []
    ).find((entry) => entry.declarationId.includes('calculateTotal'));

    if (calculateTotalDeclaration) {
        assert.notStrictEqual(calculateTotalDeclaration.status, 'CONFLICT');
    }
}

function publishMutationBody(sessionId) {
    const session = getSession(sessionId);

    return {
        ...authContext(),
        expectedRevision: session.revision
    };
}

function sessionBody(repo, overrides = {}) {
    return {
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT,
                selectedFilePaths: [
                    bundleFile('customerDashboard.js'),
                    bundleFile('customerDashboard.html'),
                    bundleFile('customerDashboard.css')
                ]
            }
        ],
        ...overrides
    };
}

async function sealCustomerDashboardSession(repo, overrides = {}) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const created = await createLwcMergeSession(
        sessionBody(repo, overrides.sessionBody)
    );
    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const mainJs = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.js'
    );
    const css = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.css'
    );

    const declarationChoices = (mainJs.methodMergePreview?.declarations || [])
        .filter((entry) => ['CONFLICT', 'DELETION_PENDING'].includes(entry.status))
        .map((entry) => {
            let strategy = 'ACCEPT_SOURCE';

            if (entry.declarationId.includes('calculateTotal')) {
                strategy = 'ACCEPT_SOURCE';
            } else if (entry.sourceText != null && entry.destText == null) {
                strategy = 'ACCEPT_SOURCE';
            } else if (entry.destText != null && entry.sourceText == null) {
                strategy = 'ACCEPT_DESTINATION';
            } else if (entry.destText != null) {
                strategy = 'ACCEPT_DESTINATION';
            }

            return {
                bundleIdentity: repo.bundleIdentity,
                relativePath: mainJs.relativePath,
                declarationId: entry.declarationId,
                strategy
            };
        });

    const html = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.html'
    );
    const legacy = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );
    const deletable = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'deletable.js'
    );
    const helper = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'helper.js'
    );

    assert.ok(html);
    assert.strictEqual(
        html.resolutionStatus,
        RESOLUTION_STATUS.AUTO_RESOLVED,
        `HTML classification: ${html.resolutionStatus}`
    );

    assert.ok(helper, 'helper.js must be present in bundle preview');
    assert.strictEqual(
        helper.resolutionStatus,
        RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
        `helper.js expected TEXT_CONFLICT but status=${helper.resolutionStatus}`
    );
    assert.strictEqual(helper.conflict?.kind, 'TEXT_CONFLICT');
    assert.strictEqual(
        helper.changeClassification,
        CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
    );
    assert.strictEqual(helper.selectedForDeployment, false);
    assert.strictEqual(helper.requiresScopeApproval, true);

    const bin = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'fixture.bin'
    );

    const fileChoices = [
        {
            bundleIdentity: repo.bundleIdentity,
            relativePath: css.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        },
        {
            bundleIdentity: repo.bundleIdentity,
            relativePath: helper.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        }
    ];

    if (bin) {
        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath: bin.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        });
    }

    if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath: legacy.relativePath,
            strategy: 'ACCEPT_SOURCE'
        });
    }

    if (deletable?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath: deletable.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        });
    }

    for (const relativePath of overrides.extraSelectedPaths || []) {
        const extraFile = previewed.bundles[0].preview.files.find(
            (file) => file.relativePath === relativePath
        );

        if (!extraFile) {
            continue;
        }

        if (fileChoices.some((entry) => entry.relativePath === relativePath)) {
            continue;
        }

        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath,
            strategy:
                overrides.resolutionStrategyByPath?.[relativePath] ||
                'ACCEPT_SOURCE'
        });
    }

    const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: previewed.revision,
        declarationChoices,
        fileChoices
    });

    const refreshed = resolved.bundles[0];
    const helperResolved = refreshed.preview.files.find(
        (file) => file.bundleRelativePath === 'helper.js'
    );

    assert.ok(helperResolved);
    assert.notStrictEqual(
        helperResolved.resolutionStatus,
        RESOLUTION_STATUS.UNRESOLVED_CONFLICT
    );
    assert.strictEqual(
        helperResolved.resolutionStrategy,
        'DESTINATION_BYTES',
        `helper.js resolution: ${helperResolved.resolutionStrategy}`
    );
    assert.ok(helperResolved.requiresScopeApproval);

    const declarationDeletionApprovals = [];

    for (const file of refreshed.preview.files) {
        for (const entry of file.methodMergePreview?.declarations || []) {
            if (entry.status === 'DELETION_PENDING') {
                declarationDeletionApprovals.push({
                    bundleIdentity: repo.bundleIdentity,
                    relativePath: file.relativePath,
                    declarationId: entry.declarationId,
                    kind: 'DECLARATION_DELETION'
                });
            }
        }
    }

    const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: resolved.revision,
        scopeApprovals: refreshed.preview.files
            .filter((file) => file.requiresScopeApproval)
            .map((file) => ({
                bundleIdentity: repo.bundleIdentity,
                relativePath: file.relativePath
            })),
        deletionApprovals: [
            ...refreshed.preview.files
                .filter((file) => file.requiresDeletionConfirmation)
                .map((file) => ({
                    bundleIdentity: repo.bundleIdentity,
                    relativePath: file.relativePath,
                    kind: 'FILE_DELETION'
                })),
            ...declarationDeletionApprovals
        ]
    });

    const helperApproved = approved.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'helper.js'
    );

    assert.ok(helperApproved);
    assert.ok(
        (approved.bundles[0].scopeApprovals || []).some(
            (entry) => entry.relativePath === helperApproved.relativePath
        ),
        'helper.js scope approval must be recorded before sealing'
    );

    assertReadyToSealBeforeSeal(approved);

    const sealed = await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approved.revision
    });

    assertManifestCoversPreview(
        getSession(created.lwcMergeSessionId),
        approved
    );

    return {
        sessionId: created.lwcMergeSessionId,
        sealed,
        session: getSession(created.lwcMergeSessionId),
        approved
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetMutationGuardsForTests();
    resetResolveOrgIdentityForTests();
    clearDisposablePublishFixture();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    await runTest('publish blocked without repository write authorization', async () => {
        const repo = await seedPublishRepo();

        try {
            const { sessionId } = await sealCustomerDashboardSession(repo);

            clearDisposablePublishFixture();

            await assert.rejects(
                () =>
                    publishLwcMergeSession(
                        sessionId,
                        publishMutationBody(sessionId)
                    ),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('rejects unsealed session publication', async () => {
        const repo = await seedPublishRepo();

        try {
            bindDisposablePublishFixture(repo.fixtureRoot);
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.clonePath
            });

            const created = await createLwcMergeSession(sessionBody(repo));
            const session = getSession(created.lwcMergeSessionId);

            assert.throws(
                () => assertSealedSessionEligible(session),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest(
        'integration publish and revert preserves unrelated metadata and destination branch',
        async () => {
            const repo = await seedPublishRepo();

            try {
                const { sessionId, session, sealed } =
                    await sealCustomerDashboardSession(repo);

                const destBefore = await revParse(repo.clonePath, 'origin/destination');
                const unrelatedBefore = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    UNRELATED_CLS_PATH
                );

                const publish = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    publish.publication.publishState,
                    LWC_PUBLISH_STATE.PUBLISHED
                );
                assert.ok(publish.publication.publishedCommitSha);
                assert.notStrictEqual(
                    publish.publication.publishedCommitSha,
                    repo.sourceSha
                );

                const cssArtifact = sealed.manifest.bundles[0].files.find(
                    (file) => file.bundleRelativePath === 'customerDashboard.css'
                );

                const remoteCssSha = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('customerDashboard.css')
                );

                assert.strictEqual(remoteCssSha, cssArtifact.finalArtifactSha256);

                const helperArtifact = sealed.manifest.bundles[0].files.find(
                    (file) => file.bundleRelativePath === 'helper.js'
                );

                assert.ok(helperArtifact?.artifactId);
                const remoteHelperSha = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('helper.js')
                );

                assert.strictEqual(
                    remoteHelperSha,
                    helperArtifact.finalArtifactSha256
                );

                const helperSealedArtifact = await getLwcMergeArtifact(
                    sessionId,
                    helperArtifact.artifactId,
                    authContext()
                );

                assert.strictEqual(
                    helperSealedArtifact.sha256,
                    helperArtifact.finalArtifactSha256
                );
                assert.strictEqual(
                    helperSealedArtifact.byteLength,
                    helperArtifact.finalArtifactByteLength
                );
                assert.strictEqual(
                    helperSealedArtifact.contentBase64,
                    Buffer.from(HELPER_DESTINATION, 'utf8').toString('base64')
                );

                const binArtifact = sealed.manifest.bundles[0].files.find(
                    (file) => file.bundleRelativePath === 'fixture.bin'
                );

                assert.ok(
                    binArtifact?.artifactId,
                    'fixture.bin must be present in sealed manifest'
                );

                const sourceBinPrePublish = await showBlobSha(
                    repo.clonePath,
                    repo.sourceSha,
                    bundleFile('fixture.bin')
                );
                const sourceBinSha256 = crypto
                    .createHash('sha256')
                    .update(FIXTURE_BIN_SOURCE_BYTES)
                    .digest('hex');

                assert.strictEqual(sourceBinPrePublish, sourceBinSha256);
                assert.notStrictEqual(
                    binArtifact.finalArtifactSha256,
                    sourceBinSha256,
                    'publication must change binary bytes relative to pinned source'
                );

                const remoteBinSha = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('fixture.bin')
                );

                assert.strictEqual(
                    remoteBinSha,
                    binArtifact.finalArtifactSha256
                );

                const binSealedArtifact = await getLwcMergeArtifact(
                    sessionId,
                    binArtifact.artifactId,
                    authContext()
                );

                assert.deepStrictEqual(
                    Buffer.from(binSealedArtifact.contentBase64, 'base64'),
                    FIXTURE_BIN_DESTINATION_BYTES
                );

                const remoteBinBytes = await execFileAsync(
                    'git',
                    [
                        '-C',
                        repo.clonePath,
                        'show',
                        `origin/source:${bundleFile('fixture.bin')}`
                    ],
                    { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
                );

                assert.deepStrictEqual(
                    Buffer.from(remoteBinBytes.stdout),
                    FIXTURE_BIN_DESTINATION_BYTES
                );

                const legacyManifest = sealed.manifest.bundles[0].files.find(
                    (file) => file.bundleRelativePath === 'legacy.js'
                );

                assert.ok(legacyManifest);
                assert.strictEqual(
                    legacyManifest.deleted,
                    true,
                    'legacy.js sealed manifest must represent an approved absent file'
                );
                assert.strictEqual(
                    legacyManifest.proposedAction,
                    'NO_CHANGE',
                    'legacy.js requires no Git change relative to pinned source because source is already absent'
                );

                const legacyPinnedSource = await showBlobSha(
                    repo.clonePath,
                    repo.sourceSha,
                    bundleFile('legacy.js')
                );

                assert.strictEqual(
                    legacyPinnedSource,
                    null,
                    'legacy.js must be absent on pinned source before publication'
                );

                const legacyRemoteAfterPublish = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('legacy.js')
                );

                assert.strictEqual(
                    legacyRemoteAfterPublish,
                    null,
                    'legacy.js must stay absent on remote source after publication'
                );

                const unrelatedAfter = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    UNRELATED_CLS_PATH
                );

                assert.strictEqual(unrelatedAfter, unrelatedBefore);

                const destAfterPublish = await revParse(
                    repo.clonePath,
                    'origin/destination'
                );
                assert.strictEqual(destAfterPublish, destBefore);

                const secondPublish = await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );
                assert.strictEqual(secondPublish.idempotent, true);

                await git(repo.clonePath, [
                    'restore',
                    '--source=HEAD',
                    '--staged',
                    '--worktree',
                    '--',
                    '.'
                ]);

                const noisePath = path.join(repo.clonePath, 'noise.txt');

                await writeFile(noisePath, 'unrelated future work\n', 'utf8');

                await git(repo.clonePath, ['add', '--', 'noise.txt']);

                await git(repo.clonePath, [
                    'commit',
                    '-m',
                    'unrelated-later-commit'
                ]);

                const unrelatedCommitSha = await revParse(
                    repo.clonePath,
                    'HEAD'
                );
                const unrelatedChangedPaths = await listCommitChangedPaths(
                    repo.clonePath,
                    unrelatedCommitSha
                );

                assert.deepStrictEqual(unrelatedChangedPaths, ['noise.txt']);

                await git(repo.clonePath, ['push', 'origin', 'source']);

                const cssAfterUnrelatedCommit = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('customerDashboard.css')
                );

                assert.strictEqual(
                    cssAfterUnrelatedCommit,
                    remoteCssSha,
                    'unrelated commit must not alter published CSS blob hash'
                );
                assert.strictEqual(
                    cssAfterUnrelatedCommit,
                    cssArtifact.finalArtifactSha256
                );

                for (const manifestFile of sealed.manifest.bundles[0].files) {
                    if (manifestFile.deleted) {
                        const absentAfterUnrelated = await showBlobSha(
                            repo.clonePath,
                            'origin/source',
                            manifestFile.relativePath
                        );

                        assert.strictEqual(
                            absentAfterUnrelated,
                            null,
                            `deleted path ${manifestFile.bundleRelativePath} must remain absent after unrelated commit`
                        );
                        continue;
                    }

                    const bundleShaAfterUnrelated = await showBlobSha(
                        repo.clonePath,
                        'origin/source',
                        manifestFile.relativePath
                    );

                    assert.strictEqual(
                        bundleShaAfterUnrelated,
                        manifestFile.finalArtifactSha256,
                        `manifest path ${manifestFile.bundleRelativePath} must remain unchanged after unrelated commit`
                    );
                }

                const revert = await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    revert.publication.revertState,
                    LWC_REVERT_STATE.REVERTED
                );
                assert.ok(revert.publication.revertCommitSha);
                assert.strictEqual(
                    revert.publication.observedRemoteHeadSha,
                    revert.publication.publishedCommitSha
                );
                assert.strictEqual(
                    revert.publication.revertObservedRemoteHeadSha,
                    revert.gitWorkspaceStatus.observedRemoteHeadSha
                );
                assert.notStrictEqual(
                    revert.publication.publishedCommitSha,
                    revert.publication.revertObservedRemoteHeadSha
                );
                assert.strictEqual(revert.gitWorkspaceStatus.remoteVerificationSucceeded, true);
                assert.strictEqual(revert.gitWorkspaceStatus.historicalResponseOnly, false);

                const cssReverted = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('customerDashboard.css')
                );
                const cssPrePublish = await showBlobSha(
                    repo.clonePath,
                    repo.sourceSha,
                    bundleFile('customerDashboard.css')
                );

                assert.strictEqual(cssReverted, cssPrePublish);

                const helperRevertedSha = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('helper.js')
                );
                const helperPrePublishSha = await showBlobSha(
                    repo.clonePath,
                    repo.sourceSha,
                    bundleFile('helper.js')
                );

                assert.strictEqual(helperRevertedSha, helperPrePublishSha);

                const binRevertedSha = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('fixture.bin')
                );

                assert.strictEqual(binRevertedSha, sourceBinSha256);

                const binRevertedBytes = await execFileAsync(
                    'git',
                    [
                        '-C',
                        repo.clonePath,
                        'show',
                        `origin/source:${bundleFile('fixture.bin')}`
                    ],
                    { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }
                );

                assert.deepStrictEqual(
                    Buffer.from(binRevertedBytes.stdout),
                    FIXTURE_BIN_SOURCE_BYTES
                );

                const legacyRemoteAfterRevert = await showBlobSha(
                    repo.clonePath,
                    'origin/source',
                    bundleFile('legacy.js')
                );

                assert.strictEqual(
                    legacyRemoteAfterRevert,
                    null,
                    'legacy.js must remain absent on remote source after revert'
                );

                const destAfterRevert = await revParse(
                    repo.clonePath,
                    'origin/destination'
                );
                assert.strictEqual(destAfterRevert, destBefore);

                await assert.rejects(
                    () =>
                        publishLwcMergeSession(
                            sessionId,
                            publishMutationBody(sessionId)
                        ),
                    (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest('stale source pin rejected at publish time', async () => {
        const repo = await seedPublishRepo();

        try {
            const { sessionId } = await sealCustomerDashboardSession(repo);

            await writeFile(
                path.join(repo.clonePath, 'drift-on-source.txt'),
                'drift\n',
                'utf8'
            );
            await commitAll(repo.clonePath, 'advance-source');
            await git(repo.clonePath, ['push', 'origin', 'source']);

            await assert.rejects(
                () =>
                    publishLwcMergeSession(
                        sessionId,
                        publishMutationBody(sessionId)
                    ),
                (error) =>
                    error.code === LWC_MERGE_ERROR.STALE_GIT_PINS ||
                    error.code === LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('manifest digest mismatch rejected at publish', async () => {
        const repo = await seedPublishRepo();

        try {
            const { sessionId, sealed } = await sealCustomerDashboardSession(repo);

            await assert.rejects(
                () =>
                    publishLwcMergeSession(sessionId, {
                        ...publishMutationBody(sessionId),
                        integrityDigest: 'deadbeef'.repeat(8)
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH
            );

            assert.ok(sealed.manifest.integrityDigest);

            const tampered = getSession(sessionId);
            tampered.manifest.bundles[0].files[0].relativePath =
                'force-app/main/default/classes/Evil.cls';

            assert.throws(
                () => assertPublishExecutionEligibility(tampered, {}),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('revert rejects when published file content drifted', async () => {
        const repo = await seedPublishRepo();

        try {
            const { sessionId } = await sealCustomerDashboardSession(repo);
            await publishLwcMergeSession(sessionId, publishMutationBody(sessionId));

            const cssPath = path.join(
                repo.clonePath,
                ...bundleFile('customerDashboard.css').split('/')
            );
            await writeFile(cssPath, 'h1 { color: purple; }\n', 'utf8');
            await commitAll(repo.clonePath, 'tamper-published-css');
            await git(repo.clonePath, ['push', 'origin', 'source']);

            await assert.rejects(
                () =>
                    revertLwcMergePublication(
                        sessionId,
                        publishMutationBody(sessionId)
                    ),
                (error) => error.code === LWC_MERGE_ERROR.REVERT_DRIFT_DETECTED
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest('direct publish rejects path outside bundle directory', async () => {
        const repo = await seedPublishRepo();

        try {
            const { session } = await sealCustomerDashboardSession(repo);
            const evilPath = 'force-app/main/default/classes/Evil.cls';
            const bundleDir = BUNDLE_ROOT;
            const manifestBody = {
                lwcMergeSessionId: session.lwcMergeSessionId,
                repository: {
                    repoUrl: session.repoUrl,
                    sourceBranch: session.sourceBranch,
                    destinationBranch: session.destinationBranch
                },
                comparisonId: session.comparisonId,
                deploymentPlanId: session.deploymentPlanId,
                gitPins: { ...session.gitPins },
                bundles: [
                    {
                        bundleIdentity: repo.bundleIdentity,
                        bundleDirectory: bundleDir,
                        files: [
                            {
                                bundleRelativePath: 'customerDashboard.js',
                                relativePath: bundleFile('customerDashboard.js'),
                                proposedAction: 'MODIFY',
                                deleted: false,
                                finalGitMode: '100644',
                                finalArtifactSha256: 'a'.repeat(64),
                                finalArtifactByteLength: 1,
                                artifactId: 'synthetic-artifact'
                            },
                            {
                                bundleRelativePath: 'Evil.cls',
                                relativePath: evilPath,
                                proposedAction: 'MODIFY',
                                deleted: false,
                                finalGitMode: '100644',
                                finalArtifactSha256: 'b'.repeat(64),
                                finalArtifactByteLength: 1,
                                artifactId: 'synthetic-evil'
                            }
                        ]
                    }
                ]
            };
            const manifest = {
                ...manifestBody,
                integrityDigest: computeManifestDigest(manifestBody)
            };
            const synthetic = {
                ...session,
                status: SESSION_STATUS.SEALED,
                manifest,
                sealedArtifacts: new Map([
                    ['synthetic-artifact', Buffer.from('x')],
                    ['synthetic-evil', Buffer.from('y')]
                ]),
                publication: null
            };
            const publishOperationId = generateOperationId('lwc_pub_op');

            synthetic.publication = {
                publishState: LWC_PUBLISH_STATE.PUBLISHING,
                publishInProgress: true,
                publishOperationId
            };

            await assert.rejects(
                () =>
                    publishLwcMergeInRepo(synthetic, {
                        repoPath: repo.clonePath,
                        admittedOperationId: publishOperationId
                    }),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_PATH_NOT_ALLOWED
            );
        } finally {
            clearAllSessions();
            await repo.cleanup();
        }
    });

    await runTest(
        'integration source-present deletable.js deletion publish and revert',
        async () => {
            const repo = await seedPublishRepo();

            try {
                const { sessionId, sealed } = await sealCustomerDashboardSession(repo, {
                    sessionBody: {
                        bundles: [
                            {
                                metadataName: COMPONENT,
                                bundleDirectory: BUNDLE_ROOT,
                                selectedFilePaths: [
                                    bundleFile('customerDashboard.js'),
                                    bundleFile('customerDashboard.html'),
                                    bundleFile('customerDashboard.css'),
                                    bundleFile('deletable.js')
                                ]
                            }
                        ]
                    }
                });

                const deletableManifest = sealed.manifest.bundles[0].files.find(
                    (file) => file.bundleRelativePath === 'deletable.js'
                );

                assert.ok(deletableManifest);
                assert.strictEqual(deletableManifest.deleted, true);
                assert.strictEqual(deletableManifest.proposedAction, 'DELETE');

                const deletablePath = bundleFile('deletable.js');
                const prePublishSha = await showBlobSha(
                    repo.clonePath,
                    repo.sourceSha,
                    deletablePath
                );

                assert.ok(prePublishSha);

                const preMode = await gitLsTreeMode(
                    repo.clonePath,
                    repo.sourceSha,
                    deletablePath
                );
                const preBytes = await gitShowBytes(
                    repo.clonePath,
                    repo.sourceSha,
                    deletablePath
                );

                const sourceBefore = await revParse(
                    repo.clonePath,
                    'origin/source'
                );

                await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    await showBlobSha(
                        repo.clonePath,
                        'origin/source',
                        deletablePath
                    ),
                    null
                );
                assert.notStrictEqual(
                    await revParse(repo.clonePath, 'origin/source'),
                    sourceBefore
                );

                await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                const restoredBytes = await gitShowBytes(
                    repo.clonePath,
                    'origin/source',
                    deletablePath
                );
                const restoredSha = crypto
                    .createHash('sha256')
                    .update(restoredBytes)
                    .digest('hex');

                assert.deepStrictEqual(restoredBytes, preBytes);
                assert.strictEqual(restoredSha, prePublishSha);
                assert.strictEqual(
                    await gitLsTreeMode(
                        repo.clonePath,
                        'origin/source',
                        deletablePath
                    ),
                    preMode
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'integration mode-only publication and revert preserves blob identity',
        async () => {
            const repo = await seedPublishRepo();
            const modePath = bundleFile('modeTarget.js');

            try {
                const { sessionId } = await sealCustomerDashboardSession(repo, {
                    sessionBody: {
                        bundles: [
                            {
                                metadataName: COMPONENT,
                                bundleDirectory: BUNDLE_ROOT,
                                selectedFilePaths: [
                                    bundleFile('customerDashboard.js'),
                                    bundleFile('customerDashboard.html'),
                                    bundleFile('customerDashboard.css'),
                                    modePath
                                ]
                            }
                        ]
                    },
                    extraSelectedPaths: [modePath],
                    resolutionStrategyByPath: {
                        [modePath]: 'ACCEPT_DESTINATION'
                    }
                });

                const preBytes = await gitShowBytes(
                    repo.clonePath,
                    repo.sourceSha,
                    modePath
                );
                const preBlobIdLine = await execFileAsync(
                    'git',
                    ['-C', repo.clonePath, 'ls-tree', repo.sourceSha, '--', modePath],
                    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
                );
                const preBlobId = String(preBlobIdLine.stdout || '')
                    .trim()
                    .split(/\s+/)[2];

                assert.strictEqual(
                    await gitLsTreeMode(repo.clonePath, repo.sourceSha, modePath),
                    '100755'
                );
                assert.deepStrictEqual(preBytes, MODE_TARGET_BYTES);

                await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    await gitLsTreeMode(
                        repo.clonePath,
                        'origin/source',
                        modePath
                    ),
                    '100644'
                );

                const publishedBytes = await gitShowBytes(
                    repo.clonePath,
                    'origin/source',
                    modePath
                );
                const publishedLine = await execFileAsync(
                    'git',
                    [
                        '-C',
                        repo.clonePath,
                        'ls-tree',
                        'origin/source',
                        '--',
                        modePath
                    ],
                    { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
                );
                const publishedBlobId = String(publishedLine.stdout || '')
                    .trim()
                    .split(/\s+/)[2];

                assert.deepStrictEqual(publishedBytes, MODE_TARGET_BYTES);
                assert.strictEqual(publishedBlobId, preBlobId);

                await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    await gitLsTreeMode(
                        repo.clonePath,
                        'origin/source',
                        modePath
                    ),
                    '100755'
                );
                assert.deepStrictEqual(
                    await gitShowBytes(repo.clonePath, 'origin/source', modePath),
                    MODE_TARGET_BYTES
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'integration remote byte preservation for representative bundle files',
        async () => {
            const repo = await seedPublishRepo();
            const preservePaths = [
                bundleFile('bytes-bom.js'),
                bundleFile('bytes-crlf.txt'),
                bundleFile('bytes-lf.txt'),
                bundleFile('bytes-no-newline.txt'),
                bundleFile('bytes-empty.txt'),
                bundleFile('nested/deep.txt'),
                bundleFile('customerDashboard.js-meta.xml')
            ];

            try {
                const { sessionId } = await sealCustomerDashboardSession(repo, {
                    sessionBody: {
                        bundles: [
                            {
                                metadataName: COMPONENT,
                                bundleDirectory: BUNDLE_ROOT,
                                selectedFilePaths: [
                                    bundleFile('customerDashboard.js'),
                                    bundleFile('customerDashboard.html'),
                                    bundleFile('customerDashboard.css'),
                                    ...preservePaths
                                ]
                            }
                        ]
                    },
                    extraSelectedPaths: preservePaths
                });

                await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                const expectedBytes = {
                    [bundleFile('bytes-bom.js')]: Buffer.from(BYTES_BOM, 'utf8'),
                    [bundleFile('bytes-crlf.txt')]: Buffer.from(BYTES_CRLF, 'utf8'),
                    [bundleFile('bytes-lf.txt')]: Buffer.from(BYTES_LF, 'utf8'),
                    [bundleFile('bytes-no-newline.txt')]: Buffer.from(
                        BYTES_NO_NEWLINE,
                        'utf8'
                    ),
                    [bundleFile('bytes-empty.txt')]: Buffer.from(BYTES_EMPTY, 'utf8'),
                    [bundleFile('nested/deep.txt')]: Buffer.from('nested deep\n', 'utf8'),
                    [bundleFile('customerDashboard.js-meta.xml')]: Buffer.from(
                        '<LightningComponentBundle/>',
                        'utf8'
                    )
                };

                for (const [relativePath, expected] of Object.entries(expectedBytes)) {
                    const actual = await gitShowBytes(
                        repo.clonePath,
                        'origin/source',
                        relativePath
                    );

                    assert.deepStrictEqual(
                        actual,
                        expected,
                        `remote bytes mismatch for ${relativePath}`
                    );
                }
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'integration later unaffected sibling survives compensating revert',
        async () => {
            const repo = await seedPublishRepo();
            const siblingPath = bundleFile('unaffected-sibling.js');

            try {
                const { sessionId } = await sealCustomerDashboardSession(repo);

                await publishLwcMergeSession(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                await git(repo.clonePath, [
                    'restore',
                    '--source=HEAD',
                    '--staged',
                    '--worktree',
                    '--',
                    '.'
                ]);

                const laterBytes = Buffer.from('export const sibling = 99;\n', 'utf8');

                await writeBundleFile(
                    repo.clonePath,
                    'unaffected-sibling.js',
                    laterBytes
                );
                await git(repo.clonePath, ['add', '--', siblingPath]);
                await git(repo.clonePath, [
                    'commit',
                    '-m',
                    'later-sibling-change'
                ]);
                await git(repo.clonePath, ['push', 'origin', 'source']);

                const laterSha = crypto
                    .createHash('sha256')
                    .update(laterBytes)
                    .digest('hex');

                assert.strictEqual(
                    await showBlobSha(repo.clonePath, 'origin/source', siblingPath),
                    laterSha
                );

                await revertLwcMergePublication(
                    sessionId,
                    publishMutationBody(sessionId)
                );

                assert.strictEqual(
                    await showBlobSha(repo.clonePath, 'origin/source', siblingPath),
                    laterSha
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'client-supplied sourceBranch in publish/revert body does not redirect mutations',
        async () => {
            const repo = await seedPublishRepo();
            const overrideBranch = 'client-malicious-branch';

            try {
                const { sessionId } = await sealCustomerDashboardSession(repo);
                const destBefore = await revParse(repo.clonePath, 'origin/destination');

                await publishLwcMergeSession(sessionId, {
                    ...publishMutationBody(sessionId),
                    sourceBranch: overrideBranch
                });

                const publishedSource = await revParse(
                    repo.barePath,
                    'refs/heads/source'
                );
                assert.notStrictEqual(publishedSource, repo.sourceSha);
                assert.strictEqual(
                    await revParse(repo.clonePath, 'origin/destination'),
                    destBefore
                );

                await assert.rejects(
                    () =>
                        git(repo.barePath, [
                            'show-ref',
                            '--verify',
                            `refs/heads/${overrideBranch}`
                        ]),
                    () => true
                );

                await revertLwcMergePublication(sessionId, {
                    ...publishMutationBody(sessionId),
                    sourceBranch: overrideBranch
                });

                await assert.rejects(
                    () =>
                        git(repo.barePath, [
                            'show-ref',
                            '--verify',
                            `refs/heads/${overrideBranch}`
                        ]),
                    () => true
                );
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    await runTest(
        'sealed manifest includes every bundle preview path before publication',
        async () => {
            const repo = await seedPublishRepo();

            try {
                const { approved, session } = await sealCustomerDashboardSession(repo);

                assert.strictEqual(session.status, SESSION_STATUS.SEALED);
                assertManifestCoversPreview(session, approved);
                assert.ok(session.manifest.bundles[0].files.length > 0);
            } finally {
                clearAllSessions();
                await repo.cleanup();
            }
        }
    );

    const executed = passCount + failCount;

    console.log(
        `\nLWC publish/revert tests: ${passCount} passed, ${failCount} failed, ${executed} executed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (executed !== REGISTERED_TEST_COUNT) {
        console.error(
            `Test runner mismatch: expected ${REGISTERED_TEST_COUNT} executions, got ${executed}.`
        );
        process.exitCode = 1;
    }

    if (failCount > 0 && process.exitCode !== 1) {
        process.exitCode = 1;
    }
}

main();