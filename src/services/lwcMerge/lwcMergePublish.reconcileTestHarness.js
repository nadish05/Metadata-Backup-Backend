'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const util = require('util');
const { exec } = require('child_process');
const { shellQuote } = require('../apexMerge/apexMergeGit.service');
const { buildDisposableGitProcessEnv } = require('./lwcMergePublishAuth.util');
const {
    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
    runGitShellInRepo
} = require('./lwcMergeGitSubprocess.util');

const execAsync = util.promisify(exec);
const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession
} = require('./lwcMergeSession.service');
const { getSession, updateSession } = require('./lwcMergeSession.store');
const { SESSION_STATUS } = require('./lwcMergeSession.store');
const {
    setLwcMergeRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const { bindDisposablePublishFixture } = require('./lwcMergePublishTestHarness');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { CHANGE_CLASSIFICATION } = require('./lwcMergeInventory.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { generateOperationId } = require('./lwcMergePublishEvidence.util');
const {
    readTreeEntryAtRef,
    runGit,
    stageBlobAtPath,
    readGitBlobBytes
} = require('./lwcMergePublishGit.util');
const {
    git,
    revParse,
    revParseBareRef,
    writeBundleFile,
    gitCommitStagedPaths,
    checkoutSourceAtOrigin,
    UNRELATED_CLS_PATH,
    MODE_TARGET_BYTES,
    DELETABLE_SOURCE
} = require('./lwcMergePublish.integrationFixture');
const { computeManifestDigest } = require('./lwcMergeManifest.service');
const { publishLwcMergeInRepo } = require('./lwcMergePublish.service');
const { revertLwcMergeInRepo } = require('./lwcMergeRevertPublish.service');
const { defensiveCopyPublication } = require('./lwcMergePublishEvidence.util');

const MOCK_ORG_ID = '00D000000000RCN';
const DEBUG = process.env.LWC_PHASE58522_DEBUG === '1';

function authContext(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: MOCK_ORG_ID,
        comparisonId: 'cmp-reconcile-1',
        deploymentPlanId: 'plan-reconcile-1',
        ...overrides
    };
}

function debugReconcile(scenarioId, details = {}) {
    if (!DEBUG) {
        return;
    }

    console.error(
        `[LWC_PHASE58522_DEBUG] ${scenarioId}: ${JSON.stringify(details, null, 2)}`
    );
}

function accountSummarySessionBody(repo) {
    return {
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: repo.component,
                bundleDirectory: repo.bundleRoot,
                selectedFilePaths: [
                    repo.accountFile('accountSummary.js'),
                    repo.accountFile('accountSummary.html'),
                    repo.accountFile('accountSummary.css'),
                    repo.accountFile('bytes-empty.txt'),
                    repo.accountFile('fixture.bin'),
                    repo.accountFile('legacy.js')
                ]
            }
        ]
    };
}

function customerDashboardSessionBody(repo, options = {}) {
    const selectedFilePaths = [
        repo.dashFile('customerDashboard.js'),
        repo.dashFile('customerDashboard.html'),
        repo.dashFile('customerDashboard.css')
    ];

    if (options.includeModeTarget) {
        selectedFilePaths.push(repo.dashFile('modeTarget.js'));
    }

    if (options.includeLegacy) {
        selectedFilePaths.push(repo.dashFile('legacy.js'));
    }

    return {
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: repo.dashComponent,
                bundleDirectory: repo.dashRoot,
                selectedFilePaths
            }
        ]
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
            resolutionStatus: file.resolutionStatus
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
}

async function sealAccountSummaryNoChangesSession(repo) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const created = await createLwcMergeSession(accountSummarySessionBody(repo));
    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const legacy = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );

    const fileChoices = [];

    if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.bundleIdentity,
            relativePath: legacy.relativePath,
            strategy: 'ACCEPT_SOURCE'
        });
    }

    let refreshed = previewed.bundles[0];
    let approveRevision = previewed.revision;

    if (fileChoices.length) {
        const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
            ...authContext(),
            expectedRevision: previewed.revision,
            declarationChoices: [],
            fileChoices
        });

        refreshed = resolved.bundles[0];
        approveRevision = resolved.revision;
    }

    const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approveRevision,
        scopeApprovals: [],
        deletionApprovals: refreshed.preview.files
            .filter((file) => file.requiresDeletionConfirmation)
            .map((file) => ({
                bundleIdentity: repo.bundleIdentity,
                relativePath: file.relativePath,
                kind: 'FILE_DELETION'
            }))
    });

    assert.strictEqual(approved.readiness?.readyToSeal, true);

    await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approved.revision
    });

    return {
        sessionId: created.lwcMergeSessionId,
        session: getSession(created.lwcMergeSessionId)
    };
}

async function sealCustomerDashboardChangedSession(repo, options = {}) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const created = await createLwcMergeSession(
        customerDashboardSessionBody(repo, options)
    );
    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const bundle = previewed.bundles[0];
    const mainJs = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.js'
    );
    const css = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.css'
    );
    const html = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'customerDashboard.html'
    );
    const helper = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'helper.js'
    );

    debugReconcile('sealCustomerDashboardChangedSession.preview', {
        revision: previewed.revision,
        helper: helper
            ? {
                  relativePath: helper.relativePath,
                  selectedForDeployment: helper.selectedForDeployment,
                  requiresScopeApproval: helper.requiresScopeApproval,
                  resolutionStatus: helper.resolutionStatus,
                  changeClassification: helper.changeClassification
              }
            : null
    });

    assert.ok(html);
    assert.strictEqual(
        html.resolutionStatus,
        RESOLUTION_STATUS.AUTO_RESOLVED,
        `HTML classification: ${html.resolutionStatus}`
    );

    assert.ok(helper, 'helper.js must be present in bundle preview');
    assert.strictEqual(helper.resolutionStatus, RESOLUTION_STATUS.UNRESOLVED_CONFLICT);
    assert.strictEqual(helper.conflict?.kind, 'TEXT_CONFLICT');
    assert.strictEqual(
        helper.changeClassification,
        CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
    );
    assert.strictEqual(
        helper.selectedForDeployment,
        false,
        'helper.js must remain unselected so scope approval is required'
    );
    assert.strictEqual(
        helper.requiresScopeApproval,
        true,
        'unselected helper.js conflict must require scope approval'
    );

    const declarationChoices = (mainJs.methodMergePreview?.declarations || [])
        .filter((entry) => ['CONFLICT', 'DELETION_PENDING'].includes(entry.status))
        .map((entry) => ({
            bundleIdentity: repo.dashIdentity,
            relativePath: mainJs.relativePath,
            declarationId: entry.declarationId,
            strategy: entry.declarationId.includes('calculateTotal')
                ? 'ACCEPT_SOURCE'
                : entry.destText != null
                ? 'ACCEPT_DESTINATION'
                : 'ACCEPT_SOURCE'
        }));

    const legacy = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'legacy.js'
    );
    const deletable = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'deletable.js'
    );

    const fileChoices = [
        {
            bundleIdentity: repo.dashIdentity,
            relativePath: css.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        },
        {
            bundleIdentity: repo.dashIdentity,
            relativePath: helper.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        }
    ];

    const modeTarget = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'modeTarget.js'
    );
    const fixtureBin = bundle.preview.files.find(
        (file) => file.bundleRelativePath === 'fixture.bin'
    );

    if (options.includeModeTarget && modeTarget) {
        fileChoices.push({
            bundleIdentity: repo.dashIdentity,
            relativePath: modeTarget.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        });
    }

    if (fixtureBin) {
        fileChoices.push({
            bundleIdentity: repo.dashIdentity,
            relativePath: fixtureBin.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        });
    }

    if (legacy?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.dashIdentity,
            relativePath: legacy.relativePath,
            strategy: 'ACCEPT_SOURCE'
        });
    } else if (options.includeLegacy && legacy) {
        fileChoices.push({
            bundleIdentity: repo.dashIdentity,
            relativePath: legacy.relativePath,
            strategy: 'ACCEPT_DESTINATION'
        });
    }

    if (deletable?.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT) {
        fileChoices.push({
            bundleIdentity: repo.dashIdentity,
            relativePath: deletable.relativePath,
            strategy: 'ACCEPT_DESTINATION'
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
                    bundleIdentity: repo.dashIdentity,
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
                bundleIdentity: repo.dashIdentity,
                relativePath: file.relativePath
            })),
        deletionApprovals: [
            ...refreshed.preview.files
                .filter((file) => file.requiresDeletionConfirmation)
                .map((file) => ({
                    bundleIdentity: repo.dashIdentity,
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

    debugReconcile('sealCustomerDashboardChangedSession.approved', {
        revision: approved.revision,
        readiness: approved.readiness
    });

    assertReadyToSealBeforeSeal(approved);

    await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approved.revision
    });

    const session = getSession(created.lwcMergeSessionId);

    assert.strictEqual(session.status, SESSION_STATUS.SEALED);

    return {
        sessionId: created.lwcMergeSessionId,
        session,
        approved
    };
}

async function sealCustomerDashboardDeletableOnlySession(repo) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    setLwcMergeRepositoryAccessForTests({
        mode: 'direct',
        repoPath: repo.clonePath
    });

    const dashPaths = [
        repo.dashFile('customerDashboard.js'),
        repo.dashFile('customerDashboard.html'),
        repo.dashFile('customerDashboard.css'),
        repo.dashFile('deletable.js')
    ];

    const created = await createLwcMergeSession({
        ...authContext(),
        repoUrl: 'file://local-publish-repo',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: repo.dashComponent,
                bundleDirectory: repo.dashRoot,
                selectedFilePaths: dashPaths
            }
        ]
    });

    const previewed = await previewLwcMergeSession(
        created.lwcMergeSessionId,
        authContext()
    );

    const deletable = previewed.bundles[0].preview.files.find(
        (file) => file.bundleRelativePath === 'deletable.js'
    );

    assert.ok(deletable);

    const resolved = await resolveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: previewed.revision,
        declarationChoices: [],
        fileChoices: [
            {
                bundleIdentity: repo.dashIdentity,
                relativePath: deletable.relativePath,
                strategy: 'ACCEPT_DESTINATION'
            }
        ]
    });

    const approved = await approveLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: resolved.revision,
        scopeApprovals: [],
        deletionApprovals: resolved.bundles[0].preview.files
            .filter((file) => file.requiresDeletionConfirmation)
            .map((file) => ({
                bundleIdentity: repo.dashIdentity,
                relativePath: file.relativePath,
                kind: 'FILE_DELETION'
            }))
    });

    assertReadyToSealBeforeSeal(approved);

    await sealLwcMergeSession(created.lwcMergeSessionId, {
        ...authContext(),
        expectedRevision: approved.revision
    });

    const session = getSession(created.lwcMergeSessionId);
    const manifestDeletable = session.manifest.bundles[0].files.find(
        (file) => file.bundleRelativePath === 'deletable.js'
    );

    assert.ok(manifestDeletable);
    assert.strictEqual(manifestDeletable.deleted, true);

    return {
        sessionId: created.lwcMergeSessionId,
        session
    };
}

async function assertFixtureBPreconditions(session, repo) {
    const recomputed = computeManifestDigest(
        (() => {
            const copy = { ...session.manifest };
            delete copy.sealedAt;
            delete copy.integrityDigest;
            return copy;
        })()
    );

    assert.strictEqual(recomputed, session.manifest.integrityDigest);
    assert.strictEqual(session.gitPins.sourceHeadSha, repo.sourceSha);
    assert.strictEqual(session.gitPins.destinationHeadSha, repo.destinationSha);

    const helperFile = session.manifest.bundles
        .flatMap((bundle) => bundle.files)
        .find((entry) => entry.bundleRelativePath === 'helper.js');

    assert.ok(helperFile, 'helper.js manifest entry required for Fixture B');

    const helperAtSource = await readTreeEntryAtRef(
        repo.clonePath,
        repo.sourceSha,
        helperFile.relativePath,
        runGit
    );

    assert.notStrictEqual(
        helperFile.finalArtifactSha256,
        helperAtSource.sha256,
        'Fixture B requires helper artifact differing from source pin'
    );
}

function armPublishingSession(sessionId, existingPublication = {}) {
    const publishOperationId = generateOperationId('lwc_pub_op');

    updateSession(sessionId, {
        publication: {
            ...existingPublication,
            publishState: LWC_PUBLISH_STATE.PUBLISHING,
            publishInProgress: true,
            publishOperationId
        }
    });

    return publishOperationId;
}

async function publishChangedInRepo(sessionId, repo, deps = {}) {
    const publishOperationId = armPublishingSession(sessionId);

    return publishLwcMergeInRepo(getSession(sessionId), {
        repoPath: repo.clonePath,
        admittedOperationId: publishOperationId,
        deps
    });
}

function buildMinimalSealedSessionForOwnership(overrides = {}) {
    const manifestBody = {
        lwcMergeSessionId: 'lwc_reconcile_e03',
        repository: {
            repoUrl: 'file://fixture',
            sourceBranch: 'source',
            destinationBranch: 'destination'
        },
        comparisonId: 'cmp',
        deploymentPlanId: 'plan',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        bundles: [
            {
                bundleIdentity: 'dash::bundle',
                bundleDirectory: 'force-app/main/default/lwc/customerDashboard',
                files: [
                    {
                        bundleRelativePath: 'customerDashboard.js',
                        relativePath:
                            'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                        proposedAction: 'MODIFY',
                        deleted: false,
                        finalGitMode: '100644',
                        finalArtifactSha256: 'c'.repeat(64),
                        finalArtifactByteLength: 1,
                        artifactId: 'art-1'
                    }
                ]
            }
        ]
    };

    const manifest = {
        ...manifestBody,
        integrityDigest: computeManifestDigest(manifestBody)
    };

    return {
        lwcMergeSessionId: 'lwc_reconcile_e03',
        status: SESSION_STATUS.SEALED,
        repoUrl: 'file://fixture',
        sourceBranch: 'source',
        destinationBranch: 'destination',
        comparisonId: 'cmp',
        deploymentPlanId: 'plan',
        gitPins: {
            sourceHeadSha: 'a'.repeat(40),
            destinationHeadSha: 'b'.repeat(40)
        },
        manifest,
        sealedArtifacts: new Map([['art-1', Buffer.from('x')]]),
        publication: null,
        ...overrides
    };
}

function snapshotOriginalPublicationEvidence(publication) {
    return defensiveCopyPublication({
        publishOperationId: publication?.publishOperationId || null,
        publishedCommitSha: publication?.publishedCommitSha || null,
        attemptEvidence: publication?.attemptEvidence || null,
        pathInventory: publication?.pathInventory || null,
        reconciliation: publication?.reconciliation || null,
        manifestDigest:
            publication?.manifestDigest ||
            publication?.attemptEvidence?.manifestDigest ||
            null,
        prePublishSourceHeadSha: publication?.prePublishSourceHeadSha || null,
        prePublishDestinationHeadSha:
            publication?.prePublishDestinationHeadSha || null
    });
}

function assertOriginalPublicationEvidencePreserved(before, after, label = '') {
    const prefix = label ? `${label}: ` : '';

    assert.strictEqual(
        after.publishOperationId,
        before.publishOperationId,
        `${prefix}publishOperationId`
    );
    assert.strictEqual(
        after.publishedCommitSha,
        before.publishedCommitSha,
        `${prefix}publishedCommitSha`
    );
    assert.strictEqual(
        after.attemptEvidence?.operationId,
        before.attemptEvidence?.operationId,
        `${prefix}attemptEvidence.operationId`
    );
    assert.strictEqual(
        after.attemptEvidence?.candidateCommitSha,
        before.attemptEvidence?.candidateCommitSha,
        `${prefix}attemptEvidence.candidateCommitSha`
    );
    assert.strictEqual(
        after.attemptEvidence?.candidateParentSha,
        before.attemptEvidence?.candidateParentSha,
        `${prefix}attemptEvidence.candidateParentSha`
    );
    assert.strictEqual(
        after.manifestDigest,
        before.manifestDigest,
        `${prefix}manifestDigest`
    );
    assert.strictEqual(
        after.attemptEvidence?.manifestDigest,
        before.attemptEvidence?.manifestDigest,
        `${prefix}attemptEvidence.manifestDigest`
    );
    assert.strictEqual(
        JSON.stringify(after.pathInventory),
        JSON.stringify(before.pathInventory),
        `${prefix}pathInventory`
    );
    assert.strictEqual(
        JSON.stringify(after.reconciliation),
        JSON.stringify(before.reconciliation),
        `${prefix}reconciliation`
    );
    if (after.revertAttemptEvidence) {
        assert.notStrictEqual(
            after.revertAttemptEvidence.operationId,
            before.publishOperationId,
            `${prefix}revert evidence must remain separate from publication operation id`
        );
    }
}

async function observeAuthorizedBareRefs(repo, authUtil) {
    authUtil.assertLwcRepositoryWriteAuthorized({ repoPath: repo.clonePath });

    const snapshot = authUtil.getDisposableAuthorizationSnapshot();

    assert.ok(snapshot?.verifiedBareRemotePath);
    assert.strictEqual(
        path.resolve(repo.barePath),
        path.resolve(snapshot.verifiedBareRemotePath)
    );

    return {
        bareSourceHead: await revParseBareRef(repo.barePath, 'source'),
        bareDestinationHead: await revParseBareRef(repo.barePath, 'destination')
    };
}

async function pushCompetingSourceWriter(repo, message = 'competing-source-writer') {
    bindDisposablePublishFixture(repo.fixtureRoot);
    const savedHead = await revParse(repo.clonePath);
    const bareSourceBefore = await revParseBareRef(repo.barePath, 'source');

    await checkoutSourceAtOrigin(repo.clonePath);

    const unrelatedAbsolute = path.join(repo.clonePath, ...UNRELATED_CLS_PATH.split('/'));

    await fs.promises.mkdir(path.dirname(unrelatedAbsolute), { recursive: true });
    await fs.promises.writeFile(
        unrelatedAbsolute,
        `public class CompetingWriter { Integer marker = ${Date.now()}; }`,
        'utf8'
    );

    await gitCommitStagedPaths(repo.clonePath, [UNRELATED_CLS_PATH], message);
    const {
        executeAuthorizedSourceBranchPush
    } = require('./lwcMergePublishAuth.util');
    await executeAuthorizedSourceBranchPush(repo.clonePath, 'source');

    const competingSha = await revParseBareRef(repo.barePath, 'source');

    assert.notStrictEqual(competingSha, bareSourceBefore);
    await git(repo.clonePath, ['checkout', savedHead]);

    return competingSha;
}

async function advanceBareDestinationBranch(
    repo,
    message = 'advance-destination-after-publish'
) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    const destinationHead = await revParseBareRef(repo.barePath, 'destination');
    const worktreePath = path.join(repo.fixtureRoot, 'destination-advance-wt');

    await fs.promises.rm(worktreePath, { recursive: true, force: true }).catch(() => {});

    try {
        await git(repo.clonePath, [
            'worktree',
            'add',
            '--detach',
            worktreePath,
            destinationHead
        ]);
        const markerPath = 'force-app/main/default/destination-drift-marker.txt';

        await fs.promises.mkdir(
            path.join(worktreePath, 'force-app/main/default'),
            { recursive: true }
        );
        await fs.promises.writeFile(
            path.join(worktreePath, ...markerPath.split('/')),
            `destination drift ${Date.now()}\n`,
            'utf8'
        );
        await gitCommitStagedPaths(worktreePath, [markerPath], message);

        const authUtil = require('./lwcMergePublishAuth.util');
        const bareRemote = authUtil.assertLwcPushDestinationAuthorized(repo.clonePath);

        await git(worktreePath, ['push', bareRemote, 'HEAD:refs/heads/destination']);

        const advanced = await revParseBareRef(repo.barePath, 'destination');

        assert.notStrictEqual(advanced, destinationHead);

        await authUtil.fetchAuthorizedDisposableRemote(repo.clonePath);
        await git(repo.clonePath, ['branch', '-f', 'destination', advanced]);

        return advanced;
    } finally {
        await git(repo.clonePath, [
            'worktree',
            'remove',
            '--force',
            worktreePath
        ]).catch(() => {});
    }
}

async function runGitWithDisposableEnv(repoPath, command) {
    const env = buildDisposableGitProcessEnv();

    return runGitShellInRepo(repoPath, command, {
        env,
        timeoutMs: GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
        operation: 'disposableRunGit'
    });
}

function mapInventoryForRestoredPathVerification(pathInventory) {
    return (pathInventory || []).map((entry) => ({
        ...entry,
        postPublishExists: entry.prePublishExists,
        postPublishSha256: entry.prePublishSha256,
        postPublishByteLength: entry.prePublishByteLength,
        postPublishGitMode: entry.prePublishGitMode,
        postPublishGitBlobId: entry.prePublishGitBlobId || null
    }));
}

async function restoreDeletedPathOnBareSource(repo, relativePath, bytes) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    await checkoutSourceAtOrigin(repo.clonePath);

    await stageBlobAtPath(
        repo.clonePath,
        relativePath,
        bytes,
        '100644',
        runGit
    );
    await gitCommitStagedPaths(repo.clonePath, [relativePath], 'restore-deleted-path');
    await git(repo.clonePath, ['push', 'origin', 'source']);
}

async function removePublishedPathOnBareSource(repo, relativePath) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    await checkoutSourceAtOrigin(repo.clonePath);
    await git(repo.clonePath, ['rm', '--', relativePath]);
    await git(repo.clonePath, ['commit', '-m', 'remove-added-path']);
    await git(repo.clonePath, ['push', 'origin', 'source']);
}

async function applySourceModeDriftAtHead(repo, relativePath) {
    bindDisposablePublishFixture(repo.fixtureRoot);
    await checkoutSourceAtOrigin(repo.clonePath);

    const current = await readTreeEntryAtRef(
        repo.clonePath,
        'origin/source',
        relativePath,
        runGit
    );

    assert.ok(current.exists, 'mode drift requires an existing published path');

    const observedMode = String(current.mode || '100644');
    const nextMode = observedMode === '100755' ? '100644' : '100755';
    const bytes = await readGitBlobBytes(repo.clonePath, current.gitBlobId);

    await stageBlobAtPath(repo.clonePath, relativePath, bytes, nextMode, runGit);
    await gitCommitStagedPaths(repo.clonePath, [relativePath], 'mode-only-drift');
    const {
        executeAuthorizedSourceBranchPush
    } = require('./lwcMergePublishAuth.util');
    await executeAuthorizedSourceBranchPush(repo.clonePath, 'source');
}

function armRevertSession(sessionId) {
    const revertOperationId = generateOperationId('lwc_rev_op');

    updateSession(sessionId, {
        publication: {
            ...getSession(sessionId).publication,
            revertState: LWC_REVERT_STATE.REVERTING,
            revertOperationId
        }
    });

    return revertOperationId;
}

async function revertChangedInRepo(sessionId, repo, deps = {}) {
    const operationId = armRevertSession(sessionId);

    return revertLwcMergeInRepo(getSession(sessionId), {
        repoPath: repo.clonePath,
        admittedOperationId: operationId,
        deps
    });
}

/**
 * Test-only instrumentation for disposable authorized push/fetch.
 * Intercepts fetchAuthorizedDisposableRemote (not git fetch origin via runGit).
 */
function installDisposablePublicationInstrumentation(options = {}) {
    const authUtil = require('./lwcMergePublishAuth.util');
    const originalPush = authUtil.executeAuthorizedSourceBranchPush;
    const originalFetch = authUtil.fetchAuthorizedDisposableRemote;

    const failPublishFetch = Boolean(options.failReconciliationFetchAfterPush);
    const failRevertFetch = Boolean(options.failReconciliationFetchOnRevertPush);
    const rejectRevertPush = Boolean(options.rejectRevertPush);
    const throwTransportAfterRevertPush = Boolean(
        options.throwTransportErrorAfterRevertPush
    );
    const beforeSourcePush = options.beforeSourcePush || null;
    const afterSuccessfulSourcePush = options.afterSuccessfulSourcePush || null;

    let pendingReconcileFetchFail = false;
    let inRevertPhase = false;

    const metrics = {
        pushAttempts: 0,
        successfulPushes: 0,
        rejectedPushes: 0,
        publishPushAttempts: 0,
        revertPushAttempts: 0,
        reconciliationFetchFailures: 0
    };

    function enterRevertPhase() {
        inRevertPhase = true;
    }

    authUtil.executeAuthorizedSourceBranchPush = async (repoPath, sourceBranch) => {
        metrics.pushAttempts += 1;

        if (inRevertPhase) {
            metrics.revertPushAttempts += 1;

            if (rejectRevertPush) {
                metrics.rejectedPushes += 1;
                throw new Error('Injected revert push rejection.');
            }
        } else {
            metrics.publishPushAttempts += 1;
        }

        if (beforeSourcePush) {
            await beforeSourcePush(repoPath, sourceBranch);
        }

        try {
            const result = await originalPush.call(authUtil, repoPath, sourceBranch);
            metrics.successfulPushes += 1;

            if (afterSuccessfulSourcePush) {
                await afterSuccessfulSourcePush(repoPath, sourceBranch);
            }

            if (!inRevertPhase && failPublishFetch) {
                pendingReconcileFetchFail = true;
            } else if (inRevertPhase && failRevertFetch) {
                pendingReconcileFetchFail = true;
            }

            if (inRevertPhase && throwTransportAfterRevertPush) {
                throw new Error('Injected post-revert-push transport fault.');
            }

            return result;
        } catch (error) {
            const transportFault = String(error.message || '').includes(
                'Injected post-revert-push transport fault.'
            );

            if (!transportFault) {
                metrics.rejectedPushes += 1;
            }

            throw error;
        }
    };

    authUtil.fetchAuthorizedDisposableRemote = async (repoPath) => {
        if (pendingReconcileFetchFail) {
            pendingReconcileFetchFail = false;
            metrics.reconciliationFetchFailures += 1;
            throw new Error('Injected reconciliation fetch failure.');
        }

        return originalFetch.call(authUtil, repoPath);
    };

    return {
        metrics,
        enterRevertPhase,
        restore() {
            authUtil.executeAuthorizedSourceBranchPush = originalPush;
            authUtil.fetchAuthorizedDisposableRemote = originalFetch;
        }
    };
}

const { spawnSync } = require('child_process');

const CHILD_RUNNER_PATH = path.join(
    __dirname,
    'lwcMergePublish.reconcileChildRunner.js'
);
const CHILD_RESULT_MARKER = 'LWC_RECONCILE_CHILD_RESULT:';
const RECONCILE_CHILD_TIMEOUT_MS = 300_000;
const {
    removeOwnedDisposableFixtureRoot
} = require('./lwcMergeDisposableFixtureLifecycle.util');

function parseChildRunnerOutput(stdout) {
    const lines = String(stdout || '')
        .split(/\r?\n/)
        .filter((line) => line.length > 0);

    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];

        if (line.startsWith(CHILD_RESULT_MARKER)) {
            return JSON.parse(line.slice(CHILD_RESULT_MARKER.length));
        }
    }

    return null;
}

function runIsolatedReconcileChildScenario(scenarioId) {
    const allowed = new Set([
        'R-P05',
        'R-P07',
        'R-E09',
        'R-V05',
        'R-V06',
        'R-V07'
    ]);

    if (!allowed.has(scenarioId)) {
        throw new Error(`Unsupported isolated reconcile scenario: ${scenarioId}`);
    }

    const result = spawnSync(process.execPath, [CHILD_RUNNER_PATH, scenarioId], {
        encoding: 'utf8',
        timeout: RECONCILE_CHILD_TIMEOUT_MS,
        maxBuffer: 20 * 1024 * 1024,
        env: process.env,
        windowsHide: true
    });

  const abortParentCleanup = (reason) => {
        const payload = parseChildRunnerOutput(result.stdout);

        if (payload?.fixtureRoot && payload?.fixtureCleanupVerified !== true) {
            removeOwnedDisposableFixtureRoot(payload.fixtureRoot).catch(() => {});
        }

        throw new Error(reason);
    };

    if (result.error) {
        const message =
            result.error.code === 'ETIMEDOUT'
                ? `Child reconcile scenario ${scenarioId} timed out.`
                : `Child reconcile scenario ${scenarioId} spawn failed: ${result.error.message}`;

        abortParentCleanup(message);
    }

    if (result.signal) {
        abortParentCleanup(
            `Child reconcile scenario ${scenarioId} terminated by signal ${result.signal}.`
        );
    }

    const payload = parseChildRunnerOutput(result.stdout);

    if (!payload) {
        abortParentCleanup(
            `Child reconcile scenario ${scenarioId} missing structured result. stderr: ${String(
                result.stderr || ''
            ).slice(0, 500)}`
        );
    }

    if (result.status !== 0 && payload.success) {
        throw new Error(
            `Child reconcile scenario ${scenarioId} returned success with nonzero exit code.`
        );
    }

    assert.strictEqual(
        payload.scenarioId,
        scenarioId,
        'Child result scenario identifier mismatch.'
    );

    if (!payload.success) {
        const diagnosticText = payload.assertionDiagnostics
            ? `\nChild assertion diagnostics:\n${JSON.stringify(
                  payload.assertionDiagnostics,
                  null,
                  2
              )}`
            : '';
        const cleanupText = payload.cleanupResult
            ? `\nChild cleanup verification:\n${JSON.stringify(
                  payload.cleanupResult,
                  null,
                  2
              )}`
            : '';

        throw new Error(
            (payload.failureReason ||
                `Child reconcile scenario ${scenarioId} failed without a reason.`) +
                diagnosticText +
                cleanupText
        );
    }

    return payload;
}

module.exports = {
    authContext,
    debugReconcile,
    sealAccountSummaryNoChangesSession,
    sealCustomerDashboardChangedSession,
    sealCustomerDashboardDeletableOnlySession,
    assertFixtureBPreconditions,
    armPublishingSession,
    publishChangedInRepo,
    revertChangedInRepo,
    buildMinimalSealedSessionForOwnership,
    snapshotOriginalPublicationEvidence,
    assertOriginalPublicationEvidencePreserved,
    observeAuthorizedBareRefs,
    pushCompetingSourceWriter,
    advanceBareDestinationBranch,
    restoreDeletedPathOnBareSource,
    removePublishedPathOnBareSource,
    applySourceModeDriftAtHead,
    installDisposablePublicationInstrumentation,
    runGitWithDisposableEnv,
    mapInventoryForRestoredPathVerification,
    runIsolatedReconcileChildScenario,
    parseChildRunnerOutput
};