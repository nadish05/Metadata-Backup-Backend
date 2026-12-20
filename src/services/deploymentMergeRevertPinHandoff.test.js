'use strict';

const assert = require('assert');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const os = require('os');

const destinationOrgIdentity = require('./deploymentOrgLock/destinationOrgIdentity.service');

destinationOrgIdentity.resolveVerifiedDestinationOrgId = async ({
    requestedOrgId
} = {}) => requestedOrgId || '00DTESTORG';

const validationService = require('./deploymentValidation.service');
const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    prepareLwcValidationBindingGate,
    verifyAuthoritativePublicationBinding,
    assertBindingRequestContract
} = require('./deploymentLwcValidationBinding.service');
const {
    RESTORED_SOURCE_ERROR,
    PUBLICATION_ROLE,
    verifyRestoredSourceAdmission,
    buildRestoredSourceValidationBindingRecord,
    setRestoredSourceGitVerificationForTests,
    resetRestoredSourceGitVerificationForTests
} = require('./deploymentRestoredSourceAdmission.service');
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
const metadataValidationService = require('./metadataValidation.service');
const relationshipDiscoveryService = require('./dependencyResolution/relationshipDiscovery.service');
const referenceDiscoveryService = require('./dependencyResolution/referenceDiscovery.service');
const graphExpansionService = require('./dependencyResolution/graphExpansion/graphExpansion.service');
const dependencyResolutionService = require('./dependencyResolution/dependencyResolution.service');
const dependencyValidationService = require('./dependencyValidation.service');
const artifactResolutionService = require('./repositoryArtifacts/artifactResolution.service');
const repositorySnapshotMetadataService = require('./repositorySnapshotMetadata.service');
const metadataCompatibilityService = require('./metadataCompatibility/metadataCompatibility.service');
const checkOnlyDeploymentService = require('./checkOnlyDeployment.service');
const deploymentHistoryService = require('./deploymentHistory.service');
const deploymentValidationAsyncService = require('./deploymentValidationAsync.service');
const deploymentExecutionService = require('./deploymentExecution.service');
const destinationSnapshotCaptureService = require('./deploymentSnapshot/destinationSnapshotCapture.service');

const ISOLATED_FIXTURE_REPO =
    'https://github.com/example/isolated-pin-admission-fixture.git';
const ISOLATED_FIXTURE_BRANCH = 'isolated-pin-branch';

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
            assert.ok(error instanceof DeploymentLwcBindingError);
            assert.strictEqual(error.code, code);
        }
    );
}

function auth() {
    return {
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DTESTORG'
    };
}

function patchConnectivity() {
    const originalPost = axios.post;
    const originalGet = axios.get;

    axios.post = async () => ({
        data: {
            access_token: 'test-token',
            instance_url: 'https://example.my.salesforce.com'
        }
    });
    axios.get = async (url) => {
        const target = String(url);

        if (target.includes('/services/data/')) {
            return { status: 200, data: [{ version: '67.0' }] };
        }

        return { status: 200 };
    };

    return () => {
        axios.post = originalPost;
        axios.get = originalGet;
    };
}

function normalizeRef(ref) {
    return String(ref || '').trim().toLowerCase();
}

function mockReadTree(_repoPath, ref, relativePath) {
    const key = `${normalizeRef(ref)}:${relativePath}`;
    const entry = treeMap[key];

    if (!entry) {
        return { exists: false, sha256: null, gitBlobId: null };
    }

    return {
        exists: true,
        sha256: entry.sha256,
        gitBlobId: entry.sha256.slice(0, 40)
    };
}

function installGitMocks() {
    treeMap = {};
    remoteHead = COMMIT_C;
    setRestoredSourceGitVerificationForTests({
        prepareRepository: async () => '/tmp/revert-pin-repo',
        readTreeEntryAtRef: mockReadTree,
        remoteHeadVerifier: async (_repo, _branch, candidateSha) => {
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
    workspaceService.assertRemoteBranchHeadMatches = async () => undefined;
    workspaceService.assertCommitExists = async () => undefined;
    workspaceService.resolveImmutableSourceCommit = async (
        _repoPath,
        _branch,
        sourceCommitSha
    ) => normalizeRef(sourceCommitSha);
}

function teardownGitMocks() {
    resetRestoredSourceGitVerificationForTests();
    delete workspaceService.assertRemoteBranchHeadMatches;
    delete workspaceService.assertCommitExists;
    delete workspaceService.resolveImmutableSourceCommit;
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

function loadValidationServiceFresh() {
    const modulePath = require.resolve('./deploymentValidation.service');
    delete require.cache[modulePath];
    return require('./deploymentValidation.service');
}

function installValidateDeploymentPipelineMocks() {
    const calls = {
        validateMetadataPackage: 0,
        discoverRelationships: 0,
        resolveRepositoryArtifacts: 0,
        createRepositoryFileReader: 0,
        runCheckOnlyDeployment: 0
    };
    let workspaceBuildArgs = null;
    const workspaceRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'pin-admission-val-')
    );
    const originals = {
        validateMetadataPackage: metadataValidationService.validateMetadataPackage,
        discoverRelationships: relationshipDiscoveryService.discoverRelationships,
        discoverReferences: referenceDiscoveryService.discoverReferences,
        expandMetadataGraph: graphExpansionService.expandMetadataGraph,
        resolveDependencies: dependencyResolutionService.resolveDependencies,
        validateDependencies: dependencyValidationService.validateDependencies,
        buildDeploymentWorkspace: workspaceService.buildDeploymentWorkspace,
        createRepositoryFileReader: workspaceService.createRepositoryFileReader,
        listDeploymentRepositoryRelativeFiles:
            workspaceService.listDeploymentRepositoryRelativeFiles,
        prepareRepository: workspaceService.prepareRepository,
        resolveRepositoryArtifacts: artifactResolutionService.resolveRepositoryArtifacts,
        readRepositorySnapshotMetadata:
            repositorySnapshotMetadataService.readRepositorySnapshotMetadata,
        processWorkspace: metadataCompatibilityService.processWorkspace,
        runCheckOnlyDeployment: checkOnlyDeploymentService.runCheckOnlyDeployment,
        createHistory: deploymentHistoryService.createHistory,
        updateHistory: deploymentHistoryService.updateHistory,
        completeHistory: deploymentHistoryService.completeHistory
    };

    metadataValidationService.validateMetadataPackage = async () => {
        calls.validateMetadataPackage += 1;
        return {
            overallStatus: 'PASS',
            results: [],
            findings: [],
            warnings: []
        };
    };

    relationshipDiscoveryService.discoverRelationships = async () => {
        calls.discoverRelationships += 1;
        return {
            enrichedDependencies: [],
            summary: {
                metadataScanned: 0,
                filesScanned: 0,
                relationshipsDiscovered: 0,
                lookupRelationships: 0,
                masterDetailRelationships: 0,
                warnings: []
            },
            discoveredRelationships: []
        };
    };

    referenceDiscoveryService.discoverReferences = async () => ({
        enrichedDependencies: [],
        summary: {
            referencesDiscovered: 0,
            byType: {},
            blockingReferences: 0,
            deployableReferences: 0,
            warnings: []
        },
        discoveredReferences: []
    });

    graphExpansionService.expandMetadataGraph = async () => ({
        enrichedDependencies: [],
        summary: {
            iterations: 0,
            graphDepth: 0,
            metadataNodes: 0,
            relationships: 0,
            newDependencies: 0,
            warnings: []
        },
        discoveredEdges: []
    });

    dependencyResolutionService.resolveDependencies = async () => ({
        resolvedDependencies: [],
        summary: {
            analyzed: 0,
            deploy: 0,
            reference: 0,
            skip: 0,
            block: 0,
            warnings: []
        }
    });

    dependencyValidationService.validateDependencies = async () => ({
        overallStatus: 'PASS',
        results: []
    });

    artifactResolutionService.resolveRepositoryArtifacts = async ({
        selectedMetadata = [],
        discoveredRelationships = [],
        discoveredReferences = [],
        enrichedDependencies = []
    } = {}) => {
        calls.resolveRepositoryArtifacts += 1;
        return {
            selectedMetadata,
            discoveredRelationships,
            discoveredReferences,
            enrichedDependencies,
            resolvedNodes: [],
            summary: {
                nodesResolved: selectedMetadata.length,
                artifactsFound: selectedMetadata.length,
                artifactsMissing: 0,
                warnings: []
            }
        };
    };

    workspaceService.createRepositoryFileReader = async () => {
        calls.createRepositoryFileReader += 1;
        return async () => '';
    };

    workspaceService.listDeploymentRepositoryRelativeFiles = async () => [];

    workspaceService.prepareRepository = async () => workspaceRoot;

    repositorySnapshotMetadataService.readRepositorySnapshotMetadata = async () => ({
        sourceMetadataApiVersion: '59.0',
        sourceOrgId: 'isolated-fixture-org'
    });

    metadataCompatibilityService.processWorkspace = async () => ({
        status: 'PASS',
        rulesExecuted: [],
        filesModified: [],
        warnings: []
    });

    workspaceService.buildDeploymentWorkspace = async (args) => {
        workspaceBuildArgs = args;
        return {
            status: 'READY',
            workspacePath: workspaceRoot,
            workspaceCreated: true,
            packageXmlWritten: true,
            validatedSourceCommitSha: args?.sourceCommitSha || COMMIT_C,
            metadataCopied: 1,
            dependenciesCopied: 0,
            copiedFiles: 1,
            missingFiles: []
        };
    };

    checkOnlyDeploymentService.runCheckOnlyDeployment = async () => {
        calls.runCheckOnlyDeployment += 1;
        return {
            success: true,
            status: 'SUCCESS',
            deploymentId: 'isolated-check-only-0',
            message: 'Isolated check-only stub succeeded.'
        };
    };

    deploymentHistoryService.createHistory = () => 'isolated-history-id';
    deploymentHistoryService.updateHistory = () => undefined;
    deploymentHistoryService.completeHistory = () => ({
        id: 'isolated-history-id',
        stage: deploymentHistoryService.STAGES.CHECK_ONLY_COMPLETED
    });

    return {
        calls,
        workspaceRoot,
        getWorkspaceBuildArgs: () => workspaceBuildArgs,
        restore() {
            metadataValidationService.validateMetadataPackage =
                originals.validateMetadataPackage;
            relationshipDiscoveryService.discoverRelationships =
                originals.discoverRelationships;
            referenceDiscoveryService.discoverReferences =
                originals.discoverReferences;
            graphExpansionService.expandMetadataGraph =
                originals.expandMetadataGraph;
            dependencyResolutionService.resolveDependencies =
                originals.resolveDependencies;
            dependencyValidationService.validateDependencies =
                originals.validateDependencies;
            workspaceService.buildDeploymentWorkspace =
                originals.buildDeploymentWorkspace;
            workspaceService.createRepositoryFileReader =
                originals.createRepositoryFileReader;
            workspaceService.listDeploymentRepositoryRelativeFiles =
                originals.listDeploymentRepositoryRelativeFiles;
            workspaceService.prepareRepository = originals.prepareRepository;
            artifactResolutionService.resolveRepositoryArtifacts =
                originals.resolveRepositoryArtifacts;
            repositorySnapshotMetadataService.readRepositorySnapshotMetadata =
                originals.readRepositorySnapshotMetadata;
            metadataCompatibilityService.processWorkspace =
                originals.processWorkspace;
            checkOnlyDeploymentService.runCheckOnlyDeployment =
                originals.runCheckOnlyDeployment;
            deploymentHistoryService.createHistory = originals.createHistory;
            deploymentHistoryService.updateHistory = originals.updateHistory;
            deploymentHistoryService.completeHistory = originals.completeHistory;
            if (workspaceRoot) {
                fs.rmSync(workspaceRoot, { recursive: true, force: true });
            }
        }
    };
}

function staleBindingPackage(lwcSessionId, overrides = {}) {
    return {
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        selectedMetadata: [{ metadataType: 'ApexClass', metadataName: 'Demo' }],
        sourceCommitSha: COMMIT_C,
        lwcMergePublicationBinding: {
            lwcMergeSessionId: lwcSessionId,
            lwcManifestId: 'manifest-1',
            publicationId: 'pub-1',
            manifestDigest: DIGEST_A,
            lwcMergeBindingVersion: 3
        },
        ...overrides
    };
}

function ordinaryPinnedPackage(overrides = {}) {
    return {
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'feature/lwc',
        destinationBranch: 'main',
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        sourceCommitSha: COMMIT_C,
        selectedMetadata: [{ metadataType: 'ApexClass', metadataName: 'Demo' }],
        ...overrides
    };
}

function restoredAdmissionBlock(lwcSessionId) {
    return {
        requested: true,
        apex: { role: PUBLICATION_ROLE.SKIPPED },
        lwc: {
            role: PUBLICATION_ROLE.REVERTED,
            lwcMergeSessionId: lwcSessionId,
            lwcManifestId: 'manifest-1'
        }
    };
}

function mixedRestoredAdmissionBlock(apexSessionId, lwcSessionId) {
    return {
        requested: true,
        apex: {
            role: PUBLICATION_ROLE.REVERTED,
            mergeSessionId: apexSessionId,
            mergeManifestId: 'manifest-apex-1'
        },
        lwc: {
            role: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
            lwcMergeSessionId: lwcSessionId,
            lwcManifestId: 'manifest-lwc-survive'
        }
    };
}

function mixedRevertRestoredPackage(apexSessionId, lwcSessionId, overrides = {}) {
    return {
        ...ordinaryPinnedPackage({
            selectedMetadata: [
                { metadataType: 'ApexClass', metadataName: 'Foo' },
                { metadataType: 'LightningComponentBundle', metadataName: 'demo' }
            ]
        }),
        apexMergeManifest: {
            mergeSessionId: apexSessionId,
            mergeManifestId: 'manifest-apex-1'
        },
        restoredSourceAdmission: mixedRestoredAdmissionBlock(
            apexSessionId,
            lwcSessionId
        ),
        ...overrides
    };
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
                metaXml: { sha256: META_HASH }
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

function stageApexRestoredTree(headSha = COMMIT_C) {
    const clsPath = 'force-app/main/default/classes/Foo.cls';
    const metaPath = 'force-app/main/default/classes/Foo.cls-meta.xml';
    treeMap[`${headSha}:${clsPath}`] = { sha256: PRE_HASH };
    treeMap[`${headSha}:${metaPath}`] = { sha256: META_HASH };
    treeMap[`${COMMIT_A}:${clsPath}`] = { sha256: PRE_HASH };
    treeMap[`${COMMIT_A}:${metaPath}`] = { sha256: META_HASH };
}

function stageMixedRevertHandoffTrees() {
    stageLwcRestoredTree();
    stageApexRestoredTree();
    for (const entry of defaultChangedInventory()) {
        treeMap[`${COMMIT_C}:${entry.relativePath}`] = {
            sha256: entry.postPublishSha256
        };
    }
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

function seedPinnedValidation(sha) {
    const validationId = deploymentValidationStatusStore.createJob();
    deploymentValidationStatusStore.completeJob(validationId, {
        validatedSourceCommitSha: sha,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted({
                success: true
            }),
        deploymentReadiness: { canDeploy: true },
        deploymentExecution: null
    });
    return validationId;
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

    await run('ordinary pin Stage 5 gate does not require merge session', async () => {
        clearAllSessions();
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: ordinaryPinnedPackage(),
            deploymentMode: 'VALIDATE',
            profileOnlyMinimalPackage: false,
            ...auth()
        });
        assert.strictEqual(gate.active, false);
        assert.strictEqual(gate.restoredSourceActive, undefined);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_C);
        assert.strictEqual(assertBindingRequestContract(ordinaryPinnedPackage()), false);
    });

    await run('ordinary pin Stage 6 deploy gate matches validation record', async () => {
        clearAllSessions();
        const validationId = seedPinnedValidation(COMMIT_C);
        const gate = await prepareLwcValidationBindingGate({
            deploymentPackage: ordinaryPinnedPackage({
                validatedValidationId: validationId
            }),
            deploymentMode: 'DEPLOY',
            profileOnlyMinimalPackage: false,
            ...auth()
        });
        assert.strictEqual(gate.active, false);
        assert.strictEqual(gate.workspaceSourceCommitSha, COMMIT_C);
    });

    await run('Stage 6 ordinary pin rejects SHA drift from Stage 5 record', async () => {
        const validationId = seedPinnedValidation(COMMIT_A);
        await expectCode(
            prepareLwcValidationBindingGate({
                deploymentPackage: ordinaryPinnedPackage({
                    sourceCommitSha: COMMIT_B,
                    validatedValidationId: validationId
                }),
                deploymentMode: 'DEPLOY',
                profileOnlyMinimalPackage: false,
                ...auth()
            }),
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH
        );
    });

    await run(
        'stale complete publication binding is rejected after terminal revert',
        async () => {
            const lwcSessionId = seedLwcRevertedSession();
            assert.strictEqual(
                assertBindingRequestContract(staleBindingPackage(lwcSessionId)),
                true
            );
            await expectCode(
                prepareLwcValidationBindingGate({
                    deploymentPackage: staleBindingPackage(lwcSessionId),
                    deploymentMode: 'VALIDATE',
                    profileOnlyMinimalPackage: false,
                    ...auth()
                }),
                BINDING_ERROR.PUBLICATION_REVERTED
            );
        }
    );

    await run(
        'validateDeployment blocks Stage 5 on stale publication binding before check-only',
        async () => {
            const restoreConnectivity = patchConnectivity();
            const lwcSessionId = seedLwcRevertedSession();
            try {
                const result = await validationService.validateDeployment({
                    ...auth(),
                    deploymentPackage: staleBindingPackage(lwcSessionId)
                });
                assert.strictEqual(result.success, false);
                assert.strictEqual(
                    result.lwcValidationBinding?.code,
                    BINDING_ERROR.PUBLICATION_REVERTED
                );
                assert.strictEqual(
                    result.checkOnlyDeployment?.executed,
                    false
                );
            } finally {
                restoreConnectivity();
            }
        }
    );

    await run(
        'validateDeployment passes admission gate for ordinary pin-only package',
        async () => {
            const restoreConnectivity = patchConnectivity();
            const pipelineMocks = installValidateDeploymentPipelineMocks();
            clearAllSessions();
            let isolatedValidationService;
            const validationId = deploymentValidationStatusStore.createJob();
            try {
                isolatedValidationService = loadValidationServiceFresh();
                const result = await isolatedValidationService.validateDeployment({
                    ...auth(),
                    validationId,
                    deploymentPackage: ordinaryPinnedPackage({
                        repoUrl: ISOLATED_FIXTURE_REPO,
                        sourceBranch: ISOLATED_FIXTURE_BRANCH
                    })
                });
                assert.strictEqual(pipelineMocks.calls.validateMetadataPackage, 1);
                assert.strictEqual(pipelineMocks.calls.discoverRelationships, 1);
                assert.strictEqual(pipelineMocks.calls.resolveRepositoryArtifacts, 1);
                assert.strictEqual(pipelineMocks.calls.createRepositoryFileReader, 1);
                assert.strictEqual(pipelineMocks.calls.runCheckOnlyDeployment, 1);
                assert.strictEqual(result.metadataValidation?.overallStatus, 'PASS');
                assert.strictEqual(result.lwcValidationBinding?.status, undefined);
                assert.strictEqual(
                    pipelineMocks.getWorkspaceBuildArgs()?.sourceCommitSha,
                    COMMIT_C
                );
                assert.strictEqual(
                    pipelineMocks.getWorkspaceBuildArgs()?.repoUrl,
                    ISOLATED_FIXTURE_REPO
                );
                assert.strictEqual(
                    result.generatedWorkspace?.status,
                    'READY'
                );
                assert.strictEqual(
                    result.generatedWorkspace?.validatedSourceCommitSha,
                    COMMIT_C
                );
                assert.strictEqual(result.checkOnlyDeployment?.executed, true);
                assert.strictEqual(result.checkOnlyDeployment?.success, true);
                assert.strictEqual(result.deploymentReadiness?.canDeploy, true);
                assert.strictEqual(result.validatedSourceCommitSha, COMMIT_C);

                deploymentValidationStatusStore.completeJob(validationId, result);
                const polled =
                    deploymentValidationAsyncService.getValidationStatus(
                        validationId
                    );
                assert.strictEqual(polled.found, true);
                assert.strictEqual(
                    polled.body.validatedSourceCommitSha,
                    COMMIT_C
                );
                assert.strictEqual(
                    polled.body.result?.validatedSourceCommitSha,
                    COMMIT_C
                );
            } finally {
                pipelineMocks.restore();
                restoreConnectivity();
                const modulePath = require.resolve('./deploymentValidation.service');
                delete require.cache[modulePath];
            }
        }
    );

    await run(
        'restored admission Stage 5 verify survives without publication binding fields',
        async () => {
            installGitMocks();
            stageLwcRestoredTree();
            const lwcSessionId = seedLwcRevertedSession();
            const pkg = {
                ...ordinaryPinnedPackage(),
                restoredSourceAdmission: restoredAdmissionBlock(lwcSessionId)
            };
            const context = await verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                ...auth()
            });
            const gate = await prepareLwcValidationBindingGate({
                deploymentPackage: pkg,
                deploymentMode: 'VALIDATE',
                profileOnlyMinimalPackage: false,
                ...auth()
            });
            assert.strictEqual(gate.restoredSourceActive, true);
            assert.strictEqual(
                gate.workspaceSourceCommitSha,
                context.authoritativeSourceCommitSha
            );
            teardownGitMocks();
        }
    );

    await run(
        'restored admission Stage 6 deploy gate accepts matching validation record',
        async () => {
            installGitMocks();
            stageLwcRestoredTree();
            const lwcSessionId = seedLwcRevertedSession();
            const pkg = {
                ...ordinaryPinnedPackage(),
                restoredSourceAdmission: restoredAdmissionBlock(lwcSessionId)
            };
            const context = await verifyRestoredSourceAdmission({
                deploymentPackage: pkg,
                ...auth()
            });
            const validationId = seedRestoredValidationRecord(context);
            const gate = await prepareLwcValidationBindingGate({
                deploymentPackage: {
                    ...pkg,
                    validatedValidationId: validationId
                },
                deploymentMode: 'DEPLOY',
                profileOnlyMinimalPackage: false,
                ...auth()
            });
            assert.strictEqual(gate.restoredSourceActive, true);
            teardownGitMocks();
        }
    );

    await run(
        'restored admission still conflicts with complete publication binding',
        async () => {
            const lwcSessionId = seedLwcRevertedSession();
            const pkg = {
                ...staleBindingPackage(lwcSessionId),
                restoredSourceAdmission: restoredAdmissionBlock(lwcSessionId)
            };
            await expectCode(
                prepareLwcValidationBindingGate({
                    deploymentPackage: pkg,
                    deploymentMode: 'VALIDATE',
                    profileOnlyMinimalPackage: false,
                    ...auth()
                }),
                RESTORED_SOURCE_ERROR.CONFLICT_WITH_PUBLICATION_BINDING
            );
        }
    );

    await run(
        'direct publication verify still rejects terminal revert on stale binding',
        async () => {
            const lwcSessionId = seedLwcRevertedSession();
            await expectCode(
                verifyAuthoritativePublicationBinding({
                    deploymentPackage: staleBindingPackage(lwcSessionId),
                    ...auth()
                }),
                BINDING_ERROR.PUBLICATION_REVERTED
            );
        }
    );

    await run(
        'mixed revert restored admission Stage 5 and 6 validateDeployment handoff',
        async () => {
            const restoreConnectivity = patchConnectivity();
            const pipelineMocks = installValidateDeploymentPipelineMocks();
            const originalRunDeploy =
                destinationSnapshotCaptureService.runDeployAfterOptionalSnapshot;
            const originalRunDeploymentExecution =
                deploymentExecutionService.runDeploymentExecution;
            let deploymentExecutionCalls = 0;

            destinationSnapshotCaptureService.runDeployAfterOptionalSnapshot =
                async ({ runDeploymentExecution: runDeploy }) => ({
                    deploymentExecution: await runDeploy(),
                    snapshot: null
                });
            deploymentExecutionService.runDeploymentExecution = async () => {
                deploymentExecutionCalls += 1;
                return {
                    success: true,
                    status: 'SUCCESS',
                    deploymentId: 'mixed-revert-deploy-1'
                };
            };

            installGitMocks();
            stageMixedRevertHandoffTrees();
            const apexSessionId = seedApexRevertedSession();
            const lwcSessionId = seedLwcSurvivingSession();
            let isolatedValidationService;
            const validationId = deploymentValidationStatusStore.createJob();

            try {
                isolatedValidationService = loadValidationServiceFresh();
                const stage5Package = mixedRevertRestoredPackage(
                    apexSessionId,
                    lwcSessionId,
                    {
                        deploymentMode: 'VALIDATE',
                        sourceCommitSha: COMMIT_C
                    }
                );

                assert.strictEqual(
                    stage5Package.repoUrl,
                    APPROVED_LWC_MERGE_REPOSITORY_URL
                );
                assert.strictEqual(stage5Package.sourceBranch, 'feature/lwc');
                assert.strictEqual(stage5Package.destinationBranch, 'main');

                assert.strictEqual(
                    stage5Package.lwcMergePublicationBinding,
                    undefined
                );
                assert.notStrictEqual(
                    stage5Package.sourceCommitSha,
                    COMMIT_PUB
                );

                const stage5 = await isolatedValidationService.validateDeployment(
                    {
                        ...auth(),
                        validationId,
                        deploymentPackage: stage5Package
                    }
                );

                assert.ok(
                    stage5.success === true,
                    `Stage 5 validateDeployment: ${JSON.stringify({
                        success: stage5.success,
                        code: stage5.lwcValidationBinding?.code,
                        message: stage5.lwcValidationBinding?.message,
                        deploymentReadinessReason:
                            stage5.deploymentReadiness?.reason,
                        checkOnlyExecuted: stage5.checkOnlyDeployment?.executed,
                        checkOnlySkipReason:
                            stage5.checkOnlyDeployment?.skipReason,
                        hasRestoredSourceValidationBinding: Boolean(
                            stage5.restoredSourceValidationBinding
                        )
                    })}`
                );

                assert.strictEqual(pipelineMocks.calls.runCheckOnlyDeployment, 1);
                assert.strictEqual(pipelineMocks.calls.validateMetadataPackage, 1);
                assert.strictEqual(
                    pipelineMocks.getWorkspaceBuildArgs()?.sourceCommitSha,
                    COMMIT_C
                );
                assert.notStrictEqual(
                    pipelineMocks.getWorkspaceBuildArgs()?.sourceCommitSha,
                    COMMIT_PUB
                );
                assert.strictEqual(stage5.generatedWorkspace?.status, 'READY');
                assert.strictEqual(stage5.checkOnlyDeployment?.executed, true);
                assert.strictEqual(stage5.checkOnlyDeployment?.success, true);
                assert.strictEqual(stage5.validatedSourceCommitSha, COMMIT_C);
                assert.ok(stage5.restoredSourceValidationBinding);
                assert.strictEqual(
                    stage5.restoredSourceAdmission?.apexRole,
                    PUBLICATION_ROLE.REVERTED
                );
                assert.strictEqual(
                    stage5.restoredSourceAdmission?.lwcRole,
                    PUBLICATION_ROLE.SURVIVING_PUBLICATION
                );
                assert.strictEqual(
                    stage5.restoredSourceValidationBinding.restoredSourceAdmission
                        .apexRole,
                    PUBLICATION_ROLE.REVERTED
                );
                assert.strictEqual(
                    stage5.restoredSourceValidationBinding.restoredSourceAdmission
                        .lwcRole,
                    PUBLICATION_ROLE.SURVIVING_PUBLICATION
                );

                deploymentValidationStatusStore.completeJob(validationId, stage5);

                const stage6 = await isolatedValidationService.validateDeployment(
                    {
                        ...auth(),
                        deploymentPackage: {
                            ...stage5Package,
                            deploymentMode: 'DEPLOY',
                            validatedValidationId: validationId
                        }
                    }
                );

                assert.ok(
                    stage6.success === true,
                    `Stage 6 validateDeployment: ${JSON.stringify({
                        success: stage6.success,
                        code: stage6.lwcValidationBinding?.code,
                        message: stage6.lwcValidationBinding?.message,
                        deploymentReadinessReason:
                            stage6.deploymentReadiness?.reason,
                        checkOnlyExecuted: stage6.checkOnlyDeployment?.executed,
                        checkOnlySkipReason:
                            stage6.checkOnlyDeployment?.skipReason,
                        hasRestoredSourceValidationBinding: Boolean(
                            stage6.restoredSourceValidationBinding
                        )
                    })}`
                );

                assert.strictEqual(deploymentExecutionCalls, 1);
                assert.strictEqual(stage6.deploymentExecution?.success, true);
                assert.strictEqual(
                    pipelineMocks.getWorkspaceBuildArgs()?.sourceCommitSha,
                    COMMIT_C
                );
                assert.strictEqual(
                    stage6.generatedWorkspace?.validatedSourceCommitSha,
                    COMMIT_C
                );
                const storedStage5Binding =
                    deploymentValidationStatusStore.getJob(validationId)?.result;
                assert.strictEqual(
                    storedStage5Binding?.validatedSourceCommitSha,
                    COMMIT_C
                );
                assert.strictEqual(
                    storedStage5Binding?.restoredSourceValidationBinding
                        ?.validatedSourceCommitSha,
                    COMMIT_C
                );
            } finally {
                destinationSnapshotCaptureService.runDeployAfterOptionalSnapshot =
                    originalRunDeploy;
                deploymentExecutionService.runDeploymentExecution =
                    originalRunDeploymentExecution;
                pipelineMocks.restore();
                teardownGitMocks();
                restoreConnectivity();
                const modulePath = require.resolve('./deploymentValidation.service');
                delete require.cache[modulePath];
            }
        }
    );

    console.log(
        `deployment merge revert pin handoff tests: ${pass} passed, ${fail} failed`
    );
}

main();