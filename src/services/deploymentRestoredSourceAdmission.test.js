'use strict';

const assert = require('assert');

const destinationOrgIdentity = require('./deploymentOrgLock/destinationOrgIdentity.service');

destinationOrgIdentity.resolveVerifiedDestinationOrgId = async ({
    requestedOrgId
} = {}) => requestedOrgId || '00DTESTORG';

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    prepareLwcValidationBindingGate,
    verifyAuthoritativePublicationBinding
} = require('./deploymentLwcValidationBinding.service');
const {
    RESTORED_SOURCE_ERROR,
    PUBLICATION_ROLE,
    verifyRestoredSourceAdmission,
    buildRestoredSourceValidationBindingRecord,
    assertRestoredSourceValidationRecordMatches,
    assertOrdinaryPinnedRecordNotRestored,
    assertRestoredSourceDeployStillValid,
    verifyLwcRestoredPathInventoryAtCommit,
    resolveLwcRestoredVerificationInventory,
    setRestoredSourceGitVerificationForTests,
    resetRestoredSourceGitVerificationForTests
} = require('./deploymentRestoredSourceAdmission.service');
const {
    clearAllSessions,
    createSessionRecord,
    sealSession,
    updateSession,
    getSession: getLwcSession,
    SESSION_STATUS
} = require('./lwcMerge/lwcMergeSession.store');
const {
    clearAllSessions: clearApexSessions,
    createSessionRecord: createApexSession,
    sealSession: sealApexSession,
    updateSession: updateApexSession,
    SESSION_STATUS: APEX_SESSION_STATUS
} = require('./apexMerge/mergeSession.store');
const { PUBLISH_STATE: APEX_PUBLISH_STATE } = require('./apexMerge/apexMergePublish.service');
const { REVERT_STATE: APEX_REVERT_STATE } = require('./apexMerge/apexMergeRevertPublish.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMerge/lwcMergePublish.state');
const { APPROVED_LWC_MERGE_REPOSITORY_URL } = require('./lwcMerge/lwcMergePublishAuth.util');
const deploymentValidationStatusStore = require('./deploymentValidationStatus.store');
const deploymentCheckOnlyGateService = require('./deploymentCheckOnlyGate.service');
const workspaceService = require('./deploymentWorkspace.service');

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const COMMIT_C = 'cccccccccccccccccccccccccccccccccccccccc';
const COMMIT_PUB = 'dddddddddddddddddddddddddddddddddddddddd';
const DIGEST_A = 'a'.repeat(64);
const PRE_HASH = 'e'.repeat(64);
const POST_HASH = 'f'.repeat(64);
const META_HASH = '1'.repeat(64);

let pass = 0;
let fail = 0;
let treeMap = {};
let remoteHead = COMMIT_C;
let remoteVerifierCalls = 0;
let workspaceImmutableSourceRestore = null;

function stubWorkspaceImmutableSourceVerifierForTests() {
    if (!workspaceImmutableSourceRestore) {
        workspaceImmutableSourceRestore = {
            assertRemoteBranchHeadMatches:
                workspaceService.assertRemoteBranchHeadMatches,
            assertCommitExists: workspaceService.assertCommitExists,
            resolveImmutableSourceCommit:
                workspaceService.resolveImmutableSourceCommit
        };
    }

    workspaceService.assertRemoteBranchHeadMatches = async () => undefined;
    workspaceService.assertCommitExists = async () => undefined;
    workspaceService.resolveImmutableSourceCommit = async (
        _repoPath,
        _sourceBranch,
        sourceCommitSha
    ) => normalizeRef(sourceCommitSha);
}

function restoreWorkspaceImmutableSourceVerifierForTests() {
    if (!workspaceImmutableSourceRestore) {
        return;
    }

    Object.assign(workspaceService, workspaceImmutableSourceRestore);
    workspaceImmutableSourceRestore = null;
}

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
            throw new Error(`Expected error code ${code}`);
        },
        (error) => {
            if (!(error instanceof DeploymentLwcBindingError)) {
                throw new Error(
                    [
                        `Expected DeploymentLwcBindingError with code ${code}`,
                        `Actual type: ${error?.name || typeof error}`,
                        `Message: ${error?.message || '(none)'}`,
                        `Code: ${error?.code || '(none)'}`,
                        error?.stack || '(no stack)'
                    ].join('\n')
                );
            }

            assert.strictEqual(error.code, code);
        }
    );
}

function mockReadTree(repoPath, ref, relativePath) {
    const key = `${normalizeRef(ref)}:${relativePath}`;
    const entry = treeMap[key];

    if (!entry) {
        return { exists: false, sha256: null, gitBlobId: null };
    }

    if (entry.missing) {
        return { exists: false, sha256: null, gitBlobId: null };
    }

    return {
        exists: true,
        sha256: entry.sha256,
        gitBlobId: entry.sha256.slice(0, 40)
    };
}

function normalizeRef(ref) {
    return String(ref || '').trim().toLowerCase();
}

function installGitMocks() {
    treeMap = {};
    remoteHead = COMMIT_C;
    remoteVerifierCalls = 0;
    setRestoredSourceGitVerificationForTests({
        prepareRepository: async () => '/tmp/restored-source-repo',
        readTreeEntryAtRef: mockReadTree,
        remoteHeadVerifier: async (_repo, _branch, candidateSha) => {
            remoteVerifierCalls += 1;

            if (normalizeRef(candidateSha) !== normalizeRef(remoteHead)) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.STALE_SOURCE_COMMIT,
                    'Remote HEAD does not match candidate pin.'
                );
            }
        },
        lwcSurvivingVerifier: async () => undefined,
        apexSurvivingVerifier: async () => undefined
    });
    stubWorkspaceImmutableSourceVerifierForTests();
}

function restoredAdmission(overrides = {}) {
    const lwcRole =
        overrides.lwcRole ?? PUBLICATION_ROLE.REVERTED;
    const apexRole =
        overrides.apexRole ?? PUBLICATION_ROLE.SKIPPED;

    const apex = { role: apexRole };

    if (apexRole !== PUBLICATION_ROLE.SKIPPED) {
        apex.mergeSessionId = overrides.apexSessionId || null;
        apex.mergeManifestId = overrides.apexManifestId || null;
    } else if (overrides.apexSessionId || overrides.apexManifestId) {
        apex.mergeSessionId = overrides.apexSessionId || null;
        apex.mergeManifestId = overrides.apexManifestId || null;
    }

    const lwc = { role: lwcRole };

    if (lwcRole !== PUBLICATION_ROLE.SKIPPED) {
        lwc.lwcMergeSessionId = overrides.lwcSessionId || null;
        lwc.lwcManifestId = overrides.lwcManifestId || 'manifest-1';
    } else if (overrides.lwcSessionId || overrides.lwcManifestId) {
        lwc.lwcMergeSessionId = overrides.lwcSessionId || null;
        lwc.lwcManifestId = overrides.lwcManifestId || null;
    }

    return {
        requested: true,
        apex,
        lwc
    };
}

function basePackage(overrides = {}) {
    return {
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        selectedMetadata: [],
        sourceCommitSha: COMMIT_C,
        restoredSourceAdmission: restoredAdmission(overrides.restored || {}),
        ...overrides
    };
}

function seedLwcRevertedSession({
    pathInventory = defaultChangedInventory(),
    revertNoGitCommit = false,
    publishedCommitSha = COMMIT_PUB,
    publishState = LWC_PUBLISH_STATE.PUBLISHED
} = {}) {
    clearAllSessions();
    const manifest = {
        lwcManifestId: 'manifest-1',
        bundles: [],
        integrityDigest: DIGEST_A
    };
    const created = createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG'
    });
    const sessionId = created.lwcMergeSessionId;
    sealSession(sessionId, manifest, []);
    updateSession(sessionId, {
        status: SESSION_STATUS.SEALED,
        publication: {
            publicationId: 'pub-1',
            publishState,
            revertState: LWC_REVERT_STATE.REVERTED,
            publishedCommitSha,
            revertCommitSha: revertNoGitCommit ? null : COMMIT_C,
            revertNoGitCommit,
            revertReconciliation: { currentPathsVerified: true },
            freshRemoteVerification: false,
            pathInventory
        }
    });
    return sessionId;
}

function seedLwcSurvivingSession() {
    clearAllSessions();
    const manifest = {
        lwcManifestId: 'manifest-lwc-survive',
        bundles: [],
        integrityDigest: DIGEST_A
    };
    const created = createSessionRecord({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG'
    });
    const sessionId = created.lwcMergeSessionId;
    sealSession(sessionId, manifest, []);
    updateSession(sessionId, {
        status: SESSION_STATUS.SEALED,
        publication: {
            publicationId: 'pub-survive',
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            publishedCommitSha: COMMIT_PUB,
            freshRemoteVerification: true,
            reconciliation: { currentPathsVerified: true },
            pathInventory: defaultChangedInventory()
        }
    });
    return sessionId;
}

function seedApexRevertedSession() {
    clearApexSessions();
    const session = createApexSession({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG',
        inputMergePins: { sourceHeadSha: COMMIT_A },
        classes: [
            {
                metadataName: 'Foo',
                filePath: 'force-app/main/default/classes/Foo.cls',
                metaXmlPath: 'force-app/main/default/classes/Foo.cls-meta.xml',
                artifacts: {
                    cls: {
                        content: 'pre',
                        sha256: PRE_HASH
                    },
                    metaXml: {
                        content: '<meta/>',
                        sha256: META_HASH
                    }
                }
            }
        ],
        publish: {
            publishState: APEX_PUBLISH_STATE.PUBLISHED,
            publishedCommitSha: COMMIT_PUB,
            publishedClasses: [
                {
                    metadataName: 'Foo',
                    filePath: 'force-app/main/default/classes/Foo.cls'
                }
            ]
        },
        revert: {
            revertState: APEX_REVERT_STATE.REVERTED,
            revertCommitSha: COMMIT_C,
            noGitCommit: false
        }
    });

    const sessionId = session.mergeSessionId;

    const manifestUnits = [
        {
            metadataName: 'Foo',
            filePath: 'force-app/main/default/classes/Foo.cls',
            metaXmlPath: 'force-app/main/default/classes/Foo.cls-meta.xml',
            artifacts: {
                cls: { sha256: POST_HASH },
                metaXml: { sha256: PRE_HASH }
            }
        }
    ];

    sealApexSession(sessionId, {
        mergeManifestId: 'manifest-apex-1',
        mergeSessionId: sessionId,
        units: manifestUnits
    });

    updateApexSession(sessionId, {
        status: APEX_SESSION_STATUS.REVERTED,
        manifest: {
            mergeManifestId: 'manifest-apex-1',
            mergeSessionId: sessionId,
            deploymentEvidenceSuperseded: true,
            supersededAt: '2026-01-01T00:00:00.000Z',
            supersededReason: 'PUBLICATION_REVERTED',
            units: manifestUnits
        },
        artifactHandoff: {
            authorized: false,
            revokedAt: '2026-01-01T00:00:00.000Z',
            revokeReason: 'PUBLICATION_REVERTED',
            mergeSessionId: sessionId
        }
    });

    return sessionId;
}

function seedApexSurvivingSession() {
    clearApexSessions();
    const session = createApexSession({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG',
        classes: [],
        publish: {
            publishState: APEX_PUBLISH_STATE.PUBLISHED,
            publishedCommitSha: COMMIT_PUB
        }
    });

    const sessionId = session.mergeSessionId;

    sealApexSession(sessionId, {
        mergeManifestId: 'manifest-apex-survive',
        mergeSessionId: sessionId,
        units: []
    });

    return sessionId;
}

function defaultChangedInventory() {
    return [
        {
            relativePath: 'force-app/main/default/lwc/demo/demo.js',
            prePublishExists: true,
            prePublishSha256: PRE_HASH,
            postPublishExists: true,
            postPublishSha256: POST_HASH
        }
    ];
}

function stageLwcRestoredTree() {
    for (const entry of defaultChangedInventory()) {
        treeMap[`${COMMIT_C}:${entry.relativePath}`] = {
            sha256: entry.prePublishSha256
        };
        treeMap[`${COMMIT_A}:${entry.relativePath}`] = {
            sha256: entry.prePublishSha256
        };
    }
}

function stageApexRestoredTree(headSha = COMMIT_C) {
    const clsPath = 'force-app/main/default/classes/Foo.cls';
    const metaPath = 'force-app/main/default/classes/Foo.cls-meta.xml';
    treeMap[`${headSha}:${clsPath}`] = { sha256: PRE_HASH };
    treeMap[`${headSha}:${metaPath}`] = { sha256: META_HASH };
    treeMap[`${COMMIT_A}:${clsPath}`] = { sha256: PRE_HASH };
    treeMap[`${COMMIT_A}:${metaPath}`] = { sha256: META_HASH };
}

function stageCombinedSurvivingApexRestoredLwc() {
    stageLwcRestoredTree();
}

function stageMixedRevertApexRevertedLwcSurvivingTrees() {
    stageApexRestoredTree();
    for (const entry of defaultChangedInventory()) {
        treeMap[`${COMMIT_C}:${entry.relativePath}`] = {
            sha256: entry.postPublishSha256
        };
    }
}

function seedRestoredValidationRecord(context, sha = COMMIT_C) {
    const validationId = deploymentValidationStatusStore.createJob();
    const record = buildRestoredSourceValidationBindingRecord({
        validationId,
        context,
        orgId: '00DTESTORG',
        generatedDeploymentPackage: null,
        validatedSourceCommitSha: sha,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
        deploymentReadiness: { canDeploy: true },
        deploymentExecution: null
    });
    deploymentValidationStatusStore.completeJob(validationId, {
        validatedSourceCommitSha: sha,
        restoredSourceValidationBinding: record,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
        deploymentReadiness: { canDeploy: true }
    });
    return validationId;
}

async function main() {
    deploymentValidationStatusStore.clearAllJobs();
    resetRestoredSourceGitVerificationForTests();
    restoreWorkspaceImmutableSourceVerifierForTests();

    await run('1 apex skipped LWC actual revert verified pin', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        assert.strictEqual(context.authoritativeSourceCommitSha, COMMIT_C);
        assert.ok(remoteVerifierCalls >= 1);
    });

    await run('2 LWC skipped apex actual revert verified pin', async () => {
        installGitMocks();
        stageApexRestoredTree();
        const apexSessionId = seedApexRevertedSession();
        const pkg = basePackage({
            sourceCommitSha: COMMIT_C,
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SKIPPED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('3 published apex plus restored LWC at one commit', async () => {
        installGitMocks();
        stageCombinedSurvivingApexRestoredLwc();
        const lwcSessionId = seedLwcRevertedSession();
        const apexSessionId = seedApexSurvivingSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-survive'
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                apexSessionId,
                apexManifestId: 'manifest-apex-survive',
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SURVIVING_PUBLICATION
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('4 restored apex plus published LWC at one commit', async () => {
        installGitMocks();
        stageMixedRevertApexRevertedLwcSurvivingTrees();
        const apexSessionId = seedApexRevertedSession();
        const lwcSessionId = seedLwcSurvivingSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcManifestId: 'manifest-lwc-survive',
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('5 both publications reverted', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        stageApexRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const apexSessionId = seedApexRevertedSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('6 LWC no-op revert at verified current HEAD', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        remoteHead = COMMIT_C;
        const lwcSessionId = seedLwcRevertedSession({ revertNoGitCommit: true });
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('7 apex no-op revert at verified current HEAD', async () => {
        installGitMocks();
        stageApexRestoredTree();
        const apexSessionId = seedApexRevertedSession();
        updateApexSession(apexSessionId, {
            revert: {
                revertState: APEX_REVERT_STATE.REVERTED,
                revertCommitSha: null,
                noGitCommit: true
            }
        });
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SKIPPED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('8 restored validation then matching bound deploy gate', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        const validationId = seedRestoredValidationRecord(context);
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                ...pkg,
                validatedValidationId: validationId
            },
            deploymentMode: 'DEPLOY',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.restoredSourceActive, true);
    });

    await run('9 no-op revert HEAD equals publication SHA accepted when content verifies', async () => {
        installGitMocks();
        remoteHead = COMMIT_PUB;
        stageLwcRestoredTree();
        treeMap[`${COMMIT_PUB}:force-app/main/default/lwc/demo/demo.js`] = {
            sha256: PRE_HASH
        };
        const lwcSessionId = seedLwcRevertedSession({
            publishedCommitSha: COMMIT_PUB,
            revertNoGitCommit: true
        });
        const pkg = basePackage({
            sourceCommitSha: COMMIT_PUB,
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('9b publication SHA no longer remote HEAD rejected', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        remoteHead = COMMIT_C;
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            sourceCommitSha: COMMIT_PUB,
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.STALE_SOURCE_COMMIT
        );
    });

    await run('9c obsolete publication content at current HEAD rejected', async () => {
        installGitMocks();
        remoteHead = COMMIT_PUB;
        treeMap[`${COMMIT_PUB}:force-app/main/default/lwc/demo/demo.js`] = {
            sha256: POST_HASH
        };
        const lwcSessionId = seedLwcRevertedSession({
            publishedCommitSha: COMMIT_PUB,
            revertNoGitCommit: true
        });
        const pkg = basePackage({
            sourceCommitSha: COMMIT_PUB,
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.METADATA_DRIFT
        );
    });

    await run('10 pending revert rejected', async () => {
        installGitMocks();
        const lwcSessionId = seedLwcRevertedSession();
        updateSession(lwcSessionId, {
            publication: {
                ...getLwcSession(lwcSessionId).publication,
                revertState: LWC_REVERT_STATE.REVERTING
            }
        });
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.REVERT_UNCERTAIN
        );
    });

    await run('11 restored metadata bytes mismatch', async () => {
        installGitMocks();
        treeMap[`${COMMIT_C}:force-app/main/default/lwc/demo/demo.js`] = {
            sha256: POST_HASH
        };
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.METADATA_DRIFT
        );
    });

    await run('12 remote branch advances after pin rejected', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        remoteHead = COMMIT_B;
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.STALE_SOURCE_COMMIT
        );
    });

    await run('13 ordinary validation cannot authorize restored deploy', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const validationId = deploymentValidationStatusStore.createJob();
        deploymentValidationStatusStore.completeJob(validationId, {
            validatedSourceCommitSha: COMMIT_C,
            checkOnlyDeployment:
                deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                    success: true
                }),
            deploymentReadiness: { canDeploy: true }
        });
        const pkg = basePackage({
            validatedValidationId: validationId,
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: pkg,
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH
        );
    });

    await run('14 restored validation cannot authorize ordinary pinned deploy', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        const validationId = seedRestoredValidationRecord(context);
        await expectCode(
            Promise.resolve().then(() =>
                assertOrdinaryPinnedRecordNotRestored({
                    validatedValidationId: validationId
                })
            ),
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH
        );
    });

    await run('15 conflicting publication binding rejected', async () => {
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            lwcMergePublicationBinding: {
                lwcMergeSessionId: lwcSessionId,
                lwcManifestId: 'manifest-1',
                publicationId: 'pub-1',
                manifestDigest: DIGEST_A,
                lwcMergeBindingVersion: 3
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: pkg,
                deploymentMode: 'VALIDATE',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            RESTORED_SOURCE_ERROR.CONFLICT_WITH_PUBLICATION_BINDING
        );
    });

    await run('16 active publication binding still rejects reverted publication', async () => {
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = {
            repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
            sourceBranch: 'feature/lwc',
            comparisonId: 'cmp-1',
            deploymentPlanId: 'plan-1',
            sourceCommitSha: COMMIT_PUB,
            lwcMergePublicationBinding: {
                lwcMergeSessionId: lwcSessionId,
                lwcManifestId: 'manifest-1',
                publicationId: 'pub-1',
                manifestDigest: DIGEST_A,
                lwcMergeBindingVersion: 3
            }
        };
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.PUBLICATION_REVERTED
        );
    });

    await run('17 ordinary pinned validate gate unchanged', async () => {
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc',
                sourceCommitSha: COMMIT_A
            },
            deploymentMode: 'VALIDATE',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, false);
        assert.strictEqual(gate.restoredSourceActive, undefined);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_A);
    });

    await run('18 restored admission requires explicit requested flag', async () => {
        const pkg = basePackage({
            restoredSourceAdmission: { requested: false }
        });
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: pkg,
            deploymentMode: 'VALIDATE',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.restoredSourceActive, undefined);
    });

    await run('19 wrong comparison id rejected', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            comparisonId: 'cmp-other',
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH
        );
    });

    await run('20 no REVERTED role rejected', async () => {
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcRole: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.ROLE_NOT_AUTHORIZED
        );
    });

    await run('21 apex manifest present but apex SKIPPED rejected', async () => {
        installGitMocks();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: 'apex-orphan',
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.PARTICIPATING_EVIDENCE_MISMATCH
        );
    });

    await run('22 empty changed inventory uses full publication inventory', async () => {
        installGitMocks();
        const unchangedOnly = [
            {
                relativePath: 'force-app/main/default/lwc/demo/demo.js',
                prePublishExists: true,
                prePublishSha256: PRE_HASH,
                postPublishExists: true,
                postPublishSha256: PRE_HASH
            }
        ];
        treeMap[`${COMMIT_C}:force-app/main/default/lwc/demo/demo.js`] = {
            sha256: PRE_HASH
        };
        const lwcSessionId = seedLwcRevertedSession({
            pathInventory: unchangedOnly,
            publishState: LWC_PUBLISH_STATE.NO_CHANGES
        });
        const session = getLwcSession(lwcSessionId);
        const resolved = resolveLwcRestoredVerificationInventory(session, []);
        assert.strictEqual(resolved.length, 1);
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
    });

    await run('23 apex metaXml restored verification enforced', async () => {
        installGitMocks();
        stageApexRestoredTree();
        treeMap[
            `${COMMIT_C}:force-app/main/default/classes/Foo.cls-meta.xml`
        ] = { sha256: POST_HASH };
        const apexSessionId = seedApexRevertedSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SKIPPED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.METADATA_DRIFT
        );
    });

    await run('24 bypass removing restored admission on deploy rejected', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        const validationId = seedRestoredValidationRecord(context);
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: {
                    repoUrl: pkg.repoUrl,
                    sourceBranch: pkg.sourceBranch,
                    comparisonId: pkg.comparisonId,
                    deploymentPlanId: pkg.deploymentPlanId,
                    sourceCommitSha: COMMIT_C,
                    validatedValidationId: validationId,
                    selectedMetadata: []
                },
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH
        );
    });

    await run('25 scope change invalidates restored deploy binding', async () => {
        installGitMocks();
        stageLwcRestoredTree();
        const lwcSessionId = seedLwcRevertedSession();
        const pkg = basePackage({
            selectedMetadata: [{ metadataType: 'ApexClass', metadataName: 'Foo' }],
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcRole: PUBLICATION_ROLE.REVERTED,
                apexRole: PUBLICATION_ROLE.SKIPPED
            })
        });
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        const validationId = seedRestoredValidationRecord(context);
        context.validatedValidationId = validationId;
        context.priorValidationBinding =
            deploymentValidationStatusStore.getJob(validationId).result
                .restoredSourceValidationBinding;
        const mutatedPackage = {
            ...pkg,
            validatedValidationId: validationId,
            selectedMetadata: [
                { metadataType: 'ApexClass', metadataName: 'Foo' },
                { metadataType: 'ApexClass', metadataName: 'Bar' }
            ]
        };
        await expectCode(
            assertRestoredSourceDeployStillValid({
                context,
                deploymentPackage: mutatedPackage,
                repoPath: '/tmp/restored-source-repo',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                generatedDeploymentPackage: null
            }),
            RESTORED_SOURCE_ERROR.SCOPE_MISMATCH
        );
    });

    await run(
        '27 REVERTED apex without terminal revert evidence rejected',
        async () => {
            installGitMocks();
            stageApexRestoredTree();
            const apexSessionId = seedApexRevertedSession();
            updateApexSession(apexSessionId, {
                revert: {
                    revertState: APEX_REVERT_STATE.REVERTING,
                    revertCommitSha: null,
                    noGitCommit: false
                }
            });
            const pkg = basePackage({
                apexMergeManifest: {
                    mergeSessionId: apexSessionId,
                    mergeManifestId: 'manifest-apex-1'
                },
                restoredSourceAdmission: restoredAdmission({
                    apexSessionId,
                    apexManifestId: 'manifest-apex-1',
                    lwcRole: PUBLICATION_ROLE.SKIPPED,
                    apexRole: PUBLICATION_ROLE.REVERTED
                })
            });
            await expectCode(
                verifyRestoredSourceAdmission({
                    deploymentPackage: pkg,
                    refreshToken: 'rt',
                    instanceUrl: 'https://example.my.salesforce.com',
                    orgId: '00DTESTORG'
                }),
                RESTORED_SOURCE_ERROR.REVERT_NOT_CONFIRMED
            );
        }
    );

    await run(
        '28 REVERTED apex session with SURVIVING_PUBLICATION role rejected',
        async () => {
            installGitMocks();
            stageMixedRevertApexRevertedLwcSurvivingTrees();
            const apexSessionId = seedApexRevertedSession();
            const lwcSessionId = seedLwcRevertedSession();
            const pkg = basePackage({
                apexMergeManifest: {
                    mergeSessionId: apexSessionId,
                    mergeManifestId: 'manifest-apex-1'
                },
                restoredSourceAdmission: restoredAdmission({
                    lwcSessionId,
                    apexSessionId,
                    apexManifestId: 'manifest-apex-1',
                    lwcRole: PUBLICATION_ROLE.REVERTED,
                    apexRole: PUBLICATION_ROLE.SURVIVING_PUBLICATION
                })
            });
            await expectCode(
                verifyRestoredSourceAdmission({
                    deploymentPackage: pkg,
                    refreshToken: 'rt',
                    instanceUrl: 'https://example.my.salesforce.com',
                    orgId: '00DTESTORG'
                }),
                RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED
            );
        }
    );

    await run('29 missing apex manifest rejected', async () => {
        installGitMocks();
        stageApexRestoredTree();
        const apexSessionId = seedApexRevertedSession();
        updateApexSession(apexSessionId, { manifest: null });
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SKIPPED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED
        );
    });

    await run('30 missing LWC session returns not found', async () => {
        installGitMocks();
        stageMixedRevertApexRevertedLwcSurvivingTrees();
        const apexSessionId = seedApexRevertedSession();
        const lwcSessionId = seedLwcSurvivingSession();
        clearAllSessions();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-apex-1'
            },
            restoredSourceAdmission: restoredAdmission({
                lwcSessionId,
                lwcManifestId: 'manifest-lwc-survive',
                apexSessionId,
                apexManifestId: 'manifest-apex-1',
                lwcRole: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.SESSION_NOT_FOUND
        );
    });

    await run('31 incorrect apex manifest correlation rejected', async () => {
        installGitMocks();
        stageApexRestoredTree();
        const apexSessionId = seedApexRevertedSession();
        const pkg = basePackage({
            apexMergeManifest: {
                mergeSessionId: apexSessionId,
                mergeManifestId: 'manifest-wrong'
            },
            restoredSourceAdmission: restoredAdmission({
                apexSessionId,
                apexManifestId: 'manifest-wrong',
                lwcRole: PUBLICATION_ROLE.SKIPPED,
                apexRole: PUBLICATION_ROLE.REVERTED
            })
        });
        await expectCode(
            verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH
        );
    });

    await run('26 verifyLwcRestoredPathInventory deletion semantics', async () => {
        installGitMocks();
        const inventory = [
            {
                relativePath: 'force-app/main/default/lwc/newOnly/newOnly.js',
                prePublishExists: false,
                prePublishSha256: null
            }
        ];
        treeMap[`${COMMIT_C}:force-app/main/default/lwc/newOnly/newOnly.js`] = {
            missing: true
        };
        await verifyLwcRestoredPathInventoryAtCommit(
            inventory,
            '/repo',
            COMMIT_C
        );
    });

    console.log(`\nRestored-source admission tests: ${pass} passed, ${fail} failed`);
}

main();