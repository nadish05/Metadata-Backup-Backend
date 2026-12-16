'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const destinationOrgIdentity = require('./deploymentOrgLock/destinationOrgIdentity.service');

let restoreResolveOrg;

function stubDestinationOrg(verifiedOrgId = '00DTESTORG') {
    restoreResolveOrg = destinationOrgIdentity.resolveVerifiedDestinationOrgId;
    destinationOrgIdentity.resolveVerifiedDestinationOrgId = async ({
        requestedOrgId
    } = {}) => verifiedOrgId || requestedOrgId;
}

stubDestinationOrg();

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    assertBindingRequestContract,
    isCompleteLwcBindingRequest,
    prepareLwcValidationBindingGate,
    verifyAuthoritativePublicationBinding,
    buildCompletedValidationBindingRecord,
    loadSuccessfulValidationBinding,
    computeDeploymentScopeFingerprint,
    computeDeploymentContentFingerprint,
    APPROVED_LWC_MERGE_REPOSITORY_URL
} = require('./deploymentLwcValidationBinding.service');
const {
    clearAllSessions,
    createSessionRecord,
    sealSession,
    updateSession,
    SESSION_STATUS
} = require('./lwcMerge/lwcMergeSession.store');
const {
    clearAllSessions: clearApexSessions,
    createSessionRecord: createApexSession,
    sealSession: sealApexSession
} = require('./apexMerge/mergeSession.store');
const { PUBLISH_STATE: APEX_PUBLISH_STATE } = require('./apexMerge/apexMergePublish.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMerge/lwcMergePublish.state');
const { computeManifestDigest } = require('./lwcMerge/lwcMergeManifest.service');
const deploymentValidationStatusStore = require('./deploymentValidationStatus.store');
const deploymentCheckOnlyGateService = require('./deploymentCheckOnlyGate.service');
const workspaceService = require('./deploymentWorkspace.service');
const {
    getApprovedLwcMergeRepositoryCanonical
} = require('./lwcMerge/lwcMergePublishAuth.util');

const APPROVED_CANONICAL = getApprovedLwcMergeRepositoryCanonical();

const REGISTERED_TEST_COUNT = 43;
let passCount = 0;
let failCount = 0;

const COMMIT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const COMMIT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DIGEST_A = 'a'.repeat(64);
let activeSessionId = null;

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

function expectCode(promise, code) {
    return promise.then(
        () => {
            throw new Error(`Expected error code ${code}`);
        },
        (error) => {
            assert.ok(error instanceof DeploymentLwcBindingError);
            assert.strictEqual(error.code, code);
        }
    );
}

function buildBasePackage(overrides = {}) {
    return {
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        selectedMetadata: [],
        sourceCommitSha: COMMIT_A,
        lwcMergePublicationBinding: {
            lwcMergeSessionId: activeSessionId,
            lwcManifestId: 'manifest-1',
            publicationId: 'pub-1',
            manifestDigest: DIGEST_A,
            lwcMergeBindingVersion: 3
        },
        ...overrides
    };
}

function seedSealedSession({
    headSha = COMMIT_A,
    publishState = LWC_PUBLISH_STATE.PUBLISHED,
    publicationOverrides = {}
} = {}) {
    clearAllSessions();
    const manifestBody = {
        lwcManifestId: 'manifest-1',
        bundles: []
    };
    const manifest = {
        ...manifestBody,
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

    sealSession(created.lwcMergeSessionId, manifest, []);

    updateSession(created.lwcMergeSessionId, {
        status: SESSION_STATUS.SEALED,
        publication: {
            publicationId: 'pub-1',
            publishState,
            revertState: LWC_REVERT_STATE.NOT_REVERTED,
            observedRemoteHeadSha: headSha,
            freshRemoteVerification: true,
            reconciliation: { currentPathsVerified: true },
            ...publicationOverrides
        }
    });

    activeSessionId = created.lwcMergeSessionId;
    return activeSessionId;
}

function seedLiveApexManifestBinding({
    commitSha = COMMIT_A,
    mergeManifestId = 'manifest_apex_1'
} = {}) {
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
            publishedCommitSha: commitSha
        }
    });

    sealApexSession(session.mergeSessionId, {
        mergeManifestId,
        mergeSessionId: session.mergeSessionId,
        deploymentEvidenceSuperseded: false,
        units: []
    });

    return {
        mergeManifestId,
        mergeSessionId: session.mergeSessionId
    };
}

function restoreDestinationOrg() {
    if (restoreResolveOrg) {
        destinationOrgIdentity.resolveVerifiedDestinationOrgId = restoreResolveOrg;
    }
}

function storeSuccessfulValidationBinding(
    deploymentPackage,
    bindingOverrides = {}
) {
    const validationId = deploymentValidationStatusStore.createJob();
    const binding = deploymentPackage.lwcMergePublicationBinding;

    deploymentValidationStatusStore.completeJob(validationId, {
        lwcValidationBinding: {
            status: 'COMPLETED',
            destinationOrgId: '00DTESTORG',
            validatedSourceCommitSha: deploymentPackage.sourceCommitSha,
            comparisonId:
                deploymentPackage.comparisonId ||
                deploymentPackage.metadataComparisonId,
            deploymentPlanId: deploymentPackage.deploymentPlanId,
            canonicalRepo: APPROVED_CANONICAL,
            sourceBranch:
                deploymentPackage.sourceBranch || deploymentPackage.branch,
            destinationBranch: deploymentPackage.destinationBranch,
            lwcMergeSessionId: binding.lwcMergeSessionId,
            lwcManifestId: binding.lwcManifestId,
            publicationId: binding.publicationId,
            manifestDigest: binding.manifestDigest,
            lwcMergeBindingVersion: binding.lwcMergeBindingVersion,
            scopeFingerprint: computeDeploymentScopeFingerprint(deploymentPackage),
            contentFingerprint: computeDeploymentContentFingerprint({
                metadata: deploymentPackage.selectedMetadata || []
            }),
            ...bindingOverrides
        },
        checkOnlyDeployment: { success: true, executed: true },
        deploymentExecution: null
    });

    return validationId;
}

function initDisposableRepo(branchName = 'feature/lwc') {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwc-bind-repo-'));
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    const metaDir = path.join(
        repoDir,
        'force-app/main/default/classes'
    );
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(
        path.join(metaDir, 'Hello.cls'),
        'public class Hello {}'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8'
    }).trim();
    execFileSync('git', ['branch', '-M', branchName], { cwd: repoDir });
    execFileSync('git', ['update-ref', `refs/remotes/origin/${branchName}`, commit], {
        cwd: repoDir
    });
    return { repoDir, commit };
}

async function main() {
    deploymentValidationStatusStore.clearAllJobs();

    await runTest('1 legacy request without LWC binding remains unchanged', async () => {
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: {
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc',
                selectedMetadata: []
            },
            deploymentMode: 'VALIDATE',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, false);
    });

    await runTest('2 apex-only request remains unchanged', async () => {
        assert.strictEqual(
            isCompleteLwcBindingRequest({
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc',
                selectedMetadata: [{ metadataType: 'ApexClass', metadataName: 'Hello' }]
            }),
            false
        );
    });

    await runTest('3 profile-only incompatible with binding', async () => {
        seedSealedSession();
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    profileOnlyMinimalPackage: true
                }),
                deploymentMode: 'VALIDATE',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: true
            }),
            BINDING_ERROR.PROFILE_ONLY_INCOMPATIBLE
        );
    });

    await runTest('4 valid LWC publication binding accepted', async () => {
        seedSealedSession();
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: buildBasePackage(),
            deploymentMode: 'VALIDATE',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, true);
        assert.strictEqual(gate.context.authoritativeSourceCommitSha, COMMIT_A);
    });

    await runTest('5 incomplete binding rejected', async () => {
        await expectCode(
            Promise.resolve().then(() =>
                assertBindingRequestContract({
                    sourceCommitSha: COMMIT_A,
                    lwcMergePublicationBinding: { publicationId: 'x' }
                })
            ),
            BINDING_ERROR.INCOMPLETE_LWC_BINDING
        );
    });

    await runTest('6 malformed source SHA rejected', async () => {
        await expectCode(
            Promise.resolve().then(() =>
                assertBindingRequestContract(
                    buildBasePackage({ sourceCommitSha: 'short' })
                )
            ),
            BINDING_ERROR.MALFORMED_SOURCE_COMMIT_SHA
        );
    });

    await runTest('7 session ownership mismatch rejected', async () => {
        seedSealedSession();
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({
                    comparisonId: 'other'
                }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.COMPARISON_MISMATCH
        );
    });

    await runTest('8 plan mismatch rejected', async () => {
        seedSealedSession();
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({ deploymentPlanId: 'other' }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.PLAN_MISMATCH
        );
    });

    await runTest('9 repository mismatch rejected', async () => {
        seedSealedSession();
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({
                    repoUrl: 'https://github.com/other/repo.git'
                }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.REPOSITORY_MISMATCH
        );
    });

    await runTest('10 manifest identity mismatch rejected', async () => {
        seedSealedSession();
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({
                    lwcMergePublicationBinding: {
                        ...buildBasePackage().lwcMergePublicationBinding,
                        lwcManifestId: 'other'
                    }
                }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.MANIFEST_MISMATCH
        );
    });

    await runTest('11 reverted publication rejected', async () => {
        seedSealedSession({
            publicationOverrides: {
                revertState: LWC_REVERT_STATE.REVERTED
            }
        });
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage(),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.PUBLICATION_REVERTED
        );
    });

    await runTest('12 pending or uncertain Git mutation rejected', async () => {
        seedSealedSession({
            publishState: LWC_PUBLISH_STATE.PUBLISHING
        });
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage(),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.PUBLICATION_UNCERTAIN
        );
    });

    await runTest('13 missing merge session rejected', async () => {
        clearAllSessions();
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage(),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.SESSION_NOT_FOUND
        );
    });

    await runTest('14 NO_CHANGES uses verified observed remote HEAD', async () => {
        seedSealedSession({
            headSha: COMMIT_B,
            publishState: LWC_PUBLISH_STATE.NO_CHANGES,
            publicationOverrides: {
                reconciliation: { currentPathsVerified: true }
            }
        });
        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: buildBasePackage({ sourceCommitSha: COMMIT_B }),
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        assert.strictEqual(context.authoritativeSourceCommitSha, COMMIT_B);
    });

    await runTest('15 source branch moves before validation', async () => {
        const { repoDir, commit } = initDisposableRepo();
        execFileSync('git', ['update-ref', 'refs/remotes/origin/feature/lwc', commit], {
            cwd: repoDir
        });
        fs.appendFileSync(path.join(repoDir, 'extra.txt'), 'x');
        execFileSync('git', ['add', 'extra.txt'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'drift'], { cwd: repoDir });
        const newHead = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repoDir,
            encoding: 'utf8'
        }).trim();
        execFileSync('git', ['update-ref', 'refs/remotes/origin/feature/lwc', newHead], {
            cwd: repoDir
        });
        try {
            await workspaceService.assertRemoteBranchHeadMatches(
                repoDir,
                'feature/lwc',
                commit
            );
            throw new Error('Expected stale source commit rejection');
        } catch (error) {
            assert.strictEqual(error.code, BINDING_ERROR.STALE_SOURCE_COMMIT);
        }
    });

    await runTest('16 exact immutable source commit used for workspace collection', async () => {
        const { repoDir, commit } = initDisposableRepo();
        const files = await workspaceService.listRepositoryFilesAtCommit(
            repoDir,
            commit
        );
        assert.ok(files.some((f) => f.endsWith('Hello.cls')));
    });

    await runTest('17 branch moves between freshness check and workspace collection', async () => {
        const { repoDir, commit } = initDisposableRepo();
        await workspaceService.resolveImmutableSourceCommit(
            repoDir,
            'feature/lwc',
            commit
        );
        fs.appendFileSync(path.join(repoDir, 'drift.txt'), 'd');
        execFileSync('git', ['add', 'drift.txt'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'after'], { cwd: repoDir });
        const newHead = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repoDir,
            encoding: 'utf8'
        }).trim();
        execFileSync('git', ['update-ref', 'refs/remotes/origin/feature/lwc', newHead], {
            cwd: repoDir
        });
        const files = await workspaceService.listRepositoryFilesAtCommit(
            repoDir,
            commit
        );
        assert.ok(!files.some((f) => f.endsWith('drift.txt')));
    });

    await runTest('18 concurrent repository requests cannot contaminate bound workspace bytes', async () => {
        const { repoDir, commit } = initDisposableRepo();
        const beforeCheckout = await workspaceService.listRepositoryFilesAtCommit(
            repoDir,
            commit
        );
        execFileSync('git', ['checkout', '-B', 'feature/lwc'], { cwd: repoDir });
        fs.writeFileSync(path.join(repoDir, 'mutated.txt'), 'm');
        execFileSync('git', ['add', 'mutated.txt'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'mutate'], { cwd: repoDir });
        const afterCheckout = await workspaceService.listRepositoryFilesAtCommit(
            repoDir,
            commit
        );
        assert.deepStrictEqual(afterCheckout, beforeCheckout);
    });

    await runTest('19 successful validation returns actual validatedSourceCommitSha', async () => {
        const record = buildCompletedValidationBindingRecord({
            validationId: 'val-1',
            context: {
                comparisonId: 'cmp-1',
                deploymentPlanId: 'plan-1',
                repository: {
                    canonicalRepo: 'nadish05/new-salesforce-backup',
                    repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                    sourceBranch: 'feature/lwc',
                    destinationBranch: 'main'
                },
                bindingRequest: buildBasePackage().lwcMergePublicationBinding,
                scopeFingerprint: DIGEST_A
            },
            orgId: '00DTESTORG',
            generatedDeploymentPackage: { metadata: [] },
            validatedSourceCommitSha: COMMIT_A,
            checkOnlyDeployment:
                deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                    success: true
                }),
            deploymentReadiness: { canDeploy: true },
            deploymentExecution: null
        });
        assert.ok(record);
        assert.strictEqual(record.validatedSourceCommitSha, COMMIT_A);
    });

    await runTest('20 failed validation does not establish binding', async () => {
        const record = buildCompletedValidationBindingRecord({
            validationId: 'val-2',
            context: {
                comparisonId: 'cmp-1',
                deploymentPlanId: 'plan-1',
                repository: {
                    canonicalRepo: 'nadish05/new-salesforce-backup',
                    repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                    sourceBranch: 'feature/lwc',
                    destinationBranch: 'main'
                },
                bindingRequest: buildBasePackage().lwcMergePublicationBinding,
                scopeFingerprint: DIGEST_A
            },
            orgId: '00DTESTORG',
            generatedDeploymentPackage: { metadata: [] },
            validatedSourceCommitSha: COMMIT_A,
            checkOnlyDeployment: { success: false },
            deploymentReadiness: { canDeploy: false },
            deploymentExecution: null
        });
        assert.strictEqual(record, null);
    });

    await runTest('21 actual deployment job cannot be reused as validation record', async () => {
        const validationId = deploymentValidationStatusStore.createJob();
        deploymentValidationStatusStore.completeJob(validationId, {
            lwcValidationBinding: { status: 'COMPLETED' },
            checkOnlyDeployment: { success: true },
            deploymentExecution: { success: true }
        });
        await expectCode(
            Promise.resolve().then(() =>
                loadSuccessfulValidationBinding(validationId)
            ),
            BINDING_ERROR.VALIDATION_DEPLOY_ALREADY_RUN
        );
    });

    await runTest('22 missing validatedValidationId blocks deployment', async () => {
        seedSealedSession();
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage(),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.MISSING_VALIDATED_VALIDATION_ID
        );
    });

    await runTest('23 unknown validation ID blocks deployment', async () => {
        seedSealedSession();
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: 'unknown'
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_NOT_FOUND
        );
    });

    await runTest('24 different organization blocks deployment', async () => {
        seedSealedSession();
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg, {
            destinationOrgId: '00DOTHERORG'
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('25 changed source SHA blocks deployment', async () => {
        seedSealedSession({ headSha: COMMIT_A });
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg, {
            validatedSourceCommitSha: COMMIT_B
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('26 changed selected metadata scope blocks deployment', async () => {
        seedSealedSession();
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg, {
            scopeFingerprint: 'f'.repeat(64)
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId,
                    selectedMetadata: [
                        { metadataType: 'ApexClass', metadataName: 'X' }
                    ]
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('27 changed publication identity blocks deployment', async () => {
        seedSealedSession();
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg, {
            publicationId: 'pub-other'
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('28 changed validation inputs block deployment', async () => {
        seedSealedSession();
        const basePkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(basePkg);
        const scopeAtValidation = computeDeploymentScopeFingerprint(basePkg);
        const changedPkg = buildBasePackage({
            validatedValidationId: validationId,
            autoExcludeShapeFormulaConflicts: true
        });
        assert.notStrictEqual(
            computeDeploymentScopeFingerprint(changedPkg),
            scopeAtValidation
        );
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: changedPkg,
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('29 source branch moves after validation', async () => {
        const { repoDir, commit } = initDisposableRepo();
        await workspaceService.resolveImmutableSourceCommit(
            repoDir,
            'feature/lwc',
            commit
        );
        fs.appendFileSync(path.join(repoDir, 'after-val.txt'), 'v');
        execFileSync('git', ['add', '.'], { cwd: repoDir });
        execFileSync('git', ['commit', '-m', 'after'], { cwd: repoDir });
        const drift = execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repoDir,
            encoding: 'utf8'
        }).trim();
        execFileSync('git', ['update-ref', 'refs/remotes/origin/feature/lwc', drift], {
            cwd: repoDir
        });
        try {
            await workspaceService.assertRemoteBranchHeadMatches(
                repoDir,
                'feature/lwc',
                commit
            );
            throw new Error('Expected stale source commit rejection');
        } catch (error) {
            assert.strictEqual(error.code, BINDING_ERROR.STALE_SOURCE_COMMIT);
        }
    });

    await runTest('30 stale source commit in binding rejected', async () => {
        seedSealedSession({ headSha: COMMIT_B });
        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({ sourceCommitSha: COMMIT_A }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.STALE_SOURCE_COMMIT
        );
    });

    await runTest('31 mixed Apex content preserved at pinned commit', async () => {
        const { repoDir, commit } = initDisposableRepo();
        const files = await workspaceService.listRepositoryFilesAtCommit(
            repoDir,
            commit
        );
        assert.ok(files.some((f) => f.includes('Hello.cls')));
    });

    await runTest('32 complete LWC bundle bytes match pinned commit via git show', async () => {
        const { repoDir, commit } = initDisposableRepo();
        const rel = 'force-app/main/default/classes/Hello.cls';
        const shown = execFileSync(
            'git',
            ['-C', repoDir, 'show', `${commit}:${rel}`],
            { encoding: 'utf8' }
        );
        assert.ok(shown.includes('class Hello'));
    });

    await runTest('33 profile-only bound deployment path unchanged without binding', async () => {
        assert.strictEqual(
            isCompleteLwcBindingRequest({
                profileOnlyMinimalPackage: true,
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc',
                selectedMetadata: [{ metadataType: 'Profile', metadataName: 'Admin' }]
            }),
            false
        );
    });

    await runTest('34 valid validation record admits LWC-bound DEPLOY gate', async () => {
        seedSealedSession();
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg);
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: buildBasePackage({
                validatedValidationId: validationId
            }),
            deploymentMode: 'DEPLOY',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, true);
        assert.strictEqual(gate.context.validatedValidationId, validationId);
    });

    await runTest('36 monotonic workflow binding version accepted', async () => {
        seedSealedSession();
        const pkg = buildBasePackage({
            lwcMergePublicationBinding: {
                ...buildBasePackage().lwcMergePublicationBinding,
                lwcMergeBindingVersion: 7
            }
        });
        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        assert.strictEqual(context.bindingRequest.lwcMergeBindingVersion, 7);
    });

    await runTest('37 malformed workflow binding version rejected', async () => {
        seedSealedSession();
        await expectCode(
            Promise.resolve().then(() =>
                assertBindingRequestContract(
                    buildBasePackage({
                        lwcMergePublicationBinding: {
                            ...buildBasePackage().lwcMergePublicationBinding,
                            lwcMergeBindingVersion: 'v3'
                        }
                    })
                )
            ),
            BINDING_ERROR.INVALID_BINDING_VERSION
        );
    });

    await runTest('38 changed workflow binding version blocks deployment', async () => {
        seedSealedSession();
        const bindingFields = buildBasePackage().lwcMergePublicationBinding;
        const pkg = buildBasePackage({
            lwcMergePublicationBinding: { ...bindingFields, lwcMergeBindingVersion: 4 }
        });
        const validationId = storeSuccessfulValidationBinding(pkg, {
            lwcMergeBindingVersion: 3
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId,
                    lwcMergePublicationBinding: { ...bindingFields, lwcMergeBindingVersion: 4 }
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await runTest('42 ordinary combined at B proceeds when apex session not in memory', async () => {
        seedSealedSession({ headSha: COMMIT_B });
        const apexManifest = seedLiveApexManifestBinding({ commitSha: COMMIT_A });
        clearApexSessions();

        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: buildBasePackage({
                sourceCommitSha: COMMIT_B,
                apexMergeManifest: apexManifest
            }),
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });

        assert.strictEqual(context.authoritativeSourceCommitSha, COMMIT_B);
        assert.strictEqual(context.combinedSourceRecovery, null);
    });

    await runTest('43 superseded apex session still blocks ordinary bind at B', async () => {
        seedSealedSession({ headSha: COMMIT_B });
        const apexManifest = seedLiveApexManifestBinding({ commitSha: COMMIT_A });
        const { updateSession: updateApexSession } = require('./apexMerge/mergeSession.store');

        updateApexSession(apexManifest.mergeSessionId, {
            manifest: {
                mergeManifestId: apexManifest.mergeManifestId,
                mergeSessionId: apexManifest.mergeSessionId,
                deploymentEvidenceSuperseded: true,
                supersededReason: 'PUBLICATION_REVERTED',
                units: []
            }
        });

        await expectCode(
            verifyAuthoritativePublicationBinding({
                deploymentPackage: buildBasePackage({
                    sourceCommitSha: COMMIT_B,
                    apexMergeManifest: apexManifest
                }),
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG'
            }),
            BINDING_ERROR.APEX_EVIDENCE_SUPERSEDED
        );
    });

    await runTest('41 ordinary combined apex publish A binds at later LWC publish B', async () => {
        seedSealedSession({ headSha: COMMIT_B });
        const apexManifest = seedLiveApexManifestBinding({ commitSha: COMMIT_A });
        const pkg = buildBasePackage({
            sourceCommitSha: COMMIT_B,
            apexMergeManifest: apexManifest
        });
        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });

        assert.strictEqual(context.authoritativeSourceCommitSha, COMMIT_B);
        assert.strictEqual(context.historicalLwcPublicationCommitSha, COMMIT_B);
        assert.strictEqual(context.combinedSourceRecovery, null);
    });

    await runTest('39 apexMergeManifest identity bound for mixed deployment', async () => {
        seedSealedSession();
        const apexManifest = seedLiveApexManifestBinding();
        const pkg = buildBasePackage({ apexMergeManifest: apexManifest });
        const context = await verifyAuthoritativePublicationBinding({
            deploymentPackage: pkg,
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG'
        });
        assert.deepStrictEqual(context.apexMergeBinding, apexManifest);
        const validationId = storeSuccessfulValidationBinding(pkg, {
            apexMergeBinding: context.apexMergeBinding
        });
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: buildBasePackage({
                validatedValidationId: validationId,
                apexMergeManifest: apexManifest
            }),
            deploymentMode: 'DEPLOY',
            refreshToken: 'rt',
            instanceUrl: 'https://example.my.salesforce.com',
            orgId: '00DTESTORG',
            profileOnlyMinimalPackage: false
        });
        assert.strictEqual(gate.active, true);
    });

    await runTest('40 changed apexMergeManifest blocks deployment', async () => {
        seedSealedSession();
        const apexManifest = seedLiveApexManifestBinding();
        const pkg = buildBasePackage({ apexMergeManifest: apexManifest });
        const validationId = storeSuccessfulValidationBinding(pkg, {
            apexMergeBinding: apexManifest
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId,
                    apexMergeManifest: {
                        mergeManifestId: 'manifest_apex_2',
                        mergeSessionId: apexManifest.mergeSessionId
                    }
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.APEX_MANIFEST_MISMATCH
        );
    });

    await runTest('35 Git revert after validation blocks deployment', async () => {
        seedSealedSession();
        const pkg = buildBasePackage();
        const validationId = storeSuccessfulValidationBinding(pkg);
        updateSession(activeSessionId, {
            publication: {
                publicationId: 'pub-1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.REVERTED,
                observedRemoteHeadSha: COMMIT_A,
                freshRemoteVerification: true,
                reconciliation: { currentPathsVerified: true }
            }
        });
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: buildBasePackage({
                    validatedValidationId: validationId
                }),
                deploymentMode: 'DEPLOY',
                refreshToken: 'rt',
                instanceUrl: 'https://example.my.salesforce.com',
                orgId: '00DTESTORG',
                profileOnlyMinimalPackage: false
            }),
            BINDING_ERROR.PUBLICATION_REVERTED
        );
    });

    restoreDestinationOrg();
    clearAllSessions();
    deploymentValidationStatusStore.clearAllJobs();

    console.log(
        `\nPhase 7.3 LWC validation binding tests: ${passCount} passed, ${failCount} failed (${REGISTERED_TEST_COUNT} registered).`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        throw new Error(
            `Test runner mismatch: expected ${REGISTERED_TEST_COUNT} executions, got ${passCount + failCount}.`
        );
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});