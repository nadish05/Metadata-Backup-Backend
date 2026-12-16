'use strict';

const assert = require('assert');
const crypto = require('crypto');

const destinationOrgIdentity = require('./deploymentOrgLock/destinationOrgIdentity.service');

destinationOrgIdentity.resolveVerifiedDestinationOrgId = async ({ requestedOrgId } = {}) =>
    requestedOrgId || '00DTESTORG';

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    prepareLwcValidationBindingGate,
    verifyAuthoritativePublicationBinding,
    buildCompletedValidationBindingRecord
} = require('./deploymentLwcValidationBinding.service');
const {
    verifyCombinedDeploymentSource,
    verifyLwcPathInventoryAtCommit,
    setCombinedGitVerificationForTests,
    resetCombinedGitVerificationForTests,
    setReadTreeEntryAtRefForTests
} = require('./deploymentCombinedSourceVerification.service');
const {
    clearAllGrants,
    resetGrantTtlForTests
} = require('./deploymentCombinedSourceVerification.store');
const {
    clearAllSessions: clearLwcSessions,
    createSessionRecord: createLwcSession,
    sealSession: sealLwcSession,
    updateSession: updateLwcSession,
    SESSION_STATUS: LWC_SESSION_STATUS
} = require('./lwcMerge/lwcMergeSession.store');
const {
    clearAllSessions: clearApexSessions,
    createSessionRecord: createApexSession,
    sealSession: sealApexSession,
    SESSION_STATUS: APEX_SESSION_STATUS
} = require('./apexMerge/mergeSession.store');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMerge/lwcMergePublish.state');
const { PUBLISH_STATE: APEX_PUBLISH_STATE } = require('./apexMerge/apexMergePublish.service');
const { APPROVED_LWC_MERGE_REPOSITORY_URL } = require('./lwcMerge/lwcMergePublishAuth.util');
const deploymentValidationStatusStore = require('./deploymentValidationStatus.store');
const deploymentCheckOnlyGateService = require('./deploymentCheckOnlyGate.service');

const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const COMMIT_D = 'dddddddddddddddddddddddddddddddddddddddd';
const DIGEST_A = 'a'.repeat(64);

let pass = 0;
let fail = 0;
let lwcSessionId = null;
let apexSessionId = null;
let apexManifest = null;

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

function sha(content) {
    return crypto.createHash('sha256').update(String(content), 'utf8').digest('hex');
}

function seedLwcAtB(pathInventory) {
    clearLwcSessions();
    const created = createLwcSession({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG'
    });

    sealLwcSession(
        created.lwcMergeSessionId,
        { lwcManifestId: 'manifest-1', integrityDigest: DIGEST_A },
        []
    );

    updateLwcSession(created.lwcMergeSessionId, {
        status: LWC_SESSION_STATUS.SEALED,
        publication: {
            publicationId: 'pub-1',
            publishState: LWC_PUBLISH_STATE.PUBLISHED,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            observedRemoteHeadSha: COMMIT_B,
            publishedCommitSha: COMMIT_B,
            freshRemoteVerification: true,
            reconciliation: { currentPathsVerified: true },
            pathInventory
        }
    });

    lwcSessionId = created.lwcMergeSessionId;
}

function seedApexAtD({ superseded = false, publishedCommitSha = COMMIT_D } = {}) {
    clearApexSessions();
    const cls = 'public class Demo { }';
    const meta = '<ApexClass/>';
    const mergeManifestId = 'manifest_00000000-0000-4000-8000-000000000001';

    const session = createApexSession({
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        ownerVerifiedOrgId: '00DTESTORG',
        classes: [
            {
                metadataName: 'Demo',
                filePath: 'force-app/main/default/classes/Demo.cls',
                metaXmlPath: 'force-app/main/default/classes/Demo.cls-meta.xml',
                mergeMode: 'FULL',
                mergeBaseSha: 'base',
                conflictState: 'NONE',
                artifacts: {
                    cls: { content: cls, conflict: false },
                    metaXml: { content: meta, conflict: false }
                }
            }
        ],
        publish: {
            publishState: APEX_PUBLISH_STATE.PUBLISHED,
            publishedCommitSha,
            publishedClasses: [{ metadataName: 'Demo', filePath: 'force-app/main/default/classes/Demo.cls' }]
        }
    });

    apexManifest = {
        schemaVersion: 1,
        mergeManifestId,
        mergeSessionId: session.mergeSessionId,
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        deploymentEvidenceSuperseded: superseded,
        supersededReason: superseded ? 'PUBLICATION_REVERTED' : undefined,
        units: [
            {
                metadataName: 'Demo',
                filePath: 'force-app/main/default/classes/Demo.cls',
                metaXmlPath: 'force-app/main/default/classes/Demo.cls-meta.xml',
                artifacts: {
                    cls: { sha256: sha(cls), byteLength: Buffer.byteLength(cls, 'utf8') },
                    metaXml: { sha256: sha(meta), byteLength: Buffer.byteLength(meta, 'utf8') }
                }
            }
        ]
    };

    sealApexSession(session.mergeSessionId, apexManifest);
    apexSessionId = session.mergeSessionId;
}

function basePackage(overrides = {}) {
    return {
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        selectedMetadata: [],
        sourceCommitSha: COMMIT_D,
        lwcMergePublicationBinding: {
            lwcMergeSessionId: lwcSessionId,
            lwcManifestId: 'manifest-1',
            publicationId: 'pub-1',
            manifestDigest: DIGEST_A,
            lwcMergeBindingVersion: 3
        },
        apexMergeManifest: {
            mergeManifestId: apexManifest.mergeManifestId,
            mergeSessionId: apexSessionId
        },
        combinedSourceRecovery: {
            requested: true,
            candidateSourceCommitSha: COMMIT_D
        },
        ...overrides
    };
}

function auth() {
    return {
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DTESTORG'
    };
}

function applyDefaultGitMocks() {
    setCombinedGitVerificationForTests({
        prepareRepository: async () => '/tmp/combined-recovery-test-repo',
        remoteHeadVerifier: async () => {},
        apexArtifactsVerifier: async () => {},
        pathInventoryVerifier: async () => {}
    });
    setReadTreeEntryAtRefForTests(null);
}

async function main() {
    resetGrantTtlForTests();
    clearAllGrants();
    resetCombinedGitVerificationForTests();
    applyDefaultGitMocks();

    const inventory = [
        {
            relativePath: 'force-app/main/default/lwc/demo/demo.js',
            deleted: false,
            postPublishSha256: sha('lwc-content')
        }
    ];

    await run('1 combined verification issues grant for SABCD scenario', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        const result = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });

        assert.strictEqual(result.combinedSourceVerification.status, 'VERIFIED');
        assert.strictEqual(
            result.combinedSourceVerification.verifiedDeploymentSourceCommitSha,
            COMMIT_D
        );
        assert.strictEqual(
            result.combinedSourceVerification.historicalLwcPublicationCommitSha,
            COMMIT_B
        );
        assert.ok(result.combinedSourceVerification.verificationGrantId);
    });

    await run('2 preserved LWC artifacts pass inventory verification at D', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {},
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: verifyLwcPathInventoryAtCommit
        });
        setReadTreeEntryAtRefForTests(async (_repoPath, _sha, relativePath) => {
            if (relativePath.endsWith('demo.js')) {
                return { exists: true, sha256: sha('lwc-content') };
            }

            return { exists: false, sha256: null };
        });

        const result = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });

        assert.strictEqual(result.combinedSourceVerification.status, 'VERIFIED');
        applyDefaultGitMocks();
    });

    await run('2b binding gate accepts D with verification grant', async () => {
        const verification = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });

        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: basePackage({
                combinedSourceRecovery: {
                    requested: true,
                    candidateSourceCommitSha: COMMIT_D,
                    verificationGrantId:
                        verification.combinedSourceVerification.verificationGrantId
                }
            }),
            deploymentMode: 'VALIDATE',
            ...auth(),
            profileOnlyMinimalPackage: false
        });

        assert.strictEqual(gate.active, true);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_D);
        assert.strictEqual(gate.context.historicalLwcPublicationCommitSha, COMMIT_B);
        assert.strictEqual(
            gate.context.authoritativeSourceCommitSha,
            COMMIT_D
        );
    });

    await run('3 modified LWC file rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {},
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: async () => {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT,
                    'drift'
                );
            }
        });

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT
        );
        applyDefaultGitMocks();
    });

    await run('4 missing LWC file at candidate rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {},
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: verifyLwcPathInventoryAtCommit
        });
        setReadTreeEntryAtRefForTests(async () => ({ exists: false, sha256: null }));

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT
        );
        applyDefaultGitMocks();
    });

    await run('5 deleted LWC path reappearing at candidate rejected', async () => {
        seedLwcAtB([
            {
                relativePath: 'force-app/main/default/lwc/legacy/legacy.js',
                deleted: true,
                postPublishExists: false
            }
        ]);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {},
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: verifyLwcPathInventoryAtCommit
        });
        setReadTreeEntryAtRefForTests(async () => ({
            exists: true,
            sha256: sha('unexpected')
        }));

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT
        );
        applyDefaultGitMocks();
    });

    await run('6 source branch HEAD drift rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.STALE_SOURCE_COMMIT,
                    'Remote source branch HEAD moved.'
                );
            },
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: async () => {}
        });

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.STALE_SOURCE_COMMIT
        );
        applyDefaultGitMocks();
    });

    await run('4b missing path inventory rejected', async () => {
        seedLwcAtB([]);
        seedApexAtD();
        setCombinedGitVerificationForTests({
            prepareRepository: async () => '/tmp/combined-recovery-test-repo',
            remoteHeadVerifier: async () => {},
            apexArtifactsVerifier: async () => {},
            pathInventoryVerifier: verifyLwcPathInventoryAtCommit
        });

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.COMBINED_LWC_INVENTORY_UNAVAILABLE
        );
        applyDefaultGitMocks();
    });

    await run('7 obsolete B without grant rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: basePackage({
                    combinedSourceRecovery: {
                        requested: true,
                        candidateSourceCommitSha: COMMIT_D
                    }
                }),
                ...auth()
            }),
            BINDING_ERROR.OBSOLETE_PUBLICATION_COMMIT
        );
    });

    await run('8 superseded Apex evidence rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD({ superseded: true });

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.APEX_EVIDENCE_SUPERSEDED
        );
    });

    await run('9 comparison mismatch rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await expectCode(
            verifyCombinedDeploymentSource({
                ...auth(),
                deploymentPackage: basePackage({ comparisonId: 'cmp-other' })
            }),
            BINDING_ERROR.COMPARISON_MISMATCH
        );
    });

    await run('9b plan mismatch rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await expectCode(
            verifyCombinedDeploymentSource({
                ...auth(),
                deploymentPackage: basePackage({ deploymentPlanId: 'other-plan' })
            }),
            BINDING_ERROR.PLAN_MISMATCH
        );
    });

    await run('9c repository mismatch rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await expectCode(
            verifyCombinedDeploymentSource({
                ...auth(),
                deploymentPackage: basePackage({
                    repoUrl: 'https://github.com/example/other.git'
                })
            }),
            BINDING_ERROR.REPOSITORY_MISMATCH
        );
    });

    await run('9d org identity mismatch rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await expectCode(
            verifyCombinedDeploymentSource({
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DOTHERORG',
                deploymentPackage: basePackage()
            }),
            BINDING_ERROR.ORG_IDENTITY_MISMATCH
        );
    });

    await run('10 missing apex session rejected', async () => {
        seedLwcAtB(inventory);
        clearApexSessions();
        apexSessionId = 'merge_missing';

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.APEX_SESSION_NOT_FOUND
        );
    });

    await run('10b missing lwc session rejected', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        clearLwcSessions();

        await expectCode(
            verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() }),
            BINDING_ERROR.SESSION_NOT_FOUND
        );
    });

    await run('10c expired verification grant rejected at admission', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        const verification = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });
        clearAllGrants();

        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: basePackage({
                    combinedSourceRecovery: {
                        requested: true,
                        candidateSourceCommitSha: COMMIT_D,
                        verificationGrantId:
                            verification.combinedSourceVerification.verificationGrantId
                    }
                }),
                deploymentMode: 'VALIDATE',
                ...auth(),
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.COMBINED_RECOVERY_NOT_FOUND
        );
    });

    await run('11 stage5 binding record stores historical B and D', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        const verification = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });

        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: basePackage({
                combinedSourceRecovery: {
                    requested: true,
                    candidateSourceCommitSha: COMMIT_D,
                    verificationGrantId:
                        verification.combinedSourceVerification.verificationGrantId
                }
            }),
            deploymentMode: 'VALIDATE',
            ...auth(),
            profileOnlyMinimalPackage: false
        });

        const record = buildCompletedValidationBindingRecord({
            validationId: 'validation_test',
            context: gate.context,
            orgId: '00DTESTORG',
            generatedDeploymentPackage: { metadata: [] },
            validatedSourceCommitSha: COMMIT_D,
            checkOnlyDeployment: deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
            deploymentReadiness: { canDeploy: true },
            deploymentExecution: null
        });

        assert.strictEqual(record.validatedSourceCommitSha, COMMIT_D);
        assert.strictEqual(record.historicalLwcPublicationCommitSha, COMMIT_B);
        assert.ok(record.combinedSourceRecovery.verificationGrantId);
    });

    await run('12 deploy rejects stale validation binding for B after D recovery', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();
        deploymentValidationStatusStore.clearAllJobs();

        const validationId = deploymentValidationStatusStore.createJob();
        deploymentValidationStatusStore.completeJob(validationId, {
            lwcValidationBinding: {
                status: 'COMPLETED',
                validatedSourceCommitSha: COMMIT_B,
                comparisonId: 'cmp-1',
                deploymentPlanId: 'plan-1',
                canonicalRepo: 'https://github.com/nadish05/new-salesforce-backup.git',
                sourceBranch: 'feature/lwc',
                destinationBranch: 'main',
                lwcMergeSessionId: lwcSessionId,
                lwcManifestId: 'manifest-1',
                publicationId: 'pub-1',
                manifestDigest: DIGEST_A,
                lwcMergeBindingVersion: 3,
                destinationOrgId: '00DTESTORG'
            },
            checkOnlyDeployment: deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
            deploymentReadiness: { canDeploy: true }
        });

        const verification = await verifyCombinedDeploymentSource({
            ...auth(),
            deploymentPackage: basePackage()
        });

        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: basePackage({
                    validatedValidationId: validationId,
                    combinedSourceRecovery: {
                        requested: true,
                        candidateSourceCommitSha: COMMIT_D,
                        verificationGrantId:
                            verification.combinedSourceVerification.verificationGrantId
                    }
                }),
                deploymentMode: 'DEPLOY',
                ...auth(),
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await run('13 historical LWC publication record untouched', async () => {
        seedLwcAtB(inventory);
        seedApexAtD();

        await verifyCombinedDeploymentSource({ ...auth(), deploymentPackage: basePackage() });

        const { getSession } = require('./lwcMerge/lwcMergeSession.store');
        const stored = getSession(lwcSessionId);

        assert.strictEqual(stored.publication.observedRemoteHeadSha, COMMIT_B);
        assert.strictEqual(stored.publication.publicationId, 'pub-1');
    });

    await run('15 apex-only validation gate remains inactive without LWC binding', async () => {
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc',
                destinationBranch: 'main',
                comparisonId: 'cmp-1',
                deploymentPlanId: 'plan-1',
                selectedMetadata: [],
                sourceCommitSha: COMMIT_D
            },
            deploymentMode: 'VALIDATE',
            ...auth(),
            profileOnlyMinimalPackage: false
        });

        assert.strictEqual(gate.active, false);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_D);
    });

    await run('14 ordinary B binding still works with live apex session', async () => {
        seedLwcAtB(inventory);
        seedApexAtD({ publishedCommitSha: COMMIT_B });
        apexManifest = {
            ...apexManifest,
            mergeSessionId: apexSessionId
        };

        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: basePackage({
                sourceCommitSha: COMMIT_B,
                combinedSourceRecovery: undefined,
                apexMergeManifest: {
                    mergeManifestId: apexManifest.mergeManifestId,
                    mergeSessionId: apexSessionId
                }
            }),
            ...auth()
        });

        assert.strictEqual(context.authoritativeSourceCommitSha, COMMIT_B);
        assert.strictEqual(context.combinedSourceRecovery, null);
    });

    console.log(`Combined source recovery tests: ${pass} passed, ${fail} failed`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});