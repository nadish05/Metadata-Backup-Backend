const axios = require('axios');

const metadataValidationService = require('./metadataValidation.service');
const dependencyValidationService = require('./dependencyValidation.service');
const deploymentReadinessService = require('./deploymentReadiness.service');
const deploymentReadinessAnalysisService = require('./deploymentReadinessAnalysis.service');
const formulaCompatibilityService = require('./formulaCompatibility.service');
const deploymentCompatibilityPlanService = require('./deploymentCompatibility.service');
const deploymentCompatibilityFilterService = require('./deploymentCompatibilityFilter.service');
const {
    parseAutoExcludeShapeFormulaConflictsPolicy,
    applyCompatibilityPackageFilterWithShapePolicy,
    buildDeploymentValidationScope,
    resolveReadinessBlockingComponents
} = require('./deploymentShapeFormulaExclusionPolicy.service');
const deploymentCompatibilityImpactService = require('./deploymentCompatibilityImpact.service');
const deploymentCompatibilityGateService = require('./deploymentCompatibilityGate.service');
const deploymentCompatibilityAdvisorService = require('./deploymentCompatibilityAdvisor.service');
const deploymentPreviewService = require('./deploymentPreview.service');
const deploymentPermissionSetCompatibilityService = require('./deploymentPermissionSetCompatibility.service');
const deploymentApiNegotiationService = require('./deploymentApiNegotiation.service');
const metadataApiAdoptionTrace = require('./metadataApiAdoptionTrace.temp');
const personAccountTrace = require('./personAccountTrace.temp');
const personAccountQueryTrace = require('./personAccountQueryTrace.temp');
const repositorySnapshotMetadataService = require('./repositorySnapshotMetadata.service');
const deploymentPackageService = require('./deploymentPackage.service');
const deploymentPackageProvenanceService = require('./deploymentPackageProvenance.service');
const packageXmlService = require('./packageXml.service');
const deploymentWorkspaceService = require('./deploymentWorkspace.service');
const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    buildBindingBlockedEnvelope,
    prepareLwcValidationBindingGate,
    attachBindingCredentials,
    assertDeployBindingStillValid,
    assertImmutableSourceCommitAtRepo,
    buildCompletedValidationBindingRecord
} = require('./deploymentLwcValidationBinding.service');
const {
    buildRestoredSourceValidationBindingRecord,
    assertRestoredSourceDeployStillValid
} = require('./deploymentRestoredSourceAdmission.service');
const profileWorkspaceCanonicalContentService = require('./profileWorkspaceCanonicalContent.service');
const profileUserPermissionSanitizationService = require('./profileUserPermissionSanitization.service');
const profilePermissionSanitizationDiagnosticLog = require('./profilePermissionSanitizationDiagnosticLog.service');
const fs = require('fs');
const path = require('path');
const util = require('util');
const writeFileAsync = util.promisify(fs.writeFile);
const checkOnlyDeploymentService = require('./checkOnlyDeployment.service');
const deploymentCheckOnlyGateService = require('./deploymentCheckOnlyGate.service');
const deploymentExecutionService = require('./deploymentExecution.service');
const deploymentHistoryService = require('./deploymentHistory.service');
const destinationSnapshotCaptureService = require('./deploymentSnapshot/destinationSnapshotCapture.service');
const {
    maybeAttachSnapshotExport
} = require('./deploymentSnapshot/snapshotExport.service');
const metadataCompatibilityService = require('./metadataCompatibility/metadataCompatibility.service');
const dependencyResolutionService = require('./dependencyResolution/dependencyResolution.service');
const relationshipDiscoveryService = require('./dependencyResolution/relationshipDiscovery.service');
const referenceDiscoveryService = require('./dependencyResolution/referenceDiscovery.service');
const graphExpansionService = require('./dependencyResolution/graphExpansion/graphExpansion.service');
const {
    discoverStructuralFormulaRelatedFieldClosure,
    mergeUniqueDependencies
} = require('./dependencyResolution/graphExpansion/structuralFormulaRelatedField.closure.service');
const {
    discoverStructuralActionOverrideComponentClosure
} = require('./dependencyResolution/graphExpansion/structuralActionOverrideComponent.closure.service');
const {
    discoverStructuralActionOverrideRelatedListClosure
} = require('./dependencyResolution/graphExpansion/structuralActionOverrideRelatedList.closure.service');
const artifactResolutionService = require('./repositoryArtifacts/artifactResolution.service');
const {
    validateFlowDeploymentSelections
} = require('./flowMetadata/deploymentFlowPackage.service');
const dependencyExplorerService = require('./dependencyResolution/dependencyExplorer.service');
const deploymentCompatibilityAnalyzerService = require('./deploymentCompatibility/deploymentCompatibilityAnalyzer.service');
const {
    buildFlexiPageParentObjectRelationshipIndex
} = require('./deploymentCompatibility/flexiPageParentObjectRelationshipIndex.service');
const {
    extractDeploymentSelections
} = require('./deploymentPlanner/deploymentSelections.foundation');
const deploymentPlannerService = require('./deploymentPlanner/deploymentPlanner.service');
const deploymentPlannerCompatibilityAnalyzerService = require('./deploymentPlannerCompatibility/deploymentPlannerCompatibility.analyzer.service');
const {
    attachCustomObjectGraphTrustShadow,
    attachCustomFieldContractTrustShadow
} = require('./deploymentPlanner/plannerAuthorization.service');
const {
    buildDestinationInventory,
    toDestinationStateMap,
    getLatestApiVersion
} = require('./destinationInventory/destinationInventoryBuilder.service');
const {
    collectDestinationInventoryItems
} = require('./destinationInventory/destinationInventoryCandidateCollector.service');
const {
    resolveDeploymentApiVersionPolicyAsync,
    compareApiVersions,
    normalizeApiVersion: normalizeDeploymentApiVersion
} = require('./deploymentApiVersionPolicy.service');
const { DEFAULT_API_VERSION } = require('../config/salesforce');
const {
    buildDestinationShapeIndex,
    serializeDestinationShapeIndex
} = require('./destinationShape/destinationShapeBuilder.service');
const {
    buildSourceCustomFieldShapeIndexFromRepo
} = require('./deploymentPlannerCompatibility/contract/sourceCustomFieldShapeBuilder.service');
const {
    normalizeDeployableMetadata
} = require('./deployableMetadataNormalizer.service');
const {
    classifyDeploymentFailures
} = require('./deploymentFailureClassification/deploymentFailureClassification.service');
const {
    buildResolutionReport
} = require('./deploymentFailureClassification/deploymentResolution.service');
const {
    applyAutoFixes
} = require('./deploymentFailureClassification/deploymentAutoFix.service');
const {
    applySafeSkips
} = require('./deploymentFailureClassification/safeSkip.service');
const {
    completeWithAutoValidationLoop
} = require('./deploymentFailureClassification/deploymentAutoValidation.service');
const {
    buildBoundDeployArtifactRecord
} = require('./deploymentBoundArtifact.service');
const {
    buildOnDemandAiResolutionStub
} = require('./aiDeploymentAdvisor/aiDeploymentAdvisor.service');
const {
    buildAiResolutionFactPack,
    serializeSourceCustomFieldShapeIndex
} = require('./aiDeploymentAdvisor/aiResolutionFactPack.service');
const {
    buildEnterpriseDeploymentReport
} = require('./deploymentReporting/enterpriseDeploymentReport.service');
const {
    buildDeploymentValidationDiagnostic,
    logDeploymentValidationDiagnostic
} = require('./deploymentValidationDiagnostic.service');

function logSection(title) {
    console.log('------------------------------------');
    console.log(title);
    console.log('------------------------------------');
}

function runHistorySafely(operation) {
    try {
        return operation();
    } catch (error) {
        console.error('DEPLOYMENT HISTORY ERROR');
        console.error(error);
        return null;
    }
}

function resolveDeploymentMode(deploymentPackage) {
    const mode = deploymentPackage?.deploymentMode;

    if (mode === 'VALIDATE' || mode === 'DEPLOY') {
        return mode;
    }

    if (deploymentPackage?.executeDeployment === true) {
        return 'DEPLOY';
    }

    return 'VALIDATE';
}

function buildLwcBindingBlockedResponse(connectivityResult, error) {
    return {
        ...connectivityResult,
        ...buildBindingBlockedEnvelope(error),
        success: false,
        deploymentReadiness: {
            canDeploy: false,
            overallStatus: 'BLOCKED',
            reason: error.message,
            summary: {
                destinationConnectivity:
                    connectivityResult?.deploymentValidation?.status ||
                    'BLOCKED',
                metadataValidation: 'SKIPPED',
                dependencyValidation: 'SKIPPED'
            }
        },
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                error.message
            )
    };
}

/**
 * Collapse physical LWC file rows into logical deployable components
 * before any Validation-stage consumer reads selectedMetadata.
 * Does not mutate the callers original package object.
 */
function prepareDeploymentPackageForValidation(deploymentPackage) {
    if (!deploymentPackage || typeof deploymentPackage !== 'object') {
        return deploymentPackage;
    }

    const normalizedSelectedMetadata = normalizeDeployableMetadata(
        deploymentPackage.selectedMetadata
    );

    const explicitPrimarySelectedMetadata =
        deploymentPackageService.resolveExplicitPrimarySelectedMetadata(
            deploymentPackage,
            normalizedSelectedMetadata
        );

    return {
        ...deploymentPackage,
        selectedMetadata: normalizedSelectedMetadata,
        explicitPrimarySelectedMetadata
    };
}

const PROFILE_ONLY_MINIMAL_EXECUTION_PATH = 'PROFILE_ONLY_MINIMAL';
const MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS = 5;

function resolveProfileOnlyIneligibilityMessage(reason) {
    switch (reason) {
        case 'empty_selection':
            return 'Profile-only minimal package requires at least one selected Profile.';
        case 'mixed_or_non_profile_selection':
            return 'Profile-only minimal package accepts Profile metadata only.';
        case 'invalid_selection_item':
            return 'Profile-only minimal selection contains an invalid item.';
        case 'profile_missing_name':
            return 'Each selected Profile must include a name.';
        case 'duplicate_profile_selection':
            return 'Duplicate Profile selections are not allowed for Profile-only minimal package.';
        default:
            return 'Profile-only minimal package selection is not eligible.';
    }
}

function buildSkippedValidationSection(message) {
    return {
        overallStatus: 'SKIPPED',
        message:
            message ||
            'Skipped for Profile-only minimal validation path.'
    };
}

function resolveProfileOnlyCheckOnlySuccess(checkOnlyDeployment) {
    if (!checkOnlyDeployment || typeof checkOnlyDeployment !== 'object') {
        return false;
    }

    if (checkOnlyDeployment.success === true) {
        return true;
    }

    const status = String(checkOnlyDeployment.status || '')
        .trim()
        .toUpperCase();

    return status === 'SUCCESS' || status === 'SUCCEEDED';
}

function buildSanitizationFailureClassificationEntries(
    checkOnlyDeployment,
    selectedProfileNames
) {
    const componentFailures =
        profileUserPermissionSanitizationService.extractComponentFailures(
            checkOnlyDeployment
        ) || [];

    return componentFailures.map((failure) => ({
        metadataType: failure?.metadataType || null,
        metadataName: failure?.metadataName || failure?.fullName || null,
        problem: failure?.problem || null,
        classification:
            profileUserPermissionSanitizationService.classifyComponentFailureForDiagnosticLog(
                failure,
                selectedProfileNames
            )
    }));
}

function buildProfileOnlyMinimalReadiness({
    connectivityResult,
    generatedWorkspace,
    checkOnlyDeployment,
    deploymentApiVersionPolicy = null,
    profileWorkspaceContent = null,
    profilePermissionSanitization = null
}) {
    const destinationConnected =
        connectivityResult?.deploymentValidation?.destinationConnected === true;
    const workspaceReady = generatedWorkspace?.status === 'READY';
    const checkOnlySuccess =
        resolveProfileOnlyCheckOnlySuccess(checkOnlyDeployment);
    const apiPolicyBlocked =
        deploymentApiVersionPolicy?.compatible === false;
    const profileWorkspaceVerified =
        profileWorkspaceContent?.status === 'VERIFIED';
    const sanitizationBlocked =
        profilePermissionSanitization?.overallStatus === 'BLOCKED' ||
        profilePermissionSanitization?.status === 'BLOCKED';

    const canDeploy =
        destinationConnected &&
        workspaceReady &&
        checkOnlySuccess &&
        !apiPolicyBlocked &&
        profileWorkspaceVerified &&
        !sanitizationBlocked;

    let reason = null;

    if (apiPolicyBlocked) {
        reason =
            deploymentApiVersionPolicy?.reason ||
            'Profile-only deployment API version policy blocked validation.';
    } else if (!destinationConnected) {
        reason =
            connectivityResult?.deploymentValidation?.message ||
            'Destination connectivity validation blocked.';
    } else if (!workspaceReady) {
        reason = 'Deployment workspace is not READY.';
    } else if (!checkOnlySuccess) {
        reason =
            checkOnlyDeployment?.message ||
            checkOnlyDeployment?.failureMessage ||
            'Salesforce check-only deployment failed.';
    } else if (!profileWorkspaceVerified) {
        reason =
            profileWorkspaceContent?.errors?.[0] ||
            'Profile workspace canonical content is not verified.';
    } else if (sanitizationBlocked) {
        reason =
            profilePermissionSanitization?.errors?.[0] ||
            'Profile user permission sanitization blocked validation.';
    }

    return {
        canDeploy,
        overallStatus: canDeploy ? 'READY' : 'BLOCKED',
        reason,
        summary: {
            destinationConnectivity:
                connectivityResult?.deploymentValidation?.status || 'BLOCKED',
            metadataValidation: 'SKIPPED',
            dependencyValidation: 'SKIPPED',
            apiVersionPolicy: apiPolicyBlocked
                ? 'BLOCKED'
                : deploymentApiVersionPolicy
                  ? 'PASS'
                  : 'NOT_EVALUATED'
        }
    };
}

function buildProfileOnlyApiVersionBlockedResponse(
    connectivityResult,
    apiResolution,
    profileWorkspaceContent = null
) {
    const reason =
        apiResolution?.deploymentApiVersionPolicy?.reason ||
        apiResolution?.reason ||
        'Profile-only Metadata API version requirements could not be satisfied.';

    return {
        ...connectivityResult,
        success: false,
        validationExecutionPath: PROFILE_ONLY_MINIMAL_EXECUTION_PATH,
        profileOnlyMinimalPackageBlocked: true,
        profileOnlyMinimalApiVersionBlocked: true,
        metadataValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped application metadata validation.'
        ),
        dependencyValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped dependency validation.'
        ),
        deploymentReadiness: {
            canDeploy: false,
            overallStatus: 'BLOCKED',
            reason,
            summary: {
                destinationConnectivity:
                    connectivityResult?.deploymentValidation?.status ||
                    'BLOCKED',
                metadataValidation: 'SKIPPED',
                dependencyValidation: 'SKIPPED',
                apiVersionPolicy: 'BLOCKED'
            }
        },
        deploymentApiVersionPolicy: apiResolution?.deploymentApiVersionPolicy || null,
        deploymentApiNegotiation: apiResolution?.deploymentApiNegotiation || null,
        profileMetadataCompatibility:
            apiResolution?.profileMetadataCompatibility || null,
        profileWorkspaceContent,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                reason
            )
    };
}

function buildProfileOnlyWorkspaceContentBlockedResponse(
    connectivityResult,
    profileWorkspaceContent
) {
    const reason =
        profileWorkspaceContent?.errors?.[0] ||
        'Profile workspace canonical content could not be verified.';

    return {
        ...connectivityResult,
        success: false,
        validationExecutionPath: PROFILE_ONLY_MINIMAL_EXECUTION_PATH,
        profileOnlyMinimalPackageBlocked: true,
        profileOnlyMinimalWorkspaceContentBlocked: true,
        profileWorkspaceContent,
        metadataValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped application metadata validation.'
        ),
        dependencyValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped dependency validation.'
        ),
        deploymentReadiness: {
            canDeploy: false,
            overallStatus: 'BLOCKED',
            reason,
            summary: {
                destinationConnectivity:
                    connectivityResult?.deploymentValidation?.status ||
                    'BLOCKED',
                metadataValidation: 'SKIPPED',
                dependencyValidation: 'SKIPPED',
                apiVersionPolicy: 'NOT_EVALUATED'
            }
        },
        profileMetadataCompatibility: null,
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                reason
            )
    };
}

async function discoverVerifiedDestinationMaxApiVersionForProfileOnly(
    instanceUrl,
    accessToken
) {
    if (!instanceUrl || !accessToken) {
        return { status: 'unknown', version: null };
    }

    try {
        const response = await axios.get(`${instanceUrl}/services/data/`, {
            headers: {
                Authorization: `Bearer ${accessToken}`
            },
            timeout: 15000
        });
        const versions = response.data;

        if (!Array.isArray(versions) || versions.length === 0) {
            return { status: 'fallback', version: null };
        }

        const version = normalizeDeploymentApiVersion(
            versions[versions.length - 1]?.version
        );

        if (!version) {
            return { status: 'unknown', version: null };
        }

        return { status: 'verified', version };
    } catch (error) {
        console.error('PROFILE ONLY DESTINATION MAX API VERSION ERROR');
        console.error(error);
        return { status: 'unknown', version: null };
    }
}

function attachSelectedProfileContentToGeneratedPackage(
    deploymentPackage,
    generatedDeploymentPackage
) {
    const inlineContentByName = new Map();

    for (const item of deploymentPackage?.selectedMetadata || []) {
        if (
            item?.metadataType !== 'Profile' ||
            typeof item?.metadataName !== 'string' ||
            typeof item?.content !== 'string'
        ) {
            continue;
        }

        inlineContentByName.set(item.metadataName.trim(), item.content);
    }

    if (!inlineContentByName.size) {
        return generatedDeploymentPackage;
    }

    return {
        ...generatedDeploymentPackage,
        metadata: (generatedDeploymentPackage.metadata || []).map((item) => {
            if (item?.metadataType !== 'Profile' || !item?.metadataName) {
                return item;
            }

            const content = inlineContentByName.get(item.metadataName.trim());

            if (!content) {
                return item;
            }

            return {
                ...item,
                content
            };
        })
    };
}

function evaluateProfileOnlyProfileInspectionCompleteness(
    generatedDeploymentPackage,
    profileMetadataCompatibility
) {
    const expectedItems =
        deploymentPermissionSetCompatibilityService.collectProfileItems(
            generatedDeploymentPackage
        );
    const expectedCount = expectedItems.length;

    if (expectedCount === 0) {
        return {
            ok: false,
            reason: 'No Profile metadata is available for Profile-only inspection.'
        };
    }

    const compatibility = profileMetadataCompatibility || {};
    const summary = compatibility.summary || {};
    const profileResults = compatibility.profiles || [];

    if (
        compatibility.overallStatus === 'BLOCKED' ||
        compatibility.overallStatus === 'ERROR'
    ) {
        return {
            ok: false,
            reason:
                compatibility.inspectionError ||
                'Profile metadata inspection failed before all selected Profiles could be analyzed.'
        };
    }

    if (Number(summary.analyzed || 0) !== expectedCount) {
        return {
            ok: false,
            reason: `Profile metadata inspection incomplete: expected ${expectedCount} Profile(s), analyzed ${summary.analyzed || 0}.`
        };
    }

    if (Number(summary.malformed || 0) > 0) {
        const failedNames = profileResults
            .filter((entry) => entry?.malformedXml)
            .map(
                (entry) =>
                    entry?.profileName ||
                    entry?.malformedMessage ||
                    'unknown Profile'
            )
            .join(', ');

        return {
            ok: false,
            reason: `Profile XML inspection failed for selected Profile(s): ${failedNames || 'unknown'}.`
        };
    }

    for (const item of expectedItems) {
        const profileName =
            item?.metadataName || item?.name || item?.filePath || null;
        const inspectionResult = profileResults.find(
            (entry) => entry?.profileName === profileName
        );

        if (!inspectionResult || inspectionResult.malformedXml) {
            return {
                ok: false,
                reason: profileName
                    ? `Profile "${profileName}" was not successfully inspected.`
                    : 'A selected Profile was not successfully inspected.'
            };
        }
    }

    return { ok: true, reason: null };
}

function buildProfileEmbeddedApiVersionsForPolicy(
    generatedDeploymentPackage,
    structuralMinimumApiVersion
) {
    if (!structuralMinimumApiVersion) {
        return null;
    }

    return (generatedDeploymentPackage?.metadata || [])
        .filter((item) => item?.metadataType === 'Profile')
        .map((item) => ({
            metadataType: 'Profile',
            metadataName: item.metadataName || item.name || null,
            apiVersion: structuralMinimumApiVersion
        }))
        .filter((item) => item.metadataName);
}

function buildProfileOnlyApiVersionBlockedResult(reason, extras = {}) {
    return {
        blocked: true,
        reason,
        deploymentApiVersionPolicy: {
            deploymentApiVersion: DEFAULT_API_VERSION,
            policy: 'HIGHEST_REQUIRED',
            compatible: false,
            reason,
            warnings: [],
            highestRequiredVersion: extras.structuralMinimumApiVersion || null,
            destinationMaxApiVersion: extras.destinationMaxApiVersion ?? null,
            defaultApiVersion: DEFAULT_API_VERSION,
            embeddedApiVersions: extras.embeddedApiVersions || []
        },
        deploymentApiNegotiation: null,
        profileMetadataCompatibility:
            extras.profileMetadataCompatibility || null,
        destinationDiscovery: extras.destinationDiscovery || null
    };
}

async function resolveProfileOnlyDestinationAndSnapshotContext({
    deploymentPackage,
    refreshToken,
    instanceUrl,
    connectivityResult
}) {
    let destinationDiscovery = { status: 'unknown', version: null };

    if (connectivityResult?.deploymentValidation?.destinationConnected) {
        try {
            const tokenResult = await refreshAccessToken(refreshToken);
            const resolvedInstanceUrl =
                tokenResult.instanceUrl || instanceUrl;

            destinationDiscovery =
                await discoverVerifiedDestinationMaxApiVersionForProfileOnly(
                    resolvedInstanceUrl,
                    tokenResult.accessToken
                );
        } catch (error) {
            console.error('PROFILE ONLY DESTINATION TOKEN ERROR');
            console.error(error);
        }
    }

    let packageSourceReadFile = null;

    try {
        packageSourceReadFile =
            await deploymentWorkspaceService.createRepositoryFileReader(
                deploymentPackage.repoUrl || deploymentPackage.repositoryUrl,
                deploymentPackage.sourceBranch || deploymentPackage.branch
            );
    } catch (readerError) {
        console.error('PROFILE ONLY API VERSION FILE READER ERROR');
        console.error(readerError);
    }

    let repositorySnapshotMetadata = null;

    deploymentPackage.sourceApiVersion = null;

    try {
        repositorySnapshotMetadata =
            await repositorySnapshotMetadataService.readRepositorySnapshotMetadata(
                {
                    readFile: packageSourceReadFile
                }
            );
        deploymentPackage.sourceApiVersion =
            repositorySnapshotMetadata?.sourceMetadataApiVersion || null;
    } catch (snapshotError) {
        console.error('PROFILE ONLY REPOSITORY SNAPSHOT METADATA ERROR');
        console.error(snapshotError);
    }

    return {
        destinationDiscovery,
        packageSourceReadFile,
        repositorySnapshotMetadata
    };
}

async function completeProfileOnlyMinimalDeploymentApiVersionAfterInspection({
    deploymentPackage,
    generatedDeploymentPackage,
    profileMetadataCompatibility,
    destinationDiscovery,
    packageSourceReadFile,
    repositorySnapshotMetadata
}) {
    const structuralMinimumApiVersion =
        profileMetadataCompatibility?.structuralMinimumApiVersion || null;
    const embeddedApiVersions = buildProfileEmbeddedApiVersionsForPolicy(
        generatedDeploymentPackage,
        structuralMinimumApiVersion
    );

    if (structuralMinimumApiVersion) {
        if (destinationDiscovery.status !== 'verified') {
            return buildProfileOnlyApiVersionBlockedResult(
                'Selected Profile metadata requires Metadata API 63.0 or later, but destination API support could not be verified.',
                {
                    structuralMinimumApiVersion,
                    destinationDiscovery,
                    profileMetadataCompatibility,
                    embeddedApiVersions
                }
            );
        }

        if (
            compareApiVersions(
                destinationDiscovery.version,
                structuralMinimumApiVersion
            ) < 0
        ) {
            return buildProfileOnlyApiVersionBlockedResult(
                `Selected Profile metadata requires Metadata API ${structuralMinimumApiVersion}, but destination org supports only ${destinationDiscovery.version}.`,
                {
                    structuralMinimumApiVersion,
                    destinationMaxApiVersion: destinationDiscovery.version,
                    destinationDiscovery,
                    profileMetadataCompatibility,
                    embeddedApiVersions
                }
            );
        }
    }

    const destinationMaxForPolicy =
        destinationDiscovery.status === 'verified'
            ? destinationDiscovery.version
            : null;

    let deploymentApiVersionPolicy;

    try {
        deploymentApiVersionPolicy = await resolveDeploymentApiVersionPolicyAsync(
            {
                selectedMetadata: generatedDeploymentPackage.metadata || [],
                workspaceMetadata: generatedDeploymentPackage.metadata || [],
                destinationMaxApiVersion: destinationMaxForPolicy,
                readFile: packageSourceReadFile,
                embeddedApiVersions
            }
        );
    } catch (policyError) {
        console.error('PROFILE ONLY DEPLOYMENT API VERSION POLICY ERROR');
        console.error(policyError);

        return buildProfileOnlyApiVersionBlockedResult(
            policyError.message ||
                'Profile-only Metadata API version policy failed.',
            {
                profileMetadataCompatibility,
                destinationDiscovery,
                embeddedApiVersions
            }
        );
    }

    const deploymentApiNegotiation =
        deploymentApiNegotiationService.negotiateDeploymentApiVersionsSafe({
            sourceApiVersion: deploymentPackage?.sourceApiVersion || null,
            destinationApiVersion:
                deploymentApiVersionPolicy?.destinationMaxApiVersion || null,
            currentDeploymentApiVersion:
                deploymentApiVersionPolicy?.deploymentApiVersion ||
                DEFAULT_API_VERSION,
            deploymentPackage,
            embeddedApiVersions:
                deploymentApiVersionPolicy?.embeddedApiVersions || []
        });

    let deploymentApiVersion =
        deploymentApiNegotiationService.resolveDeploymentApiVersion({
            deploymentApiNegotiation,
            currentDeploymentApiVersion:
                deploymentApiVersionPolicy?.deploymentApiVersion ||
                DEFAULT_API_VERSION
        }) || DEFAULT_API_VERSION;

    deploymentApiNegotiation.deploymentApiVersion = deploymentApiVersion;

    if (deploymentApiVersionPolicy?.compatible === false) {
        return {
            blocked: true,
            reason:
                deploymentApiVersionPolicy.reason ||
                'Profile-only Metadata API version policy blocked validation.',
            deploymentApiVersionPolicy,
            deploymentApiNegotiation,
            profileMetadataCompatibility,
            destinationDiscovery
        };
    }

    if (
        structuralMinimumApiVersion &&
        compareApiVersions(deploymentApiVersion, structuralMinimumApiVersion) <
            0
    ) {
        const reason = `Selected Profile metadata requires Metadata API ${structuralMinimumApiVersion}, but the effective deployment API version resolved to ${deploymentApiVersion}.`;

        return {
            blocked: true,
            reason,
            deploymentApiVersionPolicy: {
                ...deploymentApiVersionPolicy,
                compatible: false,
                reason
            },
            deploymentApiNegotiation,
            profileMetadataCompatibility,
            destinationDiscovery
        };
    }

    if (
        destinationDiscovery.status === 'verified' &&
        compareApiVersions(deploymentApiVersion, destinationDiscovery.version) >
            0
    ) {
        const reason = `Effective deployment API version ${deploymentApiVersion} exceeds verified destination support ${destinationDiscovery.version}.`;

        return {
            blocked: true,
            reason,
            deploymentApiVersionPolicy: {
                ...deploymentApiVersionPolicy,
                compatible: false,
                reason
            },
            deploymentApiNegotiation,
            profileMetadataCompatibility,
            destinationDiscovery
        };
    }

    return {
        blocked: false,
        deploymentApiVersion,
        deploymentApiVersionPolicy: {
            ...deploymentApiVersionPolicy,
            deploymentApiVersion
        },
        deploymentApiNegotiation,
        profileMetadataCompatibility,
        destinationDiscovery,
        repositorySnapshotMetadata
    };
}

async function resolveProfileOnlyMinimalDeploymentApiVersion({
    deploymentPackage,
    generatedDeploymentPackage,
    refreshToken,
    instanceUrl,
    connectivityResult
}) {
    const {
        destinationDiscovery,
        packageSourceReadFile,
        repositorySnapshotMetadata
    } = await resolveProfileOnlyDestinationAndSnapshotContext({
        deploymentPackage,
        refreshToken,
        instanceUrl,
        connectivityResult
    });

    const profileMetadataCompatibility =
        await deploymentPermissionSetCompatibilityService.analyzeProfileMetadataCompatibilitySafe(
            {
                generatedDeploymentPackage,
                readFile: packageSourceReadFile
            }
        );

    const profileInspection =
        evaluateProfileOnlyProfileInspectionCompleteness(
            generatedDeploymentPackage,
            profileMetadataCompatibility
        );

    if (!profileInspection.ok) {
        return buildProfileOnlyApiVersionBlockedResult(profileInspection.reason, {
            profileMetadataCompatibility
        });
    }

    return completeProfileOnlyMinimalDeploymentApiVersionAfterInspection({
        deploymentPackage,
        generatedDeploymentPackage,
        profileMetadataCompatibility,
        destinationDiscovery,
        packageSourceReadFile,
        repositorySnapshotMetadata
    });
}

function buildProfileOnlyIneligibleResponse(connectivityResult, eligibility) {
    const skipReason = resolveProfileOnlyIneligibilityMessage(eligibility?.reason);

    return {
        ...connectivityResult,
        success: false,
        validationExecutionPath: PROFILE_ONLY_MINIMAL_EXECUTION_PATH,
        profileOnlyMinimalPackageBlocked: true,
        profileOnlyMinimalPackageIneligibilityReason:
            eligibility?.reason || 'ineligible',
        metadataValidation: buildSkippedValidationSection(skipReason),
        dependencyValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped dependency validation.'
        ),
        deploymentReadiness: {
            canDeploy: false,
            overallStatus: 'BLOCKED',
            reason: skipReason,
            summary: {
                destinationConnectivity:
                    connectivityResult?.deploymentValidation?.status ||
                    'BLOCKED',
                metadataValidation: 'SKIPPED',
                dependencyValidation: 'SKIPPED',
                apiVersionPolicy: 'NOT_EVALUATED'
            }
        },
        checkOnlyDeployment:
            deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                skipReason
            )
    };
}

async function runProfileOnlyMinimalValidation({
    connectivityResult,
    deploymentPackage,
    refreshToken,
    instanceUrl,
    orgId,
    validationId = null,
    autoValidationContext = null
}) {
    const explicitPrimarySelectedMetadata =
        deploymentPackage.explicitPrimarySelectedMetadata ||
        deploymentPackageService.resolveExplicitPrimarySelectedMetadata(
            deploymentPackage,
            deploymentPackage.selectedMetadata
        );

    const packageForGeneration = {
        ...deploymentPackage,
        requiredDependencies: [],
        profileOnlyMinimalPackage: true,
        explicitPrimarySelectedMetadata
    };

    let generatedDeploymentPackage =
        deploymentPackageService.generateDeploymentPackage(packageForGeneration);

    generatedDeploymentPackage = {
        ...generatedDeploymentPackage,
        dependencies: [],
        profileOnlyMinimalPackage: true
    };

    generatedDeploymentPackage = attachSelectedProfileContentToGeneratedPackage(
        deploymentPackage,
        generatedDeploymentPackage
    );

    const invalidMetadataMember = (generatedDeploymentPackage.metadata || []).find(
        (item) =>
            item?.metadataType !== 'Profile' ||
            typeof item?.metadataName !== 'string' ||
            !item.metadataName.trim()
    );

    if (invalidMetadataMember) {
        return buildProfileOnlyIneligibleResponse(connectivityResult, {
            reason: 'mixed_or_non_profile_selection'
        });
    }

    if (!(generatedDeploymentPackage.metadata || []).length) {
        return buildProfileOnlyIneligibleResponse(connectivityResult, {
            reason: 'empty_selection'
        });
    }

    const destinationContext =
        await resolveProfileOnlyDestinationAndSnapshotContext({
            deploymentPackage,
            refreshToken,
            instanceUrl,
            connectivityResult
        });

    const provisionalManifest = packageXmlService.generateManifest(
        generatedDeploymentPackage,
        {
            deploymentApiVersion: DEFAULT_API_VERSION,
            deploymentApiVersionPolicy: {
                deploymentApiVersion: DEFAULT_API_VERSION,
                policy: 'HIGHEST_REQUIRED',
                compatible: true
            }
        }
    );

    const generatedWorkspace =
        await deploymentWorkspaceService.buildDeploymentWorkspace({
            generatedDeploymentPackage,
            generatedManifest: provisionalManifest,
            repoUrl: deploymentPackage.repoUrl || deploymentPackage.repositoryUrl,
            sourceBranch:
                deploymentPackage.sourceBranch || deploymentPackage.branch,
            skipDependencyCopy: true,
            skipProfileRepositoryCopy: true
        });

    let profileWorkspaceContent = {
        status: 'BLOCKED',
        profiles: [],
        errors: ['Deployment workspace is not READY.']
    };

    if (generatedWorkspace?.status === 'READY') {
        profileWorkspaceContent =
            await profileWorkspaceCanonicalContentService.materializeProfileOnlyWorkspaceCanonicalContent(
                {
                    workspacePath: generatedWorkspace.workspacePath,
                    deploymentPackage,
                    generatedDeploymentPackage,
                    repoUrl:
                        deploymentPackage.repoUrl ||
                        deploymentPackage.repositoryUrl,
                    sourceBranch:
                        deploymentPackage.sourceBranch || deploymentPackage.branch
                }
            );
    }

    if (profileWorkspaceContent.status !== 'VERIFIED') {
        return {
            ...buildProfileOnlyWorkspaceContentBlockedResponse(
                connectivityResult,
                profileWorkspaceContent
            ),
            generatedDeploymentPackage
        };
    }

    const workspaceIntegrityBeforeInspection =
        await profileWorkspaceCanonicalContentService.verifyProfileWorkspaceContentUnchanged(
            generatedWorkspace.workspacePath,
            profileWorkspaceContent.profiles
        );

    if (!workspaceIntegrityBeforeInspection.ok) {
        profileWorkspaceContent = {
            ...profileWorkspaceContent,
            status: 'BLOCKED',
            errors: [
                ...(profileWorkspaceContent.errors || []),
                workspaceIntegrityBeforeInspection.reason
            ]
        };

        return buildProfileOnlyWorkspaceContentBlockedResponse(
            connectivityResult,
            profileWorkspaceContent
        );
    }

    const inspectionPackage =
        profileWorkspaceCanonicalContentService.buildPackageForWorkspaceProfileInspection(
            generatedDeploymentPackage
        );
    const workspaceReadFile =
        profileWorkspaceCanonicalContentService.createWorkspaceFileReader(
            generatedWorkspace.workspacePath
        );

    let profileMetadataCompatibility =
        await deploymentPermissionSetCompatibilityService.analyzeProfileMetadataCompatibilitySafe(
            {
                generatedDeploymentPackage: inspectionPackage,
                readFile: workspaceReadFile
            }
        );

    const profileInspection =
        evaluateProfileOnlyProfileInspectionCompleteness(
            inspectionPackage,
            profileMetadataCompatibility
        );

    if (!profileInspection.ok) {
        return buildProfileOnlyApiVersionBlockedResponse(
            connectivityResult,
            buildProfileOnlyApiVersionBlockedResult(profileInspection.reason, {
                profileMetadataCompatibility
            }),
            profileWorkspaceContent
        );
    }

    let apiResolution =
        await completeProfileOnlyMinimalDeploymentApiVersionAfterInspection({
            deploymentPackage,
            generatedDeploymentPackage,
            profileMetadataCompatibility,
            destinationDiscovery: destinationContext.destinationDiscovery,
            packageSourceReadFile: destinationContext.packageSourceReadFile,
            repositorySnapshotMetadata:
                destinationContext.repositorySnapshotMetadata
        });

    if (apiResolution.blocked) {
        return buildProfileOnlyApiVersionBlockedResponse(
            connectivityResult,
            apiResolution,
            profileWorkspaceContent
        );
    }

    let deploymentApiVersion = apiResolution.deploymentApiVersion;
    let deploymentApiVersionPolicy = {
        ...apiResolution.deploymentApiVersionPolicy,
        deploymentApiVersion
    };
    let deploymentApiNegotiation = apiResolution.deploymentApiNegotiation;
    profileMetadataCompatibility =
        apiResolution.profileMetadataCompatibility ||
        profileMetadataCompatibility;

    let generatedManifest = packageXmlService.generateManifest(
        generatedDeploymentPackage,
        {
            deploymentApiVersion,
            deploymentApiVersionPolicy
        }
    );

    await writeFileAsync(
        path.join(generatedWorkspace.workspacePath, 'package.xml'),
        generatedManifest.packageXml,
        'utf8'
    );

    const destinationConnected =
        connectivityResult?.deploymentValidation?.destinationConnected === true;
    const workspaceReady = generatedWorkspace?.status === 'READY';
    const selectedProfileNames =
        profileUserPermissionSanitizationService.buildSelectedProfileNameSet(
            generatedDeploymentPackage
        );

    let profilePermissionSanitization =
        profileUserPermissionSanitizationService.emptyProfilePermissionSanitization();
    let checkOnlyDeployment;
    let checkOnlyAttempt = 0;
    let currentDeploymentApiVersion = deploymentApiVersion;
    let currentDeploymentApiVersionPolicy = deploymentApiVersionPolicy;
    let currentGeneratedManifest = generatedManifest;
    let currentDeploymentApiNegotiation = deploymentApiNegotiation;

    profilePermissionSanitizationDiagnosticLog.logValidationStarted({
        validationId,
        executionPath: PROFILE_ONLY_MINIMAL_EXECUTION_PATH,
        selectedProfileNames: [...selectedProfileNames],
        maxCheckOnlyAttempts: MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS
    });

    while (checkOnlyAttempt < MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS) {
        checkOnlyAttempt += 1;
        profilePermissionSanitization.checkOnlyAttempts = checkOnlyAttempt;

        const workspaceIntegrityBeforeCheckOnly =
            await profileWorkspaceCanonicalContentService.verifyProfileWorkspaceContentUnchanged(
                generatedWorkspace.workspacePath,
                profileWorkspaceContent.profiles
            );

        if (!workspaceIntegrityBeforeCheckOnly.ok) {
            profileWorkspaceContent = {
                ...profileWorkspaceContent,
                status: 'BLOCKED',
                errors: [
                    ...(profileWorkspaceContent.errors || []),
                    workspaceIntegrityBeforeCheckOnly.reason
                ]
            };

            return buildProfileOnlyWorkspaceContentBlockedResponse(
                connectivityResult,
                profileWorkspaceContent
            );
        }

        if (!destinationConnected) {
            checkOnlyDeployment =
                deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                    connectivityResult?.deploymentValidation?.message ||
                        'Destination connectivity validation blocked.'
                );
            break;
        }

        if (!workspaceReady) {
            checkOnlyDeployment =
                deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                    'Workspace not READY; check-only deployment skipped.'
                );
            break;
        }

        checkOnlyDeployment =
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted(
                await checkOnlyDeploymentService.runCheckOnlyDeployment({
                    generatedWorkspace,
                    generatedManifest: currentGeneratedManifest,
                    refreshToken,
                    instanceUrl,
                    deploymentApiVersion: currentDeploymentApiVersion
                })
            );

        const componentFailuresForLog =
            profileUserPermissionSanitizationService.extractComponentFailures(
                checkOnlyDeployment
            ) || [];
        const checkOnlySuccess =
            resolveProfileOnlyCheckOnlySuccess(checkOnlyDeployment);

        profilePermissionSanitizationDiagnosticLog.logCheckOnlyAttempt({
            validationId,
            attempt: checkOnlyAttempt,
            maxAttempts: MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS,
            success: checkOnlySuccess,
            componentFailureCount: componentFailuresForLog.length,
            deploymentId: checkOnlyDeployment?.deploymentId || null
        });

        if (!checkOnlySuccess) {
            profilePermissionSanitizationDiagnosticLog.logFailureClassification({
                validationId,
                attempt: checkOnlyAttempt,
                failures: buildSanitizationFailureClassificationEntries(
                    checkOnlyDeployment,
                    selectedProfileNames
                )
            });
        }

        if (checkOnlySuccess) {
            profilePermissionSanitization.status =
                profilePermissionSanitization.removedCount > 0 ||
                profilePermissionSanitization.disabledCount > 0
                    ? 'COMPLETED'
                    : 'SKIPPED';
            profilePermissionSanitization.overallStatus = 'PASS';
            profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                validationId,
                attempt: checkOnlyAttempt,
                sanitizationAttempted:
                    profilePermissionSanitization.removedCount > 0 ||
                    profilePermissionSanitization.disabledCount > 0,
                retryAllowed: false,
                nextAttempt: null,
                stopReason: 'CHECK_ONLY_SUCCEEDED'
            });
            break;
        }

        if (checkOnlyAttempt >= MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS) {
            profilePermissionSanitization.status = 'BLOCKED';
            profilePermissionSanitization.overallStatus = 'BLOCKED';
            profilePermissionSanitization.errors.push(
                'Maximum Profile-only check-only attempts were reached without success.'
            );
            profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                validationId,
                attempt: checkOnlyAttempt,
                sanitizationAttempted: false,
                retryAllowed: false,
                nextAttempt: null,
                stopReason:
                    'Maximum Profile-only check-only attempts were reached without success.'
            });
            break;
        }

        const confirmedFailures =
            profileUserPermissionSanitizationService.extractConfirmedUnknownUserPermissionFailures(
                checkOnlyDeployment,
                selectedProfileNames
            );

        let sanitizeResult;

        if (confirmedFailures.ok) {
            sanitizeResult =
                await profileUserPermissionSanitizationService.applySanitizationPlan(
                    {
                        workspacePath: generatedWorkspace.workspacePath,
                        confirmedFailures: confirmedFailures.failures,
                        attempt: checkOnlyAttempt,
                        deploymentId: checkOnlyDeployment?.deploymentId || null,
                        validationId,
                        profileWorkspaceProfiles: profileWorkspaceContent.profiles
                    }
                );
        } else {
            const confirmedDependencyFailure =
                profileUserPermissionSanitizationService.extractConfirmedManageKnowledgeDependencyFailure(
                    checkOnlyDeployment,
                    selectedProfileNames
                );

            if (!confirmedDependencyFailure.ok) {
                profilePermissionSanitization.status = 'BLOCKED';
                profilePermissionSanitization.overallStatus = 'BLOCKED';
                profilePermissionSanitization.errors.push(
                    confirmedDependencyFailure.reason ||
                        confirmedFailures.reason ||
                        'Check-only failure is not eligible for Profile permission sanitization.'
                );
                profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                    validationId,
                    attempt: checkOnlyAttempt,
                    sanitizationAttempted: false,
                    retryAllowed: false,
                    nextAttempt: null,
                    stopReason:
                        confirmedDependencyFailure.reason ||
                        confirmedFailures.reason
                });
                break;
            }

            sanitizeResult =
                await profileUserPermissionSanitizationService.applyDependencyDisablePlan(
                    {
                        workspacePath: generatedWorkspace.workspacePath,
                        confirmedFailure: confirmedDependencyFailure.failure,
                        attempt: checkOnlyAttempt,
                        deploymentId: checkOnlyDeployment?.deploymentId || null,
                        validationId,
                        profileWorkspaceProfiles: profileWorkspaceContent.profiles
                    }
                );
        }

        if (!sanitizeResult.ok) {
            profilePermissionSanitization.status = 'BLOCKED';
            profilePermissionSanitization.overallStatus = 'BLOCKED';
            profilePermissionSanitization.errors.push(sanitizeResult.reason);
            profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                validationId,
                attempt: checkOnlyAttempt,
                sanitizationAttempted: true,
                retryAllowed: false,
                nextAttempt: null,
                stopReason: sanitizeResult.reason
            });
            break;
        }

        if (sanitizeResult.removedPermissions?.length) {
            profilePermissionSanitization.removedCount +=
                sanitizeResult.removedPermissions.length;
            profilePermissionSanitization.removedPermissions.push(
                ...sanitizeResult.removedPermissions
            );
        }

        if (sanitizeResult.disabledPermissions?.length) {
            profilePermissionSanitization.disabledCount +=
                sanitizeResult.disabledPermissions.length;
            profilePermissionSanitization.disabledPermissions.push(
                ...sanitizeResult.disabledPermissions
            );
        }

        const affectedProfileNames = new Set([
            ...(sanitizeResult.removedPermissions || []).map(
                (entry) => entry.profileName
            ),
            ...(sanitizeResult.disabledPermissions || []).map(
                (entry) => entry.profileName
            )
        ]);

        profileWorkspaceContent =
            await profileUserPermissionSanitizationService.refreshFinalWorkspaceHashes(
                profileWorkspaceContent,
                generatedWorkspace.workspacePath
            );
        profileWorkspaceContent = {
            ...profileWorkspaceContent,
            profiles: (profileWorkspaceContent.profiles || []).map((profile) =>
                affectedProfileNames.has(profile.profileName)
                    ? { ...profile, sanitized: true }
                    : profile
            )
        };

        const inspectionPackage =
            profileWorkspaceCanonicalContentService.buildPackageForWorkspaceProfileInspection(
                generatedDeploymentPackage
            );
        const workspaceReadFile =
            profileWorkspaceCanonicalContentService.createWorkspaceFileReader(
                generatedWorkspace.workspacePath
            );

        profileMetadataCompatibility =
            await deploymentPermissionSetCompatibilityService.analyzeProfileMetadataCompatibilitySafe(
                {
                    generatedDeploymentPackage: inspectionPackage,
                    readFile: workspaceReadFile
                }
            );

        const profileInspectionAfterSanitization =
            evaluateProfileOnlyProfileInspectionCompleteness(
                inspectionPackage,
                profileMetadataCompatibility
            );

        if (!profileInspectionAfterSanitization.ok) {
            profilePermissionSanitization.status = 'BLOCKED';
            profilePermissionSanitization.overallStatus = 'BLOCKED';
            profilePermissionSanitization.errors.push(
                profileInspectionAfterSanitization.reason
            );
            profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                validationId,
                attempt: checkOnlyAttempt,
                sanitizationAttempted: true,
                retryAllowed: false,
                nextAttempt: null,
                stopReason: profileInspectionAfterSanitization.reason
            });
            break;
        }

        const apiResolutionAfterSanitization =
            await completeProfileOnlyMinimalDeploymentApiVersionAfterInspection(
                {
                    deploymentPackage,
                    generatedDeploymentPackage,
                    profileMetadataCompatibility,
                    destinationDiscovery: destinationContext.destinationDiscovery,
                    packageSourceReadFile: destinationContext.packageSourceReadFile,
                    repositorySnapshotMetadata:
                        destinationContext.repositorySnapshotMetadata
                }
            );

        if (apiResolutionAfterSanitization.blocked) {
            profilePermissionSanitization.status = 'BLOCKED';
            profilePermissionSanitization.overallStatus = 'BLOCKED';
            profilePermissionSanitization.errors.push(
                apiResolutionAfterSanitization.reason ||
                    'Profile-only Metadata API version requirements could not be satisfied after sanitization.'
            );
            profilePermissionSanitizationDiagnosticLog.logRetryDecision({
                validationId,
                attempt: checkOnlyAttempt,
                sanitizationAttempted: true,
                retryAllowed: false,
                nextAttempt: null,
                stopReason:
                    apiResolutionAfterSanitization.reason ||
                    'Profile-only Metadata API version requirements could not be satisfied after sanitization.'
            });
            break;
        }

        apiResolution = apiResolutionAfterSanitization;
        currentDeploymentApiVersion =
            apiResolutionAfterSanitization.deploymentApiVersion;
        currentDeploymentApiVersionPolicy = {
            ...apiResolutionAfterSanitization.deploymentApiVersionPolicy,
            deploymentApiVersion: currentDeploymentApiVersion
        };
        currentDeploymentApiNegotiation =
            apiResolutionAfterSanitization.deploymentApiNegotiation;

        currentGeneratedManifest = packageXmlService.generateManifest(
            generatedDeploymentPackage,
            {
                deploymentApiVersion: currentDeploymentApiVersion,
                deploymentApiVersionPolicy: currentDeploymentApiVersionPolicy
            }
        );

        await writeFileAsync(
            path.join(generatedWorkspace.workspacePath, 'package.xml'),
            currentGeneratedManifest.packageXml,
            'utf8'
        );

        profilePermissionSanitizationDiagnosticLog.logRetryDecision({
            validationId,
            attempt: checkOnlyAttempt,
            sanitizationAttempted: true,
            retryAllowed:
                checkOnlyAttempt < MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS,
            nextAttempt:
                checkOnlyAttempt < MAX_PROFILE_ONLY_CHECK_ONLY_ATTEMPTS
                    ? checkOnlyAttempt + 1
                    : null,
            continueReason:
                'SANITIZATION_APPLIED_PROFILE_REINSPECTED_MANIFEST_UPDATED'
        });
    }

    deploymentApiVersion = currentDeploymentApiVersion;
    deploymentApiVersionPolicy = currentDeploymentApiVersionPolicy;
    deploymentApiNegotiation = currentDeploymentApiNegotiation;
    generatedManifest = currentGeneratedManifest;

    if (
        profilePermissionSanitization.status === 'BLOCKED' &&
        profilePermissionSanitization.overallStatus !== 'PASS'
    ) {
        profilePermissionSanitization.overallStatus = 'BLOCKED';
    }

    profilePermissionSanitization.profiles = (
        profileWorkspaceContent.profiles || []
    ).map((profile) => ({
        profileName: profile.profileName,
        workspaceRelativePath: profile.workspaceRelativePath,
        originalCanonicalSha256:
            profile.originalCanonicalSha256 || profile.canonicalSha256 || null,
        finalWorkspaceSha256:
            profile.finalWorkspaceSha256 ||
            profile.workspaceSha256 ||
            profile.canonicalSha256 ||
            null,
        sanitized: profile.sanitized === true,
        verified: profile.verified === true
    }));

    const deploymentReadiness = buildProfileOnlyMinimalReadiness({
        connectivityResult,
        generatedWorkspace,
        checkOnlyDeployment,
        deploymentApiVersionPolicy,
        profileWorkspaceContent,
        profilePermissionSanitization
    });

    const response = {
        ...connectivityResult,
        validationExecutionPath: PROFILE_ONLY_MINIMAL_EXECUTION_PATH,
        metadataValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped application metadata validation.'
        ),
        dependencyValidation: buildSkippedValidationSection(
            'Profile-only minimal validation path skipped dependency validation.'
        ),
        deploymentReadiness,
        deploymentApiVersionPolicy,
        deploymentApiNegotiation,
        profileMetadataCompatibility:
            apiResolution.profileMetadataCompatibility || null,
        profileWorkspaceContent,
        profilePermissionSanitization,
        generatedDeploymentPackage,
        generatedManifest,
        generatedWorkspace,
        checkOnlyDeployment,
        relationshipDiscoverySummary: {
            metadataScanned: 0,
            filesScanned: 0,
            relationshipsDiscovered: 0,
            lookupRelationships: 0,
            masterDetailRelationships: 0,
            warnings: []
        },
        graphExpansionSummary: {
            iterations: 0,
            graphDepth: 0,
            metadataNodes: 0,
            relationships: 0,
            newDependencies: 0,
            warnings: []
        },
        referenceSummary: {
            referencesDiscovered: 0,
            byType: {},
            blockingReferences: 0,
            deployableReferences: 0,
            warnings: []
        },
        dependencyResolutionSummary: {
            analyzed: 0,
            deploy: 0,
            reference: 0,
            skip: 0,
            block: 0,
            warnings: []
        },
        discoveredRelationships: [],
        discoveredReferences: [],
        dependencyExplorer: {
            nodes: [],
            edges: [],
            warnings: []
        }
    };

    if (validationId && !autoValidationContext?.isRevalidation) {
        try {
            const boundDeployArtifact = await buildBoundDeployArtifactRecord({
                validationId,
                orgId,
                deploymentPackage,
                finalResponse: response
            });

            if (boundDeployArtifact) {
                response.boundDeployArtifact = boundDeployArtifact;
            }
        } catch (error) {
            console.error('BOUND DEPLOY ARTIFACT ERROR');
            console.error(error);
        }
    }

    profilePermissionSanitizationDiagnosticLog.logFinalResult({
        validationId,
        sanitizationStatus: profilePermissionSanitization.status,
        sanitizationOverallStatus: profilePermissionSanitization.overallStatus,
        removedCount: profilePermissionSanitization.removedCount,
        disabledCount: profilePermissionSanitization.disabledCount,
        checkOnlyAttempts: profilePermissionSanitization.checkOnlyAttempts,
        finalCheckOnlySuccess:
            resolveProfileOnlyCheckOnlySuccess(checkOnlyDeployment),
        canDeploy: deploymentReadiness.canDeploy,
        boundArtifactCreated: Boolean(response.boundDeployArtifact),
        blockReason: deploymentReadiness.reason
    });

    return response;
}

/**
 * Prepare analyzer-only copies enriched from Destination Inventory.
 * Does not mutate planner / resolution inventories.
 * Missing inventory entries → UNKNOWN (never invent EXISTS/MISSING).
 */
function enrichAnalyzerItemsWithDestinationState(items, destinationStates) {
    if (!Array.isArray(items)) {
        return [];
    }

    const states =
        destinationStates instanceof Map ? destinationStates : new Map();

    return items.map((item) => {
        const metadataType = item?.metadataType || item?.type || null;
        const metadataName = item?.metadataName || item?.name || null;

        let destinationState = 'UNKNOWN';

        if (metadataType && metadataName) {
            const key = `${metadataType}:${metadataName}`;

            if (states.has(key)) {
                const inventoryState = states.get(key);

                if (
                    inventoryState === 'EXISTS' ||
                    inventoryState === 'MISSING' ||
                    inventoryState === 'UNKNOWN'
                ) {
                    destinationState = inventoryState;
                }
            }
        }

        return {
            ...item,
            destinationState
        };
    });
}

function resolveErrorMessage(error) {
    const oauthError = error.response?.data;

    if (oauthError?.error === 'invalid_grant') {
        return 'Refresh token is expired or invalid.';
    }

    if (oauthError?.error === 'invalid_client') {
        return 'Invalid Salesforce client credentials.';
    }

    if (oauthError?.error_description) {
        return oauthError.error_description;
    }

    if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
        return 'Unable to reach Salesforce. Network connection failed.';
    }

    if (error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED') {
        return 'Salesforce request timed out.';
    }

    if (error.response?.status >= 500) {
        return 'Salesforce is currently unavailable.';
    }

    if (error.response?.status === 401) {
        return 'Unable to authenticate with destination org.';
    }

    return error.message || 'Unable to authenticate with destination org.';
}

async function refreshAccessToken(refreshToken) {
    const tokenResponse = await axios.post(
        'https://login.salesforce.com/services/oauth2/token',
        null,
        {
            params: {
                grant_type: 'refresh_token',
                client_id: process.env.SF_CLIENT_ID,
                client_secret: process.env.SF_CLIENT_SECRET,
                refresh_token: refreshToken
            },
            timeout: 15000
        }
    );

    if (tokenResponse.data?.access_token && tokenResponse.data?.instance_url) {
        console.log(
            'Destination org authentication succeeded for host:',
            tokenResponse.data.instance_url
        );
    }

    return {
        accessToken: tokenResponse.data.access_token,
        instanceUrl: tokenResponse.data.instance_url
    };
}

async function verifyDestinationApiAccess(accessToken, instanceUrl) {
    const response = await axios.get(
        `${instanceUrl}/services/data/`,
        {
            headers: {
                Authorization: `Bearer ${accessToken}`
            },
            timeout: 15000
        }
    );

    return response.status >= 200 && response.status < 300;
}

async function validateDestinationConnectivity({
    refreshToken,
    instanceUrl,
    orgId
}) {
    logSection('Deployment Validation Started');

    if (!refreshToken || !instanceUrl) {
        console.log('Destination authentication failed.');

        return {
            success: false,
            deploymentValidation: {
                destinationConnected: false,
                status: 'BLOCKED',
                message: 'Missing destination org credentials.'
            }
        };
    }

    console.log('Generating destination access token...');

    try {
        const tokenResult = await refreshAccessToken(refreshToken);
        const resolvedInstanceUrl =
            tokenResult.instanceUrl || instanceUrl;

        console.log('Destination authentication successful.');

        const apiReachable = await verifyDestinationApiAccess(
            tokenResult.accessToken,
            resolvedInstanceUrl
        );

        if (!apiReachable) {
            console.log('Destination authentication failed.');

            return {
                success: false,
                deploymentValidation: {
                    destinationConnected: false,
                    status: 'BLOCKED',
                    message: 'Unable to authenticate with destination org.'
                }
            };
        }

        logSection('Deployment Validation Complete.');

        return {
            success: true,
            deploymentValidation: {
                destinationConnected: true,
                status: 'PASS',
                message: 'Successfully authenticated with destination org.'
            }
        };
    } catch (error) {
        console.log('Destination authentication failed.');
        console.error(error.response?.data || error.message);

        return {
            success: false,
            deploymentValidation: {
                destinationConnected: false,
                status: 'BLOCKED',
                message: resolveErrorMessage(error)
            }
        };
    }
}

async function validateDeployment({
    refreshToken,
    instanceUrl,
    orgId,
    deploymentPackage,
    // Internal async correlation — not part of the public API contract.
    validationId = null,
    // Internal Phase 17.4 guard — never exposed as a public API contract.
    autoValidationContext = null
}) {
    const connectivityResult = await validateDestinationConnectivity({
        refreshToken,
        instanceUrl,
        orgId
    });

    if (!deploymentPackage) {
        return connectivityResult;
    }

    // Normalize physical LWC files → logical components once, before every
    // Validation consumer (metadata validation, discovery, package, etc.).
    deploymentPackage =
        prepareDeploymentPackageForValidation(deploymentPackage);

    let lwcBindingGate = { active: false, context: null };

    try {
        lwcBindingGate = await prepareLwcValidationBindingGate({
            deploymentPackage,
            deploymentMode: resolveDeploymentMode(deploymentPackage),
            refreshToken,
            instanceUrl,
            orgId,
            profileOnlyMinimalPackage:
                deploymentPackage.profileOnlyMinimalPackage === true
        });

        if (lwcBindingGate.active || lwcBindingGate.restoredSourceActive) {
            attachBindingCredentials(lwcBindingGate.context, {
                refreshToken,
                instanceUrl,
                orgId
            });
        }
    } catch (error) {
        if (error instanceof DeploymentLwcBindingError) {
            return buildLwcBindingBlockedResponse(connectivityResult, error);
        }

        throw error;
    }

    if (deploymentPackage.profileOnlyMinimalPackage === true) {
        const explicitPrimarySelectedMetadata =
            deploymentPackage.explicitPrimarySelectedMetadata ||
            deploymentPackageService.resolveExplicitPrimarySelectedMetadata(
                deploymentPackage,
                deploymentPackage.selectedMetadata
            );
        const eligibility =
            deploymentPackageService.evaluateProfileOnlyMinimalPackageEligibility(
                explicitPrimarySelectedMetadata
            );

        if (!eligibility.eligible) {
            return buildProfileOnlyIneligibleResponse(
                connectivityResult,
                eligibility
            );
        }

        return runProfileOnlyMinimalValidation({
            connectivityResult,
            deploymentPackage,
            refreshToken,
            instanceUrl,
            orgId,
            validationId,
            autoValidationContext
        });
    }

    const autoExcludeShapeFormulaConflicts =
        parseAutoExcludeShapeFormulaConflictsPolicy(deploymentPackage);

    // Deployment Planner selections (preferences). Applied after Dependency
    // Resolution and before Compatibility; Package Generation is unchanged.
    const reservedDeploymentSelections =
        extractDeploymentSelections(deploymentPackage);

    const metadataValidation =
        await metadataValidationService.validateMetadataPackage(
            deploymentPackage
        );

    let dependencyResolutionSummary = {
        analyzed: 0,
        deploy: 0,
        reference: 0,
        skip: 0,
        block: 0,
        warnings: []
    };
    let relationshipDiscoverySummary = {
        metadataScanned: 0,
        filesScanned: 0,
        relationshipsDiscovered: 0,
        lookupRelationships: 0,
        masterDetailRelationships: 0,
        warnings: []
    };
    let graphExpansionSummary = {
        iterations: 0,
        graphDepth: 0,
        metadataNodes: 0,
        relationships: 0,
        newDependencies: 0,
        warnings: []
    };
    let discoveredRelationships = [];
    let discoveredReferences = [];
    // Phase 6B: retain expansion edges for Planner Compatibility (report-only).
    let discoveredEdges = [];
    let referenceSummary = {
        referencesDiscovered: 0,
        byType: {},
        blockingReferences: 0,
        deployableReferences: 0,
        warnings: []
    };
    let dependencyExplorer = {
        nodes: [],
        edges: [],
        warnings: []
    };
    let relationshipTree = [];
    let graphStatistics = {
        totalNodes: 0,
        relationships: 0,
        referenceCount: 0,
        graphDepth: 0,
        blockingReferences: 0,
        deployableReferences: 0
    };
    let deploymentCompatibility = {
        overallCompatibility: 'PASS',
        findings: [],
        summary: {
            rulesExecuted: 0,
            findings: 0,
            warnings: 0,
            blockers: 0,
            metadataChecked: 0
        }
    };
    let compatibilitySummary = deploymentCompatibility.summary;
    let compatibilityFindings = [];
    let resolvedRequiredDependencies =
        deploymentPackage.requiredDependencies || [];
    let enrichedRequiredDependencies =
        deploymentPackage.requiredDependencies || [];
    // Destination Inventory state map retained for analyzer enrichment (Step 5).
    let destinationStatesForAnalyzer = new Map();
    // Phase 9B — CustomField structural facts for future CONTRACT (unused by planner).
    let destinationShapeIndex = null;
    // Phase 9C — source CustomField structural facts for CONTRACT evaluation.
    let sourceShapeIndex = null;

    let accessTokenForDownstream = null;
    let resolvedInstanceUrl = instanceUrl;

    if (connectivityResult.deploymentValidation?.destinationConnected) {
        try {
            const tokenResult = await refreshAccessToken(refreshToken);
            accessTokenForDownstream = tokenResult.accessToken;
            resolvedInstanceUrl = tokenResult.instanceUrl || instanceUrl;
        } catch (error) {
            console.error('DEPENDENCY RESOLUTION TOKEN ERROR');
            console.error(error);
        }
    }

    // TEMP (Phase 15.3.1) — reset the PersonAccount trace for this request.
    personAccountTrace.beginPersonAccountTrace();
    // TEMP (Phase 15.3.2) — reset the PersonAccount destination query trace.
    personAccountQueryTrace.beginQueryTrace();

    try {
        const discoveryResult =
            await relationshipDiscoveryService.discoverRelationships({
                selectedMetadata: deploymentPackage.selectedMetadata,
                requiredDependencies: deploymentPackage.requiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        enrichedRequiredDependencies =
            discoveryResult.enrichedDependencies ||
            enrichedRequiredDependencies;
        relationshipDiscoverySummary =
            discoveryResult.summary || relationshipDiscoverySummary;
        graphExpansionSummary =
            discoveryResult.graphExpansionSummary || graphExpansionSummary;
        discoveredRelationships =
            discoveryResult.discoveredRelationships || [];
    } catch (error) {
        console.error('RELATIONSHIP DISCOVERY ERROR');
        console.error(error);

        relationshipDiscoverySummary = {
            metadataScanned: 0,
            filesScanned: 0,
            relationshipsDiscovered: 0,
            lookupRelationships: 0,
            masterDetailRelationships: 0,
            warnings: [
                error.message ||
                    'Relationship discovery failed; continuing with existing dependencies.'
            ]
        };
        graphExpansionSummary = {
            iterations: 0,
            graphDepth: 0,
            metadataNodes: 0,
            relationships: 0,
            newDependencies: 0,
            warnings: [
                error.message ||
                    'Relationship discovery failed; continuing with existing dependencies.'
            ]
        };
        discoveredRelationships = [];
        enrichedRequiredDependencies =
            deploymentPackage.requiredDependencies || [];
    }

    try {
        const referenceResult =
            await referenceDiscoveryService.discoverReferences({
                selectedMetadata: deploymentPackage.selectedMetadata,
                discoveredRelationships,
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        discoveredReferences = referenceResult.discoveredReferences || [];
        referenceSummary =
            referenceResult.referenceSummary || referenceSummary;
    } catch (error) {
        console.error('METADATA REFERENCE DISCOVERY ERROR');
        console.error(error);

        discoveredReferences = [];
        referenceSummary = {
            referencesDiscovered: 0,
            byType: {},
            blockingReferences: 0,
            deployableReferences: 0,
            warnings: [
                error.message ||
                    'Reference discovery failed; continuing without references.'
            ]
        };
    }

    try {
        const expansionResult = await graphExpansionService.expandMetadataGraph(
            {
                selectedMetadata: deploymentPackage.selectedMetadata,
                discoveredRelationships,
                discoveredReferences,
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            }
        );

        const expansionReferences =
            expansionResult.discoveredReferences || [];
        const expansionDependencies =
            expansionResult.discoveredDependencies || [];
        discoveredEdges = Array.isArray(expansionResult.discoveredEdges)
            ? expansionResult.discoveredEdges
            : [];

        if (expansionReferences.length) {
            const referenceKeys = new Set(
                discoveredReferences.map(
                    (item) =>
                        item.id ||
                        `${item.metadataType || item.type}:${item.name}`
                )
            );

            for (const reference of expansionReferences) {
                const key =
                    reference.id ||
                    `${reference.metadataType || reference.type}:${reference.name}`;

                if (referenceKeys.has(key)) {
                    continue;
                }

                referenceKeys.add(key);
                discoveredReferences.push(reference);
            }

            referenceSummary = {
                ...referenceSummary,
                referencesDiscovered: discoveredReferences.length,
                blockingReferences: discoveredReferences.filter(
                    (item) => item.blocking
                ).length,
                deployableReferences: discoveredReferences.filter(
                    (item) => item.deployable
                ).length,
                warnings: [
                    ...(referenceSummary.warnings || []),
                    ...(expansionResult.warnings || [])
                ]
            };
        }

        if (expansionDependencies.length) {
            const dependencyKeys = new Set(
                (enrichedRequiredDependencies || []).map(
                    (item) =>
                        `${item.type || item.metadataType}:${item.name}`
                )
            );

            for (const dependency of expansionDependencies) {
                const key = `${dependency.type || dependency.metadataType}:${dependency.name}`;

                if (dependencyKeys.has(key)) {
                    continue;
                }

                dependencyKeys.add(key);

                enrichedRequiredDependencies.push(dependency);
            }
        }

        if (expansionResult.summary) {
            graphExpansionSummary = {
                ...graphExpansionSummary,
                ...expansionResult.summary,
                warnings: [
                    ...(graphExpansionSummary.warnings || []),
                    ...(expansionResult.summary.warnings || [])
                ]
            };
        }
    } catch (error) {
        console.error('METADATA GRAPH EXPANSION ERROR');
        console.error(error);

        discoveredEdges = [];
        graphExpansionSummary = {
            ...graphExpansionSummary,
            warnings: [
                ...(graphExpansionSummary.warnings || []),
                error.message ||
                    'Metadata graph expansion failed; continuing with existing discoveries.'
            ]
        };
    }

    let artifactEnrichedSelectedMetadata =
        deploymentPackage.selectedMetadata || [];
    let artifactResolutionSummary = {
        nodesResolved: 0,
        artifactsFound: 0,
        artifactsMissing: 0,
        warnings: []
    };

    try {
        const artifactResult =
            await artifactResolutionService.resolveRepositoryArtifacts({
                selectedMetadata: deploymentPackage.selectedMetadata,
                discoveredRelationships,
                discoveredReferences,
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        artifactEnrichedSelectedMetadata =
            artifactResult.selectedMetadata ||
            artifactEnrichedSelectedMetadata;
        discoveredRelationships =
            artifactResult.discoveredRelationships || discoveredRelationships;
        discoveredReferences =
            artifactResult.discoveredReferences || discoveredReferences;
        enrichedRequiredDependencies =
            artifactResult.enrichedDependencies ||
            enrichedRequiredDependencies;
        artifactResolutionSummary =
            artifactResult.summary || artifactResolutionSummary;
    } catch (error) {
        console.error('REPOSITORY ARTIFACT RESOLUTION ERROR');
        console.error(error);

        artifactResolutionSummary = {
            nodesResolved: 0,
            artifactsFound: 0,
            artifactsMissing: 0,
            warnings: [
                error.message ||
                    'Repository artifact resolution failed; continuing without artifact paths.'
            ]
        };
    }

    const closureInventoryCandidates = [];

    try {
        const formulaClosureResult =
            await discoverStructuralFormulaRelatedFieldClosure({
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        if (formulaClosureResult?.closureCandidates?.length) {
            closureInventoryCandidates.push(
                ...formulaClosureResult.closureCandidates
            );
        }

        if (formulaClosureResult?.dependencies?.length) {
            enrichedRequiredDependencies = mergeUniqueDependencies(
                enrichedRequiredDependencies,
                formulaClosureResult.dependencies
            );
        }

        if (formulaClosureResult?.warnings?.length) {
            graphExpansionSummary = {
                ...graphExpansionSummary,
                warnings: [
                    ...(graphExpansionSummary.warnings || []),
                    ...formulaClosureResult.warnings
                ]
            };
        }
    } catch (formulaClosureError) {
        console.error('STRUCTURAL FORMULA RELATED FIELD CLOSURE ERROR');
        console.error(formulaClosureError);
        graphExpansionSummary = {
            ...graphExpansionSummary,
            warnings: [
                ...(graphExpansionSummary.warnings || []),
                formulaClosureError.message ||
                    'Structural formula related field closure failed; continuing without formula prerequisites.'
            ]
        };
    }

    try {
        const lwcClosureResult =
            await discoverStructuralActionOverrideComponentClosure({
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        if (lwcClosureResult?.closureCandidates?.length) {
            closureInventoryCandidates.push(
                ...lwcClosureResult.closureCandidates
            );
        }

        if (lwcClosureResult?.dependencies?.length) {
            enrichedRequiredDependencies = mergeUniqueDependencies(
                enrichedRequiredDependencies,
                lwcClosureResult.dependencies
            );
        }

        if (lwcClosureResult?.warnings?.length) {
            graphExpansionSummary = {
                ...graphExpansionSummary,
                warnings: [
                    ...(graphExpansionSummary.warnings || []),
                    ...lwcClosureResult.warnings
                ]
            };
        }
    } catch (lwcClosureError) {
        console.error('STRUCTURAL ACTION OVERRIDE COMPONENT CLOSURE ERROR');
        console.error(lwcClosureError);
        graphExpansionSummary = {
            ...graphExpansionSummary,
            warnings: [
                ...(graphExpansionSummary.warnings || []),
                lwcClosureError.message ||
                    'Structural action override component closure failed; continuing without LWC/Apex prerequisites.'
            ]
        };
    }

    try {
        const relatedListClosureResult =
            await discoverStructuralActionOverrideRelatedListClosure({
                enrichedDependencies: enrichedRequiredDependencies,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });

        if (relatedListClosureResult?.closureCandidates?.length) {
            closureInventoryCandidates.push(
                ...relatedListClosureResult.closureCandidates
            );
        }

        if (relatedListClosureResult?.dependencies?.length) {
            enrichedRequiredDependencies = mergeUniqueDependencies(
                enrichedRequiredDependencies,
                relatedListClosureResult.dependencies
            );
        }

        if (relatedListClosureResult?.warnings?.length) {
            graphExpansionSummary = {
                ...graphExpansionSummary,
                warnings: [
                    ...(graphExpansionSummary.warnings || []),
                    ...relatedListClosureResult.warnings
                ]
            };
        }
    } catch (relatedListClosureError) {
        console.error('STRUCTURAL ACTION OVERRIDE RELATED LIST CLOSURE ERROR');
        console.error(relatedListClosureError);
        graphExpansionSummary = {
            ...graphExpansionSummary,
            warnings: [
                ...(graphExpansionSummary.warnings || []),
                relatedListClosureError.message ||
                    'Structural action override related list closure failed; continuing without related-list prerequisites.'
            ]
        };
    }

    try {
        // Phase 3D — Destination Inventory feeds Dependency Resolution.
        // Inventory Map → toDestinationStateMap → context.destinationStates.
        let destinationStates = new Map();
        let destinationStateWarnings = [];
        let inventoryItems = [];

        try {
            inventoryItems = collectDestinationInventoryItems({
                selectedMetadata: artifactEnrichedSelectedMetadata,
                requiredDependencies: enrichedRequiredDependencies,
                discoveredReferences,
                closureCandidates: closureInventoryCandidates
            });

            const inventoryResult = await buildDestinationInventory({
                items: inventoryItems,
                accessToken: accessTokenForDownstream,
                instanceUrl: resolvedInstanceUrl
            });

            destinationStates = toDestinationStateMap(
                inventoryResult.inventory
            );
            destinationStateWarnings = Array.isArray(
                inventoryResult.summary?.warnings
            )
                ? inventoryResult.summary.warnings
                : [];
        } catch (inventoryError) {
            console.error('DESTINATION INVENTORY BUILDER ERROR');
            console.error(inventoryError);
            destinationStates = new Map();
            destinationStateWarnings = [
                inventoryError.message ||
                    'Destination inventory failed; continuing with UNKNOWN destination states.'
            ];
        }

        // Phase 9B — Destination Shape (CustomField structural facts only).
        // Does not feed planner / authorization / CONTRACT evaluation yet.
        try {
            destinationShapeIndex = await buildDestinationShapeIndex({
                items: inventoryItems,
                accessToken: accessTokenForDownstream,
                instanceUrl: resolvedInstanceUrl
            });
        } catch (shapeError) {
            console.error('DESTINATION SHAPE BUILDER ERROR');
            console.error(shapeError);
            destinationShapeIndex = {
                shapes: new Map(),
                summary: {
                    requested: 0,
                    resolved: 0,
                    missing: 0,
                    unknown: 0,
                    unsupported: 0,
                    objectsDescribed: 0,
                    warnings: [
                        shapeError.message ||
                            'Destination shape build failed; continuing without shape facts.'
                    ]
                }
            };
        }

        // Phase 9C — source CustomField shapes (repo XML). No destination describe.
        try {
            sourceShapeIndex = await buildSourceCustomFieldShapeIndexFromRepo({
                items: inventoryItems,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch
            });
        } catch (sourceShapeError) {
            console.error('SOURCE CUSTOM FIELD SHAPE BUILDER ERROR');
            console.error(sourceShapeError);
            sourceShapeIndex = new Map();
        }

        // Retain for Planner Compatibility Analyzer enrichment (Step 5).
        // Does not mutate planner inputs; analyzer receives enriched copies only.
        destinationStatesForAnalyzer = destinationStates;

        const resolutionResult =
            await dependencyResolutionService.resolveDependencies({
                requiredDependencies: enrichedRequiredDependencies,
                discoveredReferences,
                selectedMetadata: artifactEnrichedSelectedMetadata,
                accessToken: accessTokenForDownstream,
                instanceUrl: resolvedInstanceUrl,
                destinationStates,
                destinationStateWarnings
            });

        resolvedRequiredDependencies =
            resolutionResult.resolvedDependencies ||
            resolvedRequiredDependencies;
        dependencyResolutionSummary =
            resolutionResult.summary || dependencyResolutionSummary;
    } catch (error) {
        console.error('DEPENDENCY RESOLUTION ERROR');
        console.error(error);

        dependencyResolutionSummary = {
            analyzed: 0,
            deploy: 0,
            reference: 0,
            skip: 0,
            block: 0,
            warnings: [
                error.message ||
                    'Dependency resolution failed; using original dependencies.'
            ]
        };
        resolvedRequiredDependencies = enrichedRequiredDependencies;
    }

    // Phase 1 — Planner Compatibility Analyzer (report-only).
    // Phase 3D Step 5 — enrich analyzer inputs from Destination Inventory.
    // Phase 6F — EXISTENCE for planner first; graphSafe synced after effective package.
    let plannerCompatibilityReport = null;
    let graphTruncatedForCompatibility = false;

    try {
        const analyzerSelectedMetadata =
            enrichAnalyzerItemsWithDestinationState(
                artifactEnrichedSelectedMetadata,
                destinationStatesForAnalyzer
            );
        const analyzerResolvedDependencies =
            enrichAnalyzerItemsWithDestinationState(
                resolvedRequiredDependencies,
                destinationStatesForAnalyzer
            );

        graphTruncatedForCompatibility = [
            ...(graphExpansionSummary.warnings || []),
            ...(relationshipDiscoverySummary.warnings || [])
        ].some((warning) =>
            /maximum depth|truncated|incomplete/i.test(String(warning || ''))
        );

        plannerCompatibilityReport =
            deploymentPlannerCompatibilityAnalyzerService.analyzePlannerCompatibility(
                {
                    selectedMetadata: analyzerSelectedMetadata,
                    resolvedDependencies: analyzerResolvedDependencies,
                    // Graph evaluation deferred until post-planner package (Phase 6F).
                    includeGraphEvaluation: false,
                    graphTruncated: graphTruncatedForCompatibility,
                    // Phase 9C — CONTRACT facts (CustomField); not trusted yet.
                    destinationShapeIndex,
                    sourceShapeIndex
                }
            );
    } catch (error) {
        console.error('PLANNER COMPATIBILITY ANALYZER ERROR');
        console.error(error);
        plannerCompatibilityReport = null;
    }

    // Apply Deployment Planner overrides AFTER Dependency Resolution and
    // BEFORE Compatibility so Compatibility validates the committed plan.
    // Applies to both selectedMetadata and requiredDependencies decisions.
    try {
        const plannerResult = deploymentPlannerService.applyPlannerOverrides({
            selectedMetadata: artifactEnrichedSelectedMetadata,
            resolvedDependencies: resolvedRequiredDependencies,
            deploymentSelections: reservedDeploymentSelections,
            // Phase 2A: wired into planner; intentionally unused for decisions.
            plannerCompatibilityReport
        });

        artifactEnrichedSelectedMetadata =
            plannerResult.selectedMetadata ||
            artifactEnrichedSelectedMetadata;
        resolvedRequiredDependencies =
            plannerResult.resolvedDependencies ||
            resolvedRequiredDependencies;
    } catch (error) {
        console.error('DEPLOYMENT PLANNER ERROR');
        console.error(error);
        // Keep resolved decisions unchanged if planner application fails.
    }

    let parentObjectRelationshipIndex = new Map();

    try {
        parentObjectRelationshipIndex =
            await buildFlexiPageParentObjectRelationshipIndex({
                discoveredReferences,
                accessToken: accessTokenForDownstream,
                instanceUrl: resolvedInstanceUrl
            });
    } catch (parentRelationshipIndexError) {
        console.error('FLEXIPAGE PARENT RELATIONSHIP INDEX ERROR');
        console.error(parentRelationshipIndexError);
        parentObjectRelationshipIndex = new Map();
    }

    try {
        deploymentCompatibility =
            deploymentCompatibilityAnalyzerService.analyzeDeploymentCompatibility(
                {
                    selectedMetadata: artifactEnrichedSelectedMetadata,
                    discoveredRelationships,
                    discoveredReferences,
                    resolvedDependencies: enrichAnalyzerItemsWithDestinationState(
                        resolvedRequiredDependencies,
                        destinationStatesForAnalyzer
                    ),
                    destinationStates: destinationStatesForAnalyzer,
                    parentObjectRelationshipIndex
                }
            );
        compatibilitySummary =
            deploymentCompatibility.summary || compatibilitySummary;
        compatibilityFindings = deploymentCompatibility.findings || [];
    } catch (error) {
        console.error('DEPLOYMENT COMPATIBILITY ANALYZER ERROR');
        console.error(error);

        deploymentCompatibility = {
            overallCompatibility: 'WARNING',
            findings: [],
            summary: {
                rulesExecuted: 0,
                findings: 0,
                warnings: 1,
                blockers: 0,
                metadataChecked: 0
            }
        };
        compatibilitySummary = deploymentCompatibility.summary;
        compatibilityFindings = [
            {
                id: 'analyzer:ERROR',
                metadataName: null,
                metadataType: null,
                ruleId: 'analyzer',
                severity: 'WARNING',
                status: 'WARNING',
                reason:
                    error.message ||
                    'Deployment compatibility analysis failed.',
                requiredBy: null,
                recommendedAction: 'Review analyzer logs and retry analysis.',
                blocking: false,
                source: 'DeploymentCompatibilityAnalyzer'
            }
        ];
    }

    try {
        const explorerResult =
            dependencyExplorerService.buildDependencyExplorer({
                selectedMetadata: artifactEnrichedSelectedMetadata,
                discoveredRelationships,
                discoveredReferences,
                resolvedDependencies: resolvedRequiredDependencies,
                referenceSummary
            });

        dependencyExplorer =
            explorerResult.dependencyExplorer || dependencyExplorer;
        relationshipTree = explorerResult.relationshipTree || [];
        referenceSummary =
            explorerResult.referenceSummary || referenceSummary;
        graphStatistics = explorerResult.graphStatistics || graphStatistics;
    } catch (error) {
        console.error('DEPENDENCY EXPLORER ERROR');
        console.error(error);
        dependencyExplorer = {
            nodes: [],
            edges: [],
            warnings: [
                error.message || 'Dependency explorer failed.'
            ]
        };
    }

    const deploymentPackageWithResolvedDependencies = {
        ...deploymentPackage,
        selectedMetadata: artifactEnrichedSelectedMetadata,
        requiredDependencies: resolvedRequiredDependencies
    };

    const flowDeploymentSelectionValidation = validateFlowDeploymentSelections(
        deploymentPackageWithResolvedDependencies.selectedMetadata
    );
    const flowDeploymentSelectionBlocked = flowDeploymentSelectionValidation.ok
        ? null
        : flowDeploymentSelectionValidation;

    let generatedDeploymentPackage =
        deploymentPackageService.generateDeploymentPackage(
            deploymentPackageWithResolvedDependencies
        );

    // TEMP (Phase 15.3.1) — PersonAccount trace step 5.
    personAccountTrace.logPackageStep({
        generatedDeploymentPackage,
        resolvedDependencies: resolvedRequiredDependencies
    });

    // Report-only: explain WHY members exist in the generated package.
    // Must not influence package, validation, planner, manifest, workspace, or deploy.
    const deploymentPackageProvenance =
        deploymentPackageProvenanceService.buildDeploymentPackageProvenance({
            generatedDeploymentPackage,
            selectedMetadata: artifactEnrichedSelectedMetadata,
            discoveredRelationships,
            discoveredReferences,
            resolvedDependencies: resolvedRequiredDependencies
        });

    // Phase 6F — synchronize graphSafe to the effective generated package.
    // Does not re-run planner; preserves analysisLevel / canSkip from pre-planner report.
    try {
        if (plannerCompatibilityReport) {
            const analyzerSelectedMetadata =
                enrichAnalyzerItemsWithDestinationState(
                    artifactEnrichedSelectedMetadata,
                    destinationStatesForAnalyzer
                );
            const analyzerResolvedDependencies =
                enrichAnalyzerItemsWithDestinationState(
                    resolvedRequiredDependencies,
                    destinationStatesForAnalyzer
                );

            plannerCompatibilityReport =
                deploymentPlannerCompatibilityAnalyzerService.synchronizePlannerCompatibilityGraph(
                    plannerCompatibilityReport,
                    {
                        selectedMetadata: analyzerSelectedMetadata,
                        resolvedDependencies: analyzerResolvedDependencies,
                        discoveredRelationships,
                        discoveredReferences,
                        discoveredEdges,
                        graphTruncated: graphTruncatedForCompatibility,
                        generatedDeploymentPackage,
                        destinationShapeIndex,
                        sourceShapeIndex
                    }
                );

            // Phase 8B — CustomObject GRAPH trust shadow (report-only).
            // Does not change TRUST_POLICY, planner decisions, or package.
            plannerCompatibilityReport = attachCustomObjectGraphTrustShadow(
                plannerCompatibilityReport
            );

            // Phase 9D — CustomField CONTRACT trust shadow (report-only).
            plannerCompatibilityReport = attachCustomFieldContractTrustShadow(
                plannerCompatibilityReport
            );
        }
    } catch (error) {
        console.error('PLANNER COMPATIBILITY GRAPH SYNC ERROR');
        console.error(error);
    }

    let dependencyValidation;

    if (connectivityResult.deploymentValidation?.destinationConnected) {
        if (!accessTokenForDownstream) {
            dependencyValidation = {
                overallStatus: 'BLOCKED',
                results: [],
                message:
                    'Unable to validate dependencies in destination org.'
            };
        } else {
            try {
                // Reporting only: validate the same inventory the deploy package uses.
                // Phase 3D Step 6 — existsInDestination from Destination Inventory (no re-query).
                dependencyValidation =
                    await dependencyValidationService.validateDependencies({
                        accessToken: accessTokenForDownstream,
                        instanceUrl: resolvedInstanceUrl,
                        deploymentPackage:
                            deploymentPackageWithResolvedDependencies,
                        generatedDeploymentPackage,
                        destinationStates: destinationStatesForAnalyzer
                    });
            } catch (error) {
                console.error('DEPENDENCY VALIDATION ERROR');
                console.error(error);

                dependencyValidation = {
                    overallStatus: 'BLOCKED',
                    results: [],
                    message:
                        error.message ||
                        'Unable to validate dependencies in destination org.'
                };
            }
        }
    } else {
        dependencyValidation = {
            overallStatus: 'BLOCKED',
            results: [],
            message:
                'Destination org not connected. Dependency validation skipped.'
        };
    }

    if (
        dependencyResolutionSummary.block > 0 &&
        dependencyValidation?.overallStatus !== 'BLOCKED'
    ) {
        dependencyValidation = {
            ...dependencyValidation,
            overallStatus: 'BLOCKED',
            message:
                dependencyValidation?.message ||
                'Dependency resolution blocked one or more dependencies.'
        };
    }

    // Deployment API Version Policy — before manifest generation only.
    let deploymentApiVersionPolicy = null;
    let packageSourceReadFile = null;
    let repositorySnapshotMetadata = null;
    deploymentPackage.sourceApiVersion = null;

    try {
        let destinationMaxApiVersion = null;

        if (accessTokenForDownstream && resolvedInstanceUrl) {
            try {
                destinationMaxApiVersion = await getLatestApiVersion(
                    resolvedInstanceUrl,
                    accessTokenForDownstream
                );
            } catch (versionError) {
                console.error('DESTINATION MAX API VERSION ERROR');
                console.error(versionError);
            }
        }

        try {
            packageSourceReadFile =
                await deploymentWorkspaceService.createRepositoryFileReader(
                    deploymentPackage.repoUrl,
                    deploymentPackage.sourceBranch || deploymentPackage.branch
                );
        } catch (readerError) {
            console.error('API VERSION POLICY FILE READER ERROR');
            console.error(readerError);
        }

        repositorySnapshotMetadata =
            await repositorySnapshotMetadataService.readRepositorySnapshotMetadata(
                {
                    readFile: packageSourceReadFile
                }
            );
        deploymentPackage.sourceApiVersion =
            repositorySnapshotMetadata?.sourceMetadataApiVersion || null;

        deploymentApiVersionPolicy =
            await resolveDeploymentApiVersionPolicyAsync({
                selectedMetadata: [
                    ...(deploymentPackage.selectedMetadata || []),
                    ...(generatedDeploymentPackage.metadata || []),
                    ...(generatedDeploymentPackage.dependencies || [])
                ],
                workspaceMetadata: generatedDeploymentPackage.metadata || [],
                destinationMaxApiVersion,
                readFile: packageSourceReadFile
            });

        // Expose to planner compatibility report without redesigning trust.
        if (plannerCompatibilityReport?.plannerCompatibility) {
            plannerCompatibilityReport.plannerCompatibility.deploymentApiVersionPolicy =
                deploymentApiVersionPolicy;
        }
    } catch (policyError) {
        console.error('DEPLOYMENT API VERSION POLICY ERROR');
        console.error(policyError);
        deploymentApiVersionPolicy = {
            deploymentApiVersion: DEFAULT_API_VERSION,
            policy: 'HIGHEST_REQUIRED',
            compatible: true,
            reason: null,
            warnings: [
                policyError.message ||
                    'API version policy failed; falling back to DEFAULT_API_VERSION.'
            ]
        };
    }

    // TEMP (Phase 13.7) — remove after repository snapshot verification.
    console.log('====================================================');
    console.log('REPOSITORY SNAPSHOT METADATA');
    console.log('====================================================');
    console.log('');
    console.log(
        'Snapshot Found:',
        repositorySnapshotMetadata ? 'YES' : 'NO'
    );
    console.log('');
    console.log(
        'Source Org:',
        repositorySnapshotMetadata?.sourceOrgId || '(unknown)'
    );
    console.log('');
    console.log(
        'Source Metadata API:',
        repositorySnapshotMetadata?.sourceMetadataApiVersion || '(unknown)'
    );
    console.log('');
    console.log(
        'Loaded Into Deployment Package:',
        deploymentPackage?.sourceApiVersion ? 'YES' : 'NO'
    );
    console.log('');
    console.log('====================================================');

    // Phase 13.3/13.4 — negotiate and safely adopt the deployment API.
    const deploymentApiNegotiation =
        deploymentApiNegotiationService.negotiateDeploymentApiVersionsSafe({
            sourceApiVersion: deploymentPackage?.sourceApiVersion || null,
            destinationApiVersion:
                deploymentApiVersionPolicy?.destinationMaxApiVersion || null,
            currentDeploymentApiVersion:
                deploymentApiVersionPolicy?.deploymentApiVersion ||
                DEFAULT_API_VERSION,
            deploymentPackage,
            embeddedApiVersions:
                deploymentApiVersionPolicy?.embeddedApiVersions || []
        });

    // TEMP (Phase 13.7) — remove after negotiation input verification.
    console.log('====================================================');
    console.log('NEGOTIATION INPUT');
    console.log('====================================================');
    console.log('');
    console.log(
        'Source API:',
        deploymentApiNegotiation?.sourceApiVersion || '(unknown)'
    );
    console.log('');
    console.log(
        'Destination API:',
        deploymentApiNegotiation?.destinationApiVersion || '(unknown)'
    );
    console.log('');
    console.log(
        'Negotiated API:',
        deploymentApiNegotiation?.negotiatedApiVersion || '(unknown)'
    );
    console.log('');
    console.log('====================================================');

    const deploymentApiVersion =
        deploymentApiNegotiationService.resolveDeploymentApiVersion({
            deploymentApiNegotiation,
            currentDeploymentApiVersion:
                deploymentApiVersionPolicy?.deploymentApiVersion ||
                DEFAULT_API_VERSION
        }) || DEFAULT_API_VERSION;
    deploymentApiNegotiation.deploymentApiVersion = deploymentApiVersion;

    // Compatibility logic is unchanged; only its API-version source advances
    // to the effective mutually supported version.
    const compatibilityApiVersionPolicy = {
        ...deploymentApiVersionPolicy,
        deploymentApiVersion:
            deploymentApiNegotiation?.effectiveCompatibilityApiVersion ||
            deploymentApiVersion
    };

    // TEMP (Phase 13.5) — adoption trace stage 1.
    metadataApiAdoptionTrace.beginAdoptionTrace();
    metadataApiAdoptionTrace.logNegotiationStage({
        currentDeploymentApiVersion:
            deploymentApiNegotiation?.currentDeploymentApiVersion,
        sourceApiVersion: deploymentApiNegotiation?.sourceApiVersion,
        destinationApiVersion: deploymentApiNegotiation?.destinationApiVersion,
        negotiatedApiVersion: deploymentApiNegotiation?.negotiatedApiVersion,
        effectiveCompatibilityApiVersion:
            deploymentApiNegotiation?.effectiveCompatibilityApiVersion,
        negotiationStatus: deploymentApiNegotiation?.negotiationStatus,
        adoptedDeploymentApiVersion: deploymentApiVersion
    });

    const deploymentReadiness =
        deploymentReadinessService.evaluateDeploymentReadiness({
            deploymentValidation: connectivityResult.deploymentValidation,
            metadataValidation,
            dependencyValidation,
            deploymentApiVersionPolicy
        });

    if (flowDeploymentSelectionBlocked) {
        deploymentReadiness.canDeploy = false;
        deploymentReadiness.overallStatus = 'BLOCKED';
        deploymentReadiness.blockingIssues = [
            ...(Array.isArray(deploymentReadiness.blockingIssues)
                ? deploymentReadiness.blockingIssues
                : []),
            flowDeploymentSelectionBlocked.message
        ];
        deploymentReadiness.flowDeploymentSelection =
            flowDeploymentSelectionBlocked;
    }

    // Phase 10.9 — static pre-deploy risk report only.
    // Never mutates package, never changes canDeploy / execution gates.
    let deploymentReadinessAnalysis =
        deploymentReadinessAnalysisService.buildEmptyAnalysis(
            'Readiness analysis not evaluated.'
        );

    try {
        deploymentReadinessAnalysis =
            await deploymentReadinessAnalysisService.analyzeDeploymentReadiness({
                generatedDeploymentPackage,
                discoveredReferences,
                deploymentApiVersionPolicy,
                readFile: packageSourceReadFile,
                repoFiles: [
                    ...(generatedDeploymentPackage?.metadata || []),
                    ...(generatedDeploymentPackage?.dependencies || [])
                ]
                    .map((item) => item?.filePath)
                    .filter(Boolean)
            });
    } catch (analysisError) {
        console.error('DEPLOYMENT READINESS ANALYSIS ERROR');
        console.error(analysisError);
        deploymentReadinessAnalysis =
            deploymentReadinessAnalysisService.buildEmptyAnalysis(
                analysisError.message ||
                    'Deployment readiness analysis failed.'
            );
        deploymentReadinessAnalysis.overallStatus = 'WARNING';
        deploymentReadinessAnalysis.recommendations = [
            'Static deployment readiness analysis could not complete; review deploy diagnostics if failures occur.'
        ];
    }

    // Additive nest only — gate fields (overallStatus/canDeploy) unchanged.
    deploymentReadiness.staticAnalysis = deploymentReadinessAnalysis;
    deploymentReadiness.rollupSummaryValidation =
        deploymentReadinessAnalysis.rollupSummaryValidation || {
            overallStatus: 'PASS',
            validatedCount: 0,
            blockingCount: 0,
            issues: []
        };

    // Phase 10.23 — Formula Compatibility Validator (warnings only).
    // Does not fail validation or change package / planner / deploy gates.
    let formulaCompatibility = {
        overallStatus: 'PASS',
        warnings: [],
        summary: {
            analyzed: 0,
            warningCount: 0,
            reason: null
        }
    };

    try {
        const existingFindings = [
            ...(Array.isArray(compatibilityFindings)
                ? compatibilityFindings
                : []),
            ...(Array.isArray(metadataValidation?.findings)
                ? metadataValidation.findings
                : []),
            ...(Array.isArray(metadataValidation?.warnings)
                ? metadataValidation.warnings
                : []),
            ...(Array.isArray(deploymentReadinessAnalysis?.findings)
                ? deploymentReadinessAnalysis.findings
                : [])
        ];

        formulaCompatibility =
            await formulaCompatibilityService.analyzeFormulaCompatibility({
                generatedDeploymentPackage,
                readFile: packageSourceReadFile,
                existingFindings,
                destinationStates: destinationStatesForAnalyzer
            });
    } catch (formulaCompatibilityError) {
        console.error('FORMULA COMPATIBILITY VALIDATION ERROR');
        console.error(formulaCompatibilityError);
        formulaCompatibility = {
            overallStatus: 'WARNING',
            warnings: [
                {
                    metadataName: null,
                    metadataType: 'CustomField',
                    severity: 'WARNING',
                    category: 'FORMULA_CONVERSION',
                    message:
                        formulaCompatibilityError.message ||
                        'Formula compatibility validation failed.'
                }
            ],
            summary: {
                analyzed: 0,
                warningCount: 1,
                reason:
                    formulaCompatibilityError.message ||
                    'Formula compatibility validation failed.'
            }
        };
    }

    // Phase 13.1/13.2 — PermissionSet compatibility diagnostics feed the
    // existing compatibility planner. Analysis is fail-safe and read-only.
    const permissionSetCompatibility =
        await deploymentPermissionSetCompatibilityService.analyzePermissionSetCompatibilitySafe(
            {
                generatedDeploymentPackage,
                deploymentApiVersionPolicy: compatibilityApiVersionPolicy,
                readFile: packageSourceReadFile
            }
        );

    // Phase 10.24 — Deployment Compatibility Planner (warnings only).
    // Distinct from dependency validation. Does not change deploy behavior.
    let deploymentCompatibilityPlan = {
        overallStatus: 'PASS',
        compatibilityWarnings: [],
        summary: {
            warningCount: 0,
            reason: null
        }
    };

    try {
        const compatibilityPlanFindings = [
            ...(Array.isArray(compatibilityFindings)
                ? compatibilityFindings
                : []),
            ...(Array.isArray(metadataValidation?.findings)
                ? metadataValidation.findings
                : []),
            ...(Array.isArray(metadataValidation?.warnings)
                ? metadataValidation.warnings
                : []),
            ...(Array.isArray(deploymentReadinessAnalysis?.findings)
                ? deploymentReadinessAnalysis.findings
                : []),
            ...(Array.isArray(formulaCompatibility?.warnings)
                ? formulaCompatibility.warnings
                : [])
        ];

        // TEMP (Phase 13.5) — adoption trace stage 2.
        metadataApiAdoptionTrace.logPlannerInputStage({
            plannerApiVersion:
                compatibilityApiVersionPolicy?.deploymentApiVersion,
            effectiveCompatibilityApiVersion:
                deploymentApiNegotiation?.effectiveCompatibilityApiVersion,
            negotiatedApiVersion:
                deploymentApiNegotiation?.negotiatedApiVersion
        });

        deploymentCompatibilityPlan =
            await deploymentCompatibilityPlanService.analyzeDeploymentCompatibilityPlan(
                {
                    generatedDeploymentPackage,
                    formulaCompatibility,
                    permissionSetCompatibility,
                    existingFindings: compatibilityPlanFindings,
                    deploymentApiVersionPolicy:
                        compatibilityApiVersionPolicy,
                    readFile: packageSourceReadFile,
                    destinationStates: destinationStatesForAnalyzer,
                    sourceShapeIndex,
                    destinationShapeIndex
                }
            );
    } catch (compatibilityPlanError) {
        console.error('DEPLOYMENT COMPATIBILITY PLAN ERROR');
        console.error(compatibilityPlanError);
        deploymentCompatibilityPlan = {
            overallStatus: 'WARNING',
            compatibilityWarnings: [
                {
                    metadataName: null,
                    metadataType: null,
                    category: 'FORMULA_COMPILATION',
                    severity: 'WARNING',
                    message:
                        compatibilityPlanError.message ||
                        'Deployment compatibility planning failed.',
                    recommendation:
                        'Review destination compatibility manually before deploy.'
                }
            ],
            summary: {
                warningCount: 1,
                reason:
                    compatibilityPlanError.message ||
                    'Deployment compatibility planning failed.'
            }
        };
    }

    // Phase 11.1 — Compatibility Package Filter (AUTO EXCLUDE).
    // Removes only incompatible package members; does not block deployment.
    let compatibilityPackageFilter = {
        excludedComponents: [],
        compatibilitySummary: {
            totalExcluded: 0,
            totalRemaining: 0,
            excludedByCategory: {}
        }
    };
    let shapeFormulaExclusionPolicy = {
        enabled: autoExcludeShapeFormulaConflicts,
        applied: false,
        revertedDueToBlockingDependencies: false,
        suppressedExclusions: [],
        blockedDependents: [],
        residualDiscoveryRiskNote: null
    };
    let packageComponentCountBeforeFilter = 0;
    let packageComponentCountAfterFilter = 0;
    let compatibilityFilterError = false;

    try {
        const filterResult = applyCompatibilityPackageFilterWithShapePolicy({
            generatedDeploymentPackage,
            deploymentCompatibilityPlan,
            autoExcludeShapeFormulaConflicts,
            destinationShapeIndex,
            resolvedDependencies: resolvedRequiredDependencies,
            discoveredRelationships,
            discoveredReferences,
            dependencyExplorer
        });

        generatedDeploymentPackage = filterResult.deploymentPackage;
        packageComponentCountBeforeFilter =
            filterResult.packageComponentCountBeforeFilter;
        packageComponentCountAfterFilter =
            filterResult.packageComponentCountAfterFilter;
        shapeFormulaExclusionPolicy =
            filterResult.shapeFormulaExclusionPolicy;
        compatibilityPackageFilter = {
            excludedComponents: filterResult.excludedComponents || [],
            compatibilitySummary: filterResult.compatibilitySummary || {
                totalExcluded: 0,
                totalRemaining: 0,
                excludedByCategory: {}
            }
        };
    } catch (compatibilityFilterErrorCaught) {
        compatibilityFilterError = true;
        console.error('COMPATIBILITY PACKAGE FILTER ERROR');
        console.error(compatibilityFilterErrorCaught);
        // Fail-open: keep unfiltered package so deployment behavior is unchanged.
        packageComponentCountBeforeFilter =
            (generatedDeploymentPackage?.metadata || []).length +
            (generatedDeploymentPackage?.dependencies || []).length;
        packageComponentCountAfterFilter = packageComponentCountBeforeFilter;
        compatibilityPackageFilter = {
            excludedComponents: [],
            compatibilitySummary: {
                totalExcluded: 0,
                totalRemaining: packageComponentCountBeforeFilter,
                excludedByCategory: {}
            }
        };
    }

    // Phase 11.2 — Compatibility Dependency Impact Analysis (report-only).
    // Does not modify package, workspace, manifest, or CLI.
    let deploymentCompatibilityImpact = {
        blockingComponents: [],
        blockingSummary: {
            totalBlocking: 0,
            blockingByMetadataType: {},
            blockingByCategory: {}
        }
    };

    try {
        deploymentCompatibilityImpact =
            deploymentCompatibilityImpactService.analyze({
                filteredDeploymentPackage: generatedDeploymentPackage,
                excludedComponents:
                    compatibilityPackageFilter?.excludedComponents || [],
                resolvedDependencies: resolvedRequiredDependencies,
                discoveredRelationships,
                discoveredReferences,
                dependencyExplorer
            });
    } catch (compatibilityImpactError) {
        console.error('COMPATIBILITY IMPACT ANALYSIS ERROR');
        console.error(compatibilityImpactError);
        deploymentCompatibilityImpact = {
            blockingComponents: [],
            blockingSummary: {
                totalBlocking: 0,
                blockingByMetadataType: {},
                blockingByCategory: {}
            }
        };
    }

    const analyzerBlockingComponents =
        deploymentCompatibilityPlanService.buildBlockingComponentsFromCompatibilityFindings(
            compatibilityFindings
        );

    const compatibilityBlockingComponents =
        deploymentCompatibilityPlanService.mergeCompatibilityBlockingComponents(
            deploymentCompatibilityImpact?.blockingComponents || [],
            deploymentCompatibilityPlan?.blockingComponents || [],
            analyzerBlockingComponents
        );
    const compatibilityBlockingSummary =
        deploymentCompatibilityPlanService.buildBlockingSummary(
            compatibilityBlockingComponents
        );

    const { readinessBlockingComponents, suppressedForReadiness } =
        resolveReadinessBlockingComponents({
            autoExcludeShapeFormulaConflicts,
            shapeFormulaExclusionPolicy,
            compatibilityBlockingComponents,
            excludedComponents:
                compatibilityPackageFilter?.excludedComponents || [],
            compatibilityWarnings:
                deploymentCompatibilityPlan?.compatibilityWarnings || [],
            destinationShapeIndex
        });

    const readinessBlockingSummary =
        deploymentCompatibilityPlanService.buildBlockingSummary(
            readinessBlockingComponents
        );

    if (suppressedForReadiness.length > 0) {
        shapeFormulaExclusionPolicy = {
            ...shapeFormulaExclusionPolicy,
            suppressedForReadiness
        };
    }

    // Phase 11.3 — Compatibility Deployment Readiness Planner (report-only).
    // Does not cancel deployment or mutate package / workspace / CLI.
    const compatibilityDeploymentReadiness =
        deploymentReadinessService.planCompatibilityDeploymentReadiness({
            filteredDeploymentPackage: generatedDeploymentPackage,
            excludedComponents:
                compatibilityPackageFilter?.excludedComponents || [],
            blockingComponents: readinessBlockingComponents,
            compatibilitySummary:
                compatibilityPackageFilter?.compatibilitySummary || null,
            blockingSummary: readinessBlockingSummary,
            totalWarnings: Array.isArray(
                deploymentCompatibilityPlan?.compatibilityWarnings
            )
                ? deploymentCompatibilityPlan.compatibilityWarnings.length
                : 0
        });

    deploymentReadiness.readyForDeployment =
        compatibilityDeploymentReadiness.readyForDeployment;
    deploymentReadiness.deployableComponents =
        compatibilityDeploymentReadiness.deployableComponents;
    deploymentReadiness.excludedComponents =
        compatibilityDeploymentReadiness.excludedComponents;
    deploymentReadiness.blockingComponents =
        compatibilityDeploymentReadiness.blockingComponents;
    deploymentReadiness.compatibilitySummary =
        compatibilityDeploymentReadiness.summary;
    deploymentReadiness.reason = compatibilityDeploymentReadiness.reason;

    // Phase 11.6 — Enterprise Compatibility Advisor (read-only guidance).
    // Does not change package, readiness, gate, workspace, or CLI behavior.
    const deploymentCompatibilityAdvisor =
        deploymentCompatibilityAdvisorService.buildDeploymentCompatibilityAdvisorSafe(
            {
                deploymentCompatibilityPlan,
                deploymentCompatibilityImpact,
                deploymentReadiness,
                excludedComponents:
                    compatibilityPackageFilter?.excludedComponents || [],
                blockingComponents: compatibilityBlockingComponents,
                compatibilityWarnings:
                    deploymentCompatibilityPlan?.compatibilityWarnings || [],
                deploymentApiNegotiation
            }
        );

    // Phase 12.1 — Enterprise Deployment Preview (read-only).
    // Describes post-compatibility deployable set. Does not change behavior.
    const deploymentPreview = deploymentPreviewService.buildDeploymentPreviewSafe(
        {
            generatedDeploymentPackage,
            deploymentReadiness,
            deploymentCompatibilityAdvisor,
            excludedComponents:
                compatibilityPackageFilter?.excludedComponents || [],
            blockingComponents: compatibilityBlockingComponents,
            compatibilityWarnings:
                deploymentCompatibilityPlan?.compatibilityWarnings || [],
            deploymentApiNegotiation: {
                ...deploymentApiNegotiation,
                currentDeploymentApiVersion: deploymentApiVersion
            }
        }
    );

    const historyId = runHistorySafely(() =>
        deploymentHistoryService.createHistory({
            deploymentPackage,
            deploymentReadiness,
            metadataValidation,
            dependencyValidation,
            // Planner selections retained for history storage only.
            deploymentSelections: reservedDeploymentSelections
        })
    );

    runHistorySafely(() =>
        deploymentHistoryService.updateHistory(historyId, {
            stage: deploymentHistoryService.STAGES.PACKAGE_GENERATED,
            metadataSummary: generatedDeploymentPackage.summary
        })
    );

    // TEMP (Phase 13.5) — adoption trace stage 4.
    metadataApiAdoptionTrace.logPackageStage({
        packageApiVersion: deploymentApiVersion
    });

    const generatedManifest = packageXmlService.generateManifest(
        generatedDeploymentPackage,
        {
            deploymentApiVersion,
            deploymentApiVersionPolicy: {
                ...deploymentApiVersionPolicy,
                deploymentApiVersion
            }
        }
    );

    // Diagnostics only — runtime branch context for this validation.
    // Uses the same deploymentPackage fields already consumed by discovery,
    // artifact resolution, and workspace checkout. Does not change behavior.
    console.log('====================================================');
    console.log('DEPLOYMENT BRANCH CONTEXT DEBUG');
    console.log('====================================================');
    console.log(
        JSON.stringify(
            {
                sourceBranch:
                    deploymentPackage.sourceBranch ||
                    deploymentPackage.branch ||
                    null,
                destinationBranch:
                    deploymentPackage.destinationBranch || null,
                deploymentMode: deploymentPackage.deploymentMode || null,
                metadataCount:
                    generatedDeploymentPackage?.summary?.metadataCount ?? null
            },
            null,
            2
        )
    );
    console.log('====================================================');

    // Diagnostics only — logs the manifest that will be deployed.
    console.log('====================================================');
    console.log('GENERATED PACKAGE.XML');
    console.log('====================================================');
    console.log(generatedManifest?.packageXml || '(empty package.xml)');
    console.log('====================================================');

    // TEMP (Phase 13.5) — adoption trace stage 5.
    metadataApiAdoptionTrace.logManifestStage({
        packageXml: generatedManifest?.packageXml,
        manifestSummary: generatedManifest?.summary
    });

    runHistorySafely(() =>
        deploymentHistoryService.updateHistory(historyId, {
            stage: deploymentHistoryService.STAGES.MANIFEST_GENERATED,
            manifestSummary: generatedManifest.summary
        })
    );

    const artifactCompatibilityBlocked = (compatibilityFindings || []).some(
        (finding) =>
            finding.ruleId === 'artifact.exists' &&
            (finding.status === 'FAIL' ||
                finding.status === 'BLOCK' ||
                finding.blocking === true)
    );

    // Phase 11.4 — Deployment gate using compatibility readiness.
    // Skips workspace + CLI when readyForDeployment === false.
    const compatibilityDeploymentSkipped =
        deploymentCompatibilityGateService.shouldSkipDeploymentForCompatibility(
            deploymentReadiness
        );

    let generatedWorkspace;

    // TEMP (Phase 15.3.1) — PersonAccount trace step 6.
    personAccountTrace.logWorkspaceStep({
        resolvedDependencies: resolvedRequiredDependencies,
        generatedDeploymentPackage,
        workspaceSkipped:
            compatibilityDeploymentSkipped || artifactCompatibilityBlocked,
        skipReason: compatibilityDeploymentSkipped
            ? 'Compatibility readiness reported blocking dependencies.'
            : artifactCompatibilityBlocked
              ? 'Missing source artifacts blocked workspace construction.'
              : null
    });

    if (compatibilityDeploymentSkipped) {
        generatedWorkspace =
            deploymentCompatibilityGateService.buildCompatibilitySkippedWorkspace();
    } else if (artifactCompatibilityBlocked) {
        const blockingFindings = (compatibilityFindings || []).filter(
            (finding) =>
                finding.ruleId === 'artifact.exists' &&
                (finding.status === 'FAIL' ||
                    finding.status === 'BLOCK' ||
                    finding.blocking === true)
        );
        const missingArtifacts = blockingFindings
            .map((finding) => finding.metadataName)
            .filter(Boolean);

        generatedWorkspace = {
            workspacePath: null,
            workspaceCreated: false,
            packageXmlWritten: false,
            metadataCopied: 0,
            dependenciesCopied: 0,
            copiedFiles: 0,
            workspaceSize: '0 B',
            missingFiles: missingArtifacts,
            status: 'BLOCKED',
            skippedReason:
                'Workspace skipped because one or more source artifacts are missing from the selected source branch.'
        };

        console.log(
            'Workspace Builder skipped due to missing source artifacts:',
            missingArtifacts
        );

        // TEMP DIAGNOSTIC — WORKSPACE BLOCK DEBUG (logging only).
        console.log('========================================');
        console.log('WORKSPACE BLOCK DEBUG');
        console.log('========================================');
        for (const finding of blockingFindings) {
            console.log(
                JSON.stringify({
                    metadataName: finding.metadataName,
                    metadataType: finding.metadataType,
                    classification: finding.classification || null,
                    action: finding.action || null,
                    artifactRequired:
                        typeof finding.artifactRequired === 'boolean'
                            ? finding.artifactRequired
                            : null,
                    artifactResolved:
                        finding.artifactResolved != null
                            ? finding.artifactResolved
                            : null,
                    filePath: finding.filePath || null,
                    ruleId: finding.ruleId,
                    blocking: finding.blocking === true,
                    reason: finding.reason || null
                })
            );
        }
        console.log('========================================');
    } else {
        // TEMP (Phase 13.5) — adoption trace stage 6.
        metadataApiAdoptionTrace.logWorkspaceStage({
            deploymentApiVersion:
                generatedManifest?.summary?.apiVersion || deploymentApiVersion
        });

        generatedWorkspace =
            await deploymentWorkspaceService.buildDeploymentWorkspace({
                generatedDeploymentPackage,
                generatedManifest,
                repoUrl: deploymentPackage.repoUrl,
                sourceBranch:
                    deploymentPackage.sourceBranch || deploymentPackage.branch,
                sourceCommitSha: lwcBindingGate.workspaceSourceCommitSha || null
            });
    }

    if (
        (lwcBindingGate.active || lwcBindingGate.restoredSourceActive) &&
        generatedWorkspace?.validatedSourceCommitSha &&
        generatedWorkspace.validatedSourceCommitSha !==
            lwcBindingGate.context.authoritativeSourceCommitSha
    ) {
        return buildLwcBindingBlockedResponse(
            connectivityResult,
            new DeploymentLwcBindingError(
                BINDING_ERROR.WORKSPACE_COMMIT_MISMATCH,
                'Workspace was not built from the authoritative immutable source commit.'
            )
        );
    }

    runHistorySafely(() =>
        deploymentHistoryService.updateHistory(historyId, {
            stage: deploymentHistoryService.STAGES.WORKSPACE_BUILT,
            workspaceSummary: {
                workspaceCreated: generatedWorkspace.workspaceCreated === true,
                workspacePath: generatedWorkspace.workspacePath || null,
                status: generatedWorkspace.status || null,
                metadataCopied: generatedWorkspace.metadataCopied ?? 0,
                dependenciesCopied: generatedWorkspace.dependenciesCopied ?? 0,
                copiedFiles: generatedWorkspace.copiedFiles ?? 0,
                workspaceSize: generatedWorkspace.workspaceSize || null,
                missingFiles: generatedWorkspace.missingFiles || []
            },
            workspacePath: generatedWorkspace.workspacePath || null
        })
    );

    if (
        !compatibilityDeploymentSkipped &&
        generatedWorkspace.status === 'READY'
    ) {
        compatibilitySummary =
            await metadataCompatibilityService.processWorkspace({
                workspacePath: generatedWorkspace.workspacePath
            });
    } else {
        compatibilitySummary = {
            status: 'SKIPPED',
            rulesExecuted: [],
            filesModified: [],
            warnings: [
                compatibilityDeploymentSkipped
                    ? 'Workspace skipped due to compatibility blocking dependencies.'
                    : 'Workspace not READY; compatibility processing skipped'
            ]
        };
    }

    const deploymentMode = resolveDeploymentMode(deploymentPackage);

    logSection('Deployment Mode Selected');
    console.log('Mode:', deploymentMode);

    let checkOnlyDeployment = null;
    let deploymentExecution;
    let deployCapturedSnapshot = null;

    // TEMP (Phase 15.3.1) — PersonAccount trace step 7 and final report.
    personAccountTrace.logDeploymentStep({
        resolvedDependencies: resolvedRequiredDependencies,
        generatedDeploymentPackage,
        dependencyResolutionSummary,
        dependencyValidationStatus: dependencyValidation?.overallStatus || null,
        deploymentSkipped: compatibilityDeploymentSkipped,
        deploymentMode
    });
    personAccountTrace.logPersonAccountReport();

    // Safety contract: actual deploy requires Salesforce check-only SUCCESS.
    // Phase 11.4 skip is preserved — when skipped, check-only is NOT EXECUTED
    // and actual deployment must not run.
    if (compatibilityDeploymentSkipped) {
        const skipReason =
            deploymentReadiness?.reason ||
            generatedWorkspace?.skippedReason ||
            'Pre-validation blocked check-only execution.';
        deploymentCheckOnlyGateService.logCheckOnlySkipped(skipReason);
        checkOnlyDeployment =
            deploymentCheckOnlyGateService.buildCheckOnlyNotExecutedResult(
                skipReason
            );
    } else {
        checkOnlyDeployment =
            deploymentCheckOnlyGateService.annotateCheckOnlyExecuted(
                await checkOnlyDeploymentService.runCheckOnlyDeployment({
                    generatedWorkspace,
                    generatedManifest,
                    refreshToken,
                    instanceUrl,
                    deploymentApiVersion
                })
            );

        if (
            deploymentCheckOnlyGateService.shouldAllowActualDeployment({
                deploymentMode,
                checkOnlyDeployment,
                canDeploy: deploymentReadiness?.canDeploy
            })
        ) {
            let lwcDeployBindingBlocked = false;

            if (deploymentMode === 'DEPLOY') {
                try {
                    const repoPath = await deploymentWorkspaceService.prepareRepository(
                        deploymentPackage.repoUrl
                    );

                    if (lwcBindingGate.active) {
                        await assertDeployBindingStillValid({
                            context: lwcBindingGate.context,
                            deploymentPackage,
                            repoPath,
                            refreshToken,
                            instanceUrl,
                            orgId,
                            generatedDeploymentPackage
                        });
                    } else if (lwcBindingGate.restoredSourceActive) {
                        await assertRestoredSourceDeployStillValid({
                            context: lwcBindingGate.context,
                            deploymentPackage,
                            repoPath,
                            refreshToken,
                            instanceUrl,
                            orgId,
                            generatedDeploymentPackage
                        });
                    } else if (lwcBindingGate.workspaceSourceCommitSha) {
                        await assertImmutableSourceCommitAtRepo({
                            repoPath,
                            sourceBranch:
                                deploymentPackage.sourceBranch ||
                                deploymentPackage.branch,
                            sourceCommitSha: lwcBindingGate.workspaceSourceCommitSha
                        });
                    }
                } catch (error) {
                    if (
                        error instanceof DeploymentLwcBindingError ||
                        error?.code === 'LWC_BINDING_STALE_SOURCE_COMMIT'
                    ) {
                        deploymentExecution = {
                            success: false,
                            message: error.message,
                            lwcBindingCode:
                                error.code || BINDING_ERROR.STALE_SOURCE_COMMIT,
                            blocked: true
                        };
                        lwcDeployBindingBlocked = true;
                    } else {
                        throw error;
                    }
                }
            }

            const snapshotGate = lwcDeployBindingBlocked
                ? { deploymentExecution, snapshot: null }
                : await destinationSnapshotCaptureService.runDeployAfterOptionalSnapshot(
                    {
                        shouldDeploy: true,
                        captureArgs: {
                            destinationOrgId: orgId ?? null,
                            sourceOrgId:
                                deploymentPackage?.sourceOrgId ?? null,
                            historyId,
                            sourceBranch:
                                deploymentPackage.sourceBranch ||
                                deploymentPackage.branch ||
                                null,
                            destinationBranch:
                                deploymentPackage.destinationBranch || null,
                            generatedDeploymentPackage,
                            selectedMetadata:
                                artifactEnrichedSelectedMetadata,
                            generatedWorkspace,
                            refreshToken,
                            instanceUrl,
                            deploymentApiVersion,
                            sourceMetadataApiVersion:
                                deploymentPackage?.sourceApiVersion ?? null
                        },
                        runDeploymentExecution: () =>
                            deploymentExecutionService.runDeploymentExecution({
                                generatedWorkspace,
                                generatedManifest,
                                deploymentReadiness,
                                priorCheckOnlyDeployment: checkOnlyDeployment,
                                refreshToken,
                                instanceUrl,
                                deploymentApiVersion
                            }),
                        afterLockedExecution: async ({ snapshot }) => {
                            if (snapshot?.snapshotId) {
                                runHistorySafely(() =>
                                    deploymentHistoryService.updateHistory(
                                        historyId,
                                        {
                                            snapshotId: snapshot.snapshotId
                                        }
                                    )
                                );
                            }
                        }
                    }
                );

            deploymentExecution = snapshotGate.deploymentExecution;
            deployCapturedSnapshot = snapshotGate.snapshot || null;
        }
    }

    // TEMP (Phase 13.5) — adoption reconciliation report.
    metadataApiAdoptionTrace.logAdoptionReport();

    const response = {
        ...connectivityResult,
        metadataValidation,
        dependencyValidation,
        deploymentReadiness,
        // Phase 10.9 — report-only static analysis (PASS/WARNING/FAIL).
        // Distinct from deploymentReadiness gate (READY/BLOCKED + canDeploy).
        deploymentReadinessAnalysis,
        formulaCompatibility,
        deploymentCompatibilityPlan,
        compatibilityWarnings:
            deploymentCompatibilityPlan?.compatibilityWarnings || [],
        compatibilityPackageFilter,
        excludedComponents:
            compatibilityPackageFilter?.excludedComponents || [],
        deploymentCompatibilityImpact,
        blockingComponents: compatibilityBlockingComponents,
        blockingSummary: compatibilityBlockingSummary,
        readinessBlockingComponents,
        readinessBlockingSummary,
        deploymentCompatibilityAdvisor,
        deploymentPreview,
        permissionSetCompatibility,
        deploymentApiNegotiation,
        generatedDeploymentPackage,
        generatedManifest,
        generatedWorkspace,
        compatibilitySummary,
        relationshipDiscoverySummary,
        graphExpansionSummary,
        discoveredRelationships,
        discoveredReferences,
        referenceSummary,
        dependencyExplorer,
        relationshipTree,
        graphStatistics,
        deploymentCompatibility,
        compatibilitySummary,
        compatibilityFindings,
        dependencyResolutionSummary,
        deploymentApiVersionPolicy,
        // Phase 9B — facts only; not consumed by planner / authorization / package.
        destinationShape: destinationShapeIndex
            ? serializeDestinationShapeIndex(destinationShapeIndex)
            : null,
        // Phase 9C — source CustomField shapes for AI / CONTRACT consumers.
        // Additive only — never mutates package or deployment gates.
        sourceCustomFieldShape: sourceShapeIndex
            ? serializeSourceCustomFieldShapeIndex(sourceShapeIndex)
            : null,
        // Additive report-only provenance. Output only — never consumed by backend.
        deploymentPackageProvenance,
        shapeFormulaExclusionPolicy,
        deploymentValidationScope: buildDeploymentValidationScope({
            deploymentPackage,
            packageComponentCountBeforeFilter,
            packageComponentCountAfterFilter,
            excludedComponents:
                compatibilityPackageFilter?.excludedComponents || [],
            blockingComponents: readinessBlockingComponents,
            compatibilityWarnings:
                deploymentCompatibilityPlan?.compatibilityWarnings || [],
            finalDeploymentPackage: generatedDeploymentPackage,
            autoExcludeShapeFormulaConflicts,
            shapeFormulaExclusionPolicy,
            checkOnlyDeployment,
            compatibilityDeploymentSkipped
        })
    };

    if (compatibilityDeploymentSkipped) {
        Object.assign(
            response,
            deploymentCompatibilityGateService.buildCompatibilitySkipFields({
                deploymentReadiness,
                compatibilitySummary:
                    compatibilityPackageFilter?.compatibilitySummary || null,
                excludedComponents:
                    compatibilityPackageFilter?.excludedComponents || [],
                blockingComponents: readinessBlockingComponents
            })
        );
    }

    // Always expose check-only state (SUCCESS / FAILURE / NOT_EXECUTED).
    response.checkOnlyDeployment = checkOnlyDeployment;
    response.deploymentValidationScope = buildDeploymentValidationScope({
        deploymentPackage,
        packageComponentCountBeforeFilter,
        packageComponentCountAfterFilter,
        excludedComponents: compatibilityPackageFilter?.excludedComponents || [],
        blockingComponents: readinessBlockingComponents,
        compatibilityWarnings:
            deploymentCompatibilityPlan?.compatibilityWarnings || [],
        finalDeploymentPackage: response.generatedDeploymentPackage,
        autoExcludeShapeFormulaConflicts,
        shapeFormulaExclusionPolicy,
        checkOnlyDeployment,
        compatibilityDeploymentSkipped
    });

    if (deploymentExecution) {
        response.deploymentExecution = deploymentExecution;
    }

    // Prefer actual deploy outcome when it ran; otherwise use check-only.
    // When Phase 11.4 skips check-only, keep deployOutcome null so
    // classification continues to use compatibility/dependency inputs only
    // (do not fabricate a Salesforce CLI failure from NOT_EXECUTED).
    const deploymentResult = deploymentExecution
        ? deploymentExecution
        : compatibilityDeploymentSkipped
          ? null
          : checkOnlyDeployment;

    // Additive diagnostics only — existing nested deploy payloads unchanged.
    if (deploymentResult?.deploymentDiagnostics) {
        response.deploymentDiagnostics = deploymentResult.deploymentDiagnostics;
    }

    // Phase 17.2 — read-only failure classification + resolution recommendations.
    // Additive only: never mutates package, workspace, CLI results, or gates.
    const failureClassification = classifyDeploymentFailures({
        deploymentDiagnostics: response.deploymentDiagnostics || null,
        deployOutcome: deploymentResult,
        dependencyValidation,
        deploymentCompatibilityPlan,
        compatibilityWarnings:
            deploymentCompatibilityPlan?.compatibilityWarnings || [],
        selectedMetadata: Array.isArray(deploymentPackage?.selectedMetadata)
            ? deploymentPackage.selectedMetadata
            : Array.isArray(deploymentPackage?.metadata)
              ? deploymentPackage.metadata
              : []
    });
    const resolutionReport = buildResolutionReport({
        failureClassification,
        deploymentDiagnostics: response.deploymentDiagnostics || null,
        dependencyResolutionSummary,
        dependencyValidation,
        deploymentCompatibility,
        deploymentPackage: generatedDeploymentPackage,
        selectedMetadata: Array.isArray(deploymentPackage?.selectedMetadata)
            ? deploymentPackage.selectedMetadata
            : Array.isArray(deploymentPackage?.metadata)
              ? deploymentPackage.metadata
              : []
    });

    response.failureClassification = failureClassification;
    response.resolutionReport = resolutionReport;

    // Phase 1 AI Resolution — deterministic CustomField fact pack (advisory only).
    // Does not change classification, gates, package, or check-only outcomes.
    try {
        response.aiResolutionFactPack = buildAiResolutionFactPack({
            failureClassification,
            deploymentDiagnostics: response.deploymentDiagnostics || null,
            deployOutcome: deploymentResult,
            sourceShapeIndex,
            destinationShapeIndex,
            incomingRequiredDependencies:
                deploymentPackage?.requiredDependencies || [],
            requiredDependencies: resolvedRequiredDependencies,
            generatedDeploymentPackage
        });
    } catch (factPackError) {
        console.error('AI RESOLUTION FACT PACK ERROR');
        console.error(factPackError?.message || factPackError);
        response.aiResolutionFactPack = {
            version: 1,
            components: [],
            flowEvidence: null
        };
    }

    // Phase 17.3 — Auto Fix Orchestrator (additive).
    // Reuses existing package/workspace services only. Never retries CLI,
    // never mutates source metadata, never edits package.xml directly.
    const autoFixResult = await applyAutoFixes({
        failureClassification,
        resolutionReport,
        dependencyResolutionSummary,
        resolvedDependencies: resolvedRequiredDependencies,
        deploymentPackage,
        generatedDeploymentPackage,
        generatedWorkspace,
        generatedManifest,
        selectedMetadata: Array.isArray(deploymentPackage?.selectedMetadata)
            ? deploymentPackage.selectedMetadata
            : Array.isArray(deploymentPackage?.metadata)
              ? deploymentPackage.metadata
              : [],
        repoUrl: deploymentPackage?.repoUrl || null,
        sourceBranch:
            deploymentPackage?.sourceBranch || deploymentPackage?.branch || null,
        deploymentApiVersion,
        deploymentApiVersionPolicy
    });

    response.autoFixReport = {
        autoFixAvailable: autoFixResult.autoFixAvailable === true,
        autoFixApplied: autoFixResult.autoFixApplied === true,
        fixes: Array.isArray(autoFixResult.fixes) ? autoFixResult.fixes : []
    };

    if (autoFixResult.autoFixApplied === true) {
        if (autoFixResult.generatedDeploymentPackage) {
            response.generatedDeploymentPackage =
                autoFixResult.generatedDeploymentPackage;
        }
        if (autoFixResult.generatedManifest) {
            response.generatedManifest = autoFixResult.generatedManifest;
        }
        if (autoFixResult.generatedWorkspace) {
            response.generatedWorkspace = autoFixResult.generatedWorkspace;
        }
    }

    // Phase 17.9 — SAFE_SKIP Engine (additive, deterministic).
    // Evaluates canSafeSkip + dependency impact; applies package exclusions
    // only when proven safe. Never trusts client/AI safeToSkip. Never edits
    // package.xml or source metadata directly.
    const packageForSafeSkip =
        response.generatedDeploymentPackage || generatedDeploymentPackage;
    const safeSkipResult = await applySafeSkips({
        failureClassification,
        resolutionReport,
        generatedDeploymentPackage: packageForSafeSkip,
        generatedManifest:
            response.generatedManifest || generatedManifest,
        generatedWorkspace:
            response.generatedWorkspace || generatedWorkspace,
        deploymentPackage,
        selectedMetadata: Array.isArray(deploymentPackage?.selectedMetadata)
            ? deploymentPackage.selectedMetadata
            : Array.isArray(deploymentPackage?.metadata)
              ? deploymentPackage.metadata
              : [],
        resolvedDependencies: resolvedRequiredDependencies,
        discoveredRelationships,
        discoveredReferences,
        dependencyExplorer,
        repoUrl: deploymentPackage?.repoUrl || null,
        sourceBranch:
            deploymentPackage?.sourceBranch || deploymentPackage?.branch || null,
        deploymentApiVersion,
        deploymentApiVersionPolicy
    });

    response.safeSkipReport = {
        safeSkipAvailable: safeSkipResult.safeSkipAvailable === true,
        safeSkipApplied: safeSkipResult.safeSkipApplied === true,
        decisions: Array.isArray(safeSkipResult.decisions)
            ? safeSkipResult.decisions
            : [],
        skippedComponents: Array.isArray(safeSkipResult.skippedComponents)
            ? safeSkipResult.skippedComponents
            : [],
        summary: safeSkipResult.summary || {
            available: 0,
            applied: 0,
            blocked: 0,
            unknown: 0
        }
    };

    if (safeSkipResult.safeSkipApplied === true) {
        if (safeSkipResult.generatedDeploymentPackage) {
            response.generatedDeploymentPackage =
                safeSkipResult.generatedDeploymentPackage;
        }
        if (safeSkipResult.generatedManifest) {
            response.generatedManifest = safeSkipResult.generatedManifest;
        }
        if (safeSkipResult.generatedWorkspace) {
            response.generatedWorkspace = safeSkipResult.generatedWorkspace;
        }
    }

    runHistorySafely(() =>
        deploymentHistoryService.updateHistory(historyId, {
            stage:
                compatibilityDeploymentSkipped
                    ? deploymentHistoryService.STAGES.PACKAGE_GENERATED
                    : deploymentExecution
                      ? deploymentHistoryService.STAGES.DEPLOYMENT_EXECUTED
                      : deploymentHistoryService.STAGES.CHECK_ONLY_COMPLETED,
            deploymentSummary:
                deploymentResult?.deploymentSummary ||
                checkOnlyDeployment?.deploymentSummary ||
                null,
            deploymentId:
                deploymentResult?.deploymentId ||
                checkOnlyDeployment?.deploymentId ||
                null,
            errors: compatibilityDeploymentSkipped
                ? ['BLOCKING_DEPENDENCIES']
                : deploymentResult?.success === false &&
                    deploymentResult?.message
                  ? [deploymentResult.message]
                  : []
        })
    );

    const deploymentHistory = runHistorySafely(() =>
        deploymentHistoryService.completeHistory(historyId, {
            deploymentMode,
            deploymentReadiness,
            generatedWorkspace:
                response.generatedWorkspace || generatedWorkspace,
            deploymentResult,
            destinationOrgId: orgId ?? null,
            sourceOrgId: deploymentPackage?.sourceOrgId ?? null,
            deploymentPlanId: deploymentPackage?.deploymentPlanId ?? null,
            metadataComparisonId:
                deploymentPackage?.metadataComparisonId ?? null,
            snapshotId:
                deploymentHistoryService.getHistory(historyId)?.snapshotId ??
                null
        })
    );

    if (deploymentHistory) {
        response.deploymentHistory = deploymentHistory;
    }

    if (deployCapturedSnapshot) {
        await maybeAttachSnapshotExport(response, deployCapturedSnapshot);
    }

    // Phase 17.4 — Auto Validation Loop (additive).
    // At most one re-validation via existing validateDeployment. Never
    // retries DEPLOY execution (revalidation package forces VALIDATE).
    // Triggers when Auto Fix OR SAFE_SKIP was applied.
    const packageMutationResult =
        safeSkipResult.safeSkipApplied === true
            ? safeSkipResult
            : autoFixResult;

    const finalResponse = await completeWithAutoValidationLoop({
        initialResponse: response,
        autoFixResult: packageMutationResult,
        autoValidationContext,
        deploymentPackage,
        validationArgs: {
            refreshToken,
            instanceUrl,
            orgId,
            validationId
        },
        runValidation: (args) => validateDeployment(args)
    });

    if (!finalResponse.snapshotExport && response.snapshotExport) {
        finalResponse.snapshotExport = response.snapshotExport;
    }

    if (!finalResponse.snapshotExportError && response.snapshotExportError) {
        finalResponse.snapshotExportError = response.snapshotExportError;
    }

    if (!finalResponse.deploymentHistory && response.deploymentHistory) {
        finalResponse.deploymentHistory = response.deploymentHistory;
    }

    // Preserve SAFE_SKIP report across revalidation response merge.
    if (!finalResponse.safeSkipReport) {
        finalResponse.safeSkipReport = response.safeSkipReport;
    }

    // Preserve AI fact pack across revalidation merge (advisory only).
    if (!finalResponse.aiResolutionFactPack && response.aiResolutionFactPack) {
        finalResponse.aiResolutionFactPack = response.aiResolutionFactPack;
    }

    // Preserve serialized source CustomField shapes for on-demand AI clients.
    if (
        !finalResponse.sourceCustomFieldShape &&
        response.sourceCustomFieldShape
    ) {
        finalResponse.sourceCustomFieldShape = response.sourceCustomFieldShape;
    }

    // Phase 17.7 — AI Resolution is on-demand only (no automatic LLM call).
    // Keep a stub aiResolutionReport for backward-compatible UI contracts.
    if (!autoValidationContext?.isRevalidation) {
        finalResponse.aiResolutionReport = buildOnDemandAiResolutionStub();

        // Phase 17.6 — Enterprise Deployment Report (additive aggregation only).
        try {
            finalResponse.enterpriseDeploymentReport =
                buildEnterpriseDeploymentReport({
                    deploymentSummary:
                        finalResponse.checkOnlyDeployment?.deploymentSummary ||
                        finalResponse.deploymentExecution?.deploymentSummary ||
                        finalResponse.deploymentSummary ||
                        null,
                    deploymentDiagnostics: finalResponse.deploymentDiagnostics,
                    failureClassification: finalResponse.failureClassification,
                    resolutionReport: finalResponse.resolutionReport,
                    autoFixReport: finalResponse.autoFixReport,
                    autoValidationReport: finalResponse.autoValidationReport,
                    safeSkipReport: finalResponse.safeSkipReport,
                    aiResolutionReport: finalResponse.aiResolutionReport,
                    executionMode:
                        finalResponse.deploymentExecution
                            ? 'DEPLOY'
                            : 'VALIDATE'
                });
        } catch (error) {
            console.error('ENTERPRISE DEPLOYMENT REPORT ERROR');
            console.error(error);
            finalResponse.enterpriseDeploymentReport = {
                version: 1,
                generatedAt: new Date().toISOString(),
                overallStatus: 'FAILED',
                summary: {
                    deploymentStatus: 'FAILED',
                    executionMode: 'VALIDATE',
                    duration: null,
                    totalMetadata: null,
                    successfulMetadata: null,
                    failedMetadata: null,
                    autoFixesApplied: 0,
                    validationAttempts: 1
                },
                failures: [],
                resolutions: [],
                autoFixes: [],
                aiRecommendations: [],
                nextActions: [],
                statistics: {
                    dependencyFailures: 0,
                    compatibilityFailures: 0,
                    manualActions: 0,
                    autoResolved: 0,
                    warnings: 0
                }
            };
        }
    }

    if (!autoValidationContext?.isRevalidation) {
        const revalidated =
            finalResponse.autoValidationReport?.revalidated === true;
        logDeploymentValidationDiagnostic(
            buildDeploymentValidationDiagnostic({
                validationId,
                validationPass: revalidated ? 'post-revalidation' : 'primary',
                finalResponse,
                compatibilityFilterError: revalidated
                    ? null
                    : compatibilityFilterError
            })
        );
    }

    if (validationId && !autoValidationContext?.isRevalidation) {
        try {
            const boundDeployArtifact = await buildBoundDeployArtifactRecord({
                validationId,
                orgId,
                deploymentPackage,
                finalResponse
            });

            if (boundDeployArtifact) {
                finalResponse.boundDeployArtifact = boundDeployArtifact;
            }
        } catch (error) {
            console.error('BOUND DEPLOY ARTIFACT ERROR');
            console.error(error);
        }
    }

    const workspaceForBinding =
        finalResponse.generatedWorkspace || generatedWorkspace;
    const validatedSourceCommitSha =
        workspaceForBinding?.validatedSourceCommitSha || null;

    if (lwcBindingGate.active) {
        const lwcValidationBinding = buildCompletedValidationBindingRecord({
            validationId,
            context: lwcBindingGate.context,
            orgId,
            generatedDeploymentPackage:
                finalResponse.generatedDeploymentPackage ||
                generatedDeploymentPackage,
            validatedSourceCommitSha,
            checkOnlyDeployment: finalResponse.checkOnlyDeployment,
            deploymentReadiness: finalResponse.deploymentReadiness,
            deploymentExecution: finalResponse.deploymentExecution
        });

        if (lwcValidationBinding) {
            finalResponse.lwcValidationBinding = lwcValidationBinding;
            finalResponse.validatedSourceCommitSha = validatedSourceCommitSha;
        }
    } else if (lwcBindingGate.restoredSourceActive) {
        const restoredSourceValidationBinding =
            buildRestoredSourceValidationBindingRecord({
                validationId,
                context: lwcBindingGate.context,
                orgId,
                generatedDeploymentPackage:
                    finalResponse.generatedDeploymentPackage ||
                    generatedDeploymentPackage,
                validatedSourceCommitSha,
                checkOnlyDeployment: finalResponse.checkOnlyDeployment,
                deploymentReadiness: finalResponse.deploymentReadiness,
                deploymentExecution: finalResponse.deploymentExecution
            });

        if (restoredSourceValidationBinding) {
            finalResponse.restoredSourceValidationBinding =
                restoredSourceValidationBinding;
            finalResponse.validatedSourceCommitSha = validatedSourceCommitSha;
            finalResponse.restoredSourceAdmission =
                lwcBindingGate.context.restoredSourceAdmission;
        }
    } else if (
        validatedSourceCommitSha &&
        validationId &&
        deploymentCheckOnlyGateService.isCheckOnlySuccess(
            finalResponse.checkOnlyDeployment
        ) &&
        finalResponse.deploymentReadiness?.canDeploy === true &&
        finalResponse.deploymentExecution?.success !== true
    ) {
        finalResponse.validatedSourceCommitSha = validatedSourceCommitSha;
    }

    return finalResponse;
}

module.exports = {
    validateDestinationConnectivity,
    validateDeployment,
    prepareDeploymentPackageForValidation,
    runProfileOnlyMinimalValidation,
    resolveProfileOnlyMinimalDeploymentApiVersion,
    discoverVerifiedDestinationMaxApiVersionForProfileOnly,
    PROFILE_ONLY_MINIMAL_EXECUTION_PATH
};
