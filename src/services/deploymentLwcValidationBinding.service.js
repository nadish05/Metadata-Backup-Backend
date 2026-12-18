'use strict';

const crypto = require('crypto');

const {
    APPROVED_LWC_MERGE_REPOSITORY_URL,
    getApprovedLwcMergeRepositoryCanonical,
    normalizeGitHubRepoUrlForComparison
} = require('./lwcMerge/lwcMergePublishAuth.util');
const { getSession } = require('./lwcMerge/lwcMergeSession.store');
const { SESSION_STATUS } = require('./lwcMerge/lwcMergeSession.store');
const {
    publicationBlocksBlindRetry,
    publicationHasVerifiedCurrentPaths
} = require('./lwcMerge/lwcMergePublishEvidence.util');
const {
    LWC_PUBLISH_STATE,
    LWC_REVERT_STATE
} = require('./lwcMerge/lwcMergePublish.state');
const { normalizeDeployableMetadata } = require('./deployableMetadataNormalizer.service');
const deploymentValidationStatusStore = require('./deploymentValidationStatus.store');
const destinationOrgIdentity = require('./deploymentOrgLock/destinationOrgIdentity.service');
const { orgIdsMatch, normalizeOrgId } = destinationOrgIdentity;
const { OrgLockIdentityError } = require('./deploymentOrgLock/deploymentOrgLock.errors');
const { isCheckOnlySuccess } = require('./deploymentCheckOnlyGate.service');
/** Default workflow counter used in tests; production accepts any positive integer. */
const LWC_MERGE_BINDING_VERSION = 3;

const BINDING_ERROR = Object.freeze({
    INVALID_LWC_BINDING: 'LWC_BINDING_INVALID',
    INCOMPLETE_LWC_BINDING: 'LWC_BINDING_INCOMPLETE',
    MALFORMED_SOURCE_COMMIT_SHA: 'LWC_BINDING_MALFORMED_SOURCE_COMMIT_SHA',
    MALFORMED_MANIFEST_DIGEST: 'LWC_BINDING_MALFORMED_MANIFEST_DIGEST',
    INVALID_BINDING_VERSION: 'LWC_BINDING_INVALID_VERSION',
    SESSION_NOT_FOUND: 'LWC_BINDING_SESSION_NOT_FOUND',
    SESSION_NOT_SEALED: 'LWC_BINDING_SESSION_NOT_SEALED',
    SESSION_EXPIRED: 'LWC_BINDING_SESSION_EXPIRED',
    ORG_IDENTITY_MISMATCH: 'LWC_BINDING_ORG_MISMATCH',
    COMPARISON_MISMATCH: 'LWC_BINDING_COMPARISON_MISMATCH',
    PLAN_MISMATCH: 'LWC_BINDING_PLAN_MISMATCH',
    REPOSITORY_MISMATCH: 'LWC_BINDING_REPOSITORY_MISMATCH',
    BRANCH_MISMATCH: 'LWC_BINDING_BRANCH_MISMATCH',
    MANIFEST_MISMATCH: 'LWC_BINDING_MANIFEST_MISMATCH',
    PUBLICATION_MISMATCH: 'LWC_BINDING_PUBLICATION_MISMATCH',
    PUBLICATION_NOT_ELIGIBLE: 'LWC_BINDING_PUBLICATION_NOT_ELIGIBLE',
    PUBLICATION_REVERTED: 'LWC_BINDING_PUBLICATION_REVERTED',
    PUBLICATION_UNCERTAIN: 'LWC_BINDING_PUBLICATION_UNCERTAIN',
    STALE_SOURCE_COMMIT: 'LWC_BINDING_STALE_SOURCE_COMMIT',
    MISSING_OBSERVED_REMOTE_HEAD: 'LWC_BINDING_MISSING_OBSERVED_REMOTE_HEAD',
    DESTINATION_PIN_DRIFT: 'LWC_BINDING_DESTINATION_PIN_DRIFT',
    MISSING_VALIDATED_VALIDATION_ID: 'LWC_BINDING_MISSING_VALIDATION_ID',
    VALIDATION_NOT_FOUND: 'LWC_BINDING_VALIDATION_NOT_FOUND',
    VALIDATION_NOT_SUCCESSFUL: 'LWC_BINDING_VALIDATION_NOT_SUCCESSFUL',
    VALIDATION_BINDING_MISMATCH: 'LWC_BINDING_VALIDATION_MISMATCH',
    VALIDATION_DEPLOY_ALREADY_RUN: 'LWC_BINDING_VALIDATION_DEPLOY_ALREADY_RUN',
    SCOPE_MISMATCH: 'LWC_BINDING_SCOPE_MISMATCH',
    WORKSPACE_COMMIT_MISMATCH: 'LWC_BINDING_WORKSPACE_COMMIT_MISMATCH',
    PROFILE_ONLY_INCOMPATIBLE: 'LWC_BINDING_PROFILE_ONLY_INCOMPATIBLE',
    OBSOLETE_PUBLICATION_COMMIT: 'LWC_BINDING_OBSOLETE_PUBLICATION_COMMIT',
    COMBINED_RECOVERY_REQUIRED: 'LWC_BINDING_COMBINED_RECOVERY_REQUIRED',
    COMBINED_RECOVERY_NOT_FOUND: 'LWC_BINDING_COMBINED_RECOVERY_NOT_FOUND',
    COMBINED_RECOVERY_MISMATCH: 'LWC_BINDING_COMBINED_RECOVERY_MISMATCH',
    COMBINED_LWC_ARTIFACT_DRIFT: 'LWC_BINDING_COMBINED_LWC_ARTIFACT_DRIFT',
    COMBINED_LWC_INVENTORY_UNAVAILABLE: 'LWC_BINDING_COMBINED_LWC_INVENTORY_UNAVAILABLE',
    COMBINED_APEX_ARTIFACT_DRIFT: 'LWC_BINDING_COMBINED_APEX_ARTIFACT_DRIFT',
    COMBINED_APEX_COMMIT_MISMATCH: 'LWC_BINDING_COMBINED_APEX_COMMIT_MISMATCH',
    COMBINED_APEX_EVIDENCE_REQUIRED: 'LWC_BINDING_COMBINED_APEX_EVIDENCE_REQUIRED',
    APEX_SESSION_NOT_FOUND: 'LWC_BINDING_APEX_SESSION_NOT_FOUND',
    APEX_SESSION_NOT_SEALED: 'LWC_BINDING_APEX_SESSION_NOT_SEALED',
    APEX_EVIDENCE_SUPERSEDED: 'LWC_BINDING_APEX_EVIDENCE_SUPERSEDED',
    APEX_MANIFEST_MISMATCH: 'LWC_BINDING_APEX_MANIFEST_MISMATCH',
    APEX_PUBLICATION_NOT_ELIGIBLE: 'LWC_BINDING_APEX_PUBLICATION_NOT_ELIGIBLE'
});

class DeploymentLwcBindingError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'DeploymentLwcBindingError';
        this.code = code;
        this.details = details;
    }
}

function buildBindingBlockedEnvelope(error) {
    return {
        success: false,
        lwcValidationBinding: {
            status: 'BLOCKED',
            code: error.code,
            message: error.message,
            details: error.details || {}
        }
    };
}

function isGitObjectId(value) {
    return /^[0-9a-f]{40}$/i.test(String(value || '').trim());
}

function isSha256Digest(value) {
    return /^[0-9a-f]{64}$/i.test(String(value || '').trim());
}

function normalizeHexLower(value) {
    return String(value || '').trim().toLowerCase();
}

function hasPartialLwcBindingFields(deploymentPackage = {}) {
    const binding = deploymentPackage.lwcMergePublicationBinding;
    const hasBindingBlock =
        binding && typeof binding === 'object' && Object.keys(binding).length > 0;

    if (!hasBindingBlock) {
        return false;
    }

    return !isCompleteLwcBindingRequest(deploymentPackage);
}

function resolveOptionalPinnedSourceCommitSha(deploymentPackage = {}) {
    const sha = String(deploymentPackage.sourceCommitSha || '').trim();

    if (!sha) {
        return null;
    }

    if (!isGitObjectId(sha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MALFORMED_SOURCE_COMMIT_SHA,
            'sourceCommitSha must be a 40-character hexadecimal Git commit identity.'
        );
    }

    return normalizeHexLower(sha);
}

function assertPinnedSourceValidationRecordMatches(deploymentPackage, pinnedSha) {
    const validationId = String(deploymentPackage.validatedValidationId || '').trim();

    if (!validationId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MISSING_VALIDATED_VALIDATION_ID,
            'validatedValidationId is required when deploying with a pinned sourceCommitSha.'
        );
    }

    const job = deploymentValidationStatusStore.getJob(validationId);

    if (!job) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_FOUND,
            'Referenced validation record was not found or has expired.'
        );
    }

    if (job.status !== deploymentValidationStatusStore.STATUS.COMPLETED) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete successfully.'
        );
    }

    if (job.result?.deploymentExecution?.success === true) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_DEPLOY_ALREADY_RUN,
            'Referenced validation already executed an actual deployment.'
        );
    }

    if (!isCheckOnlySuccess(job.result?.checkOnlyDeployment)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete a successful check-only validation.'
        );
    }

    if (job.result?.restoredSourceValidationBinding?.status === 'COMPLETED') {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
            'Referenced validation used restored-source admission; use a restored-source deployment request.',
            { admissionMode: 'RESTORED_SOURCE' }
        );
    }

    const storedSha = normalizeHexLower(job.result?.validatedSourceCommitSha);

    if (!storedSha || storedSha !== normalizeHexLower(pinnedSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
            'Requested sourceCommitSha does not match the validated deployment record.',
            { requested: pinnedSha, stored: storedSha || null }
        );
    }
}

function isCompleteLwcBindingRequest(deploymentPackage = {}) {
    const binding = deploymentPackage.lwcMergePublicationBinding || {};
    const required = [
        binding.lwcMergeSessionId,
        binding.lwcManifestId,
        binding.publicationId,
        binding.manifestDigest,
        binding.lwcMergeBindingVersion,
        deploymentPackage.sourceCommitSha,
        deploymentPackage.repoUrl,
        deploymentPackage.sourceBranch || deploymentPackage.branch,
        deploymentPackage.comparisonId || deploymentPackage.metadataComparisonId,
        deploymentPackage.deploymentPlanId
    ];

    return required.every((value) => {
        if (value === undefined || value === null) {
            return false;
        }

        return String(value).trim().length > 0;
    });
}

function assertBindingRequestContract(deploymentPackage = {}) {
    if (hasPartialLwcBindingFields(deploymentPackage)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.INCOMPLETE_LWC_BINDING,
            'LWC merge publication binding requires a complete binding block and sourceCommitSha.',
            { reason: 'INCOMPLETE_BINDING_FIELDS' }
        );
    }

    if (!isCompleteLwcBindingRequest(deploymentPackage)) {
        return false;
    }

    if (!isGitObjectId(deploymentPackage.sourceCommitSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MALFORMED_SOURCE_COMMIT_SHA,
            'sourceCommitSha must be a 40-character hexadecimal Git commit identity.'
        );
    }

    const binding = deploymentPackage.lwcMergePublicationBinding;

    if (!isSha256Digest(binding.manifestDigest)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MALFORMED_MANIFEST_DIGEST,
            'manifestDigest must be a 64-character hexadecimal SHA-256 digest.'
        );
    }

    assertValidBindingWorkflowVersion(binding.lwcMergeBindingVersion);

    return true;
}

function assertValidBindingWorkflowVersion(value) {
    const version = Number(value);

    if (!Number.isInteger(version) || version < 1) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.INVALID_BINDING_VERSION,
            'lwcMergeBindingVersion must be a positive integer workflow counter.'
        );
    }
}

function normalizeApexMergeBindingIdentity(deploymentPackage = {}) {
    const manifest = deploymentPackage.apexMergeManifest;

    if (!manifest || typeof manifest !== 'object') {
        return null;
    }

    const mergeManifestId = String(manifest.mergeManifestId || '').trim();
    const mergeSessionId = String(manifest.mergeSessionId || '').trim();

    if (!mergeManifestId || !mergeSessionId) {
        return null;
    }

    return {
        mergeManifestId,
        mergeSessionId
    };
}

function canonicalRepoIdentity(repoUrl) {
    try {
        return normalizeGitHubRepoUrlForComparison(repoUrl);
    } catch {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.REPOSITORY_MISMATCH,
            'Repository URL is not a valid GitHub identity for LWC binding.'
        );
    }
}

function resolveAuthoritativeObservedRemoteHead(publication) {
    const observed = normalizeHexLower(publication?.observedRemoteHeadSha);

    if (!isGitObjectId(observed)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MISSING_OBSERVED_REMOTE_HEAD,
            'Authoritative publication evidence is missing observedRemoteHeadSha.'
        );
    }

    return observed;
}

function assertPublicationEvidenceEligible(publication) {
    if (!publication) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'LWC session has no publication evidence.'
        );
    }

    if (publicationBlocksBlindRetry(publication)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_UNCERTAIN,
            'Publication or revert outcome is pending or uncertain.'
        );
    }

    if (
        publication.revertState &&
        publication.revertState !== LWC_REVERT_STATE.NOT_REVERTED
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_REVERTED,
            'LWC Git publication has been reverted or is reverting.'
        );
    }

    const publishState = publication.publishState;
    const eligible =
        publishState === LWC_PUBLISH_STATE.PUBLISHED ||
        publishState === LWC_PUBLISH_STATE.NO_CHANGES;

    if (!eligible) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'Publication state must be PUBLISHED or NO_CHANGES.',
            { publishState }
        );
    }

    if (!publicationHasVerifiedCurrentPaths(publication)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'Publication affected-path verification is not satisfied.'
        );
    }

    if (publication.freshRemoteVerification === false) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'Publication does not include fresh remote observation evidence.',
            { verificationScope: publication.verificationScope || null }
        );
    }

    if (
        publication.destinationPinDrift &&
        publication.destinationPinDrift.drifting === true
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.DESTINATION_PIN_DRIFT,
            'Publication recorded destination pin drift.'
        );
    }
}

function computeDeploymentScopeFingerprint(deploymentPackage = {}) {
    const selected = normalizeDeployableMetadata(deploymentPackage.selectedMetadata || [])
        .map((item) => ({
            metadataType: item.metadataType || item.type || null,
            metadataName: item.metadataName || item.name || null
        }))
        .filter((item) => item.metadataType && item.metadataName)
        .sort((a, b) =>
            `${a.metadataType}:${a.metadataName}`.localeCompare(
                `${b.metadataType}:${b.metadataName}`
            )
        );

    const selections = (deploymentPackage.deploymentSelections || [])
        .map((entry) => JSON.stringify(entry))
        .sort();

    const payload = {
        selectedMetadata: selected,
        explicitPrimarySelectedMetadata: (
            deploymentPackage.explicitPrimarySelectedMetadata || []
        )
            .map((item) => ({
                metadataType: item.metadataType || item.type || null,
                metadataName: item.metadataName || item.name || null
            }))
            .filter((item) => item.metadataType && item.metadataName)
            .sort((a, b) =>
                `${a.metadataType}:${a.metadataName}`.localeCompare(
                    `${b.metadataType}:${b.metadataName}`
                )
            ),
        deploymentSelections: selections,
        profileOnlyMinimalPackage:
            deploymentPackage.profileOnlyMinimalPackage === true,
        autoExcludeShapeFormulaConflicts:
            deploymentPackage.autoExcludeShapeFormulaConflicts ?? null
    };

    return crypto
        .createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex');
}

function computeDeploymentContentFingerprint(generatedDeploymentPackage = {}) {
    const metadata = (generatedDeploymentPackage.metadata || [])
        .map((item) => ({
            metadataType: item.metadataType,
            metadataName: item.metadataName
        }))
        .filter((item) => item.metadataType && item.metadataName)
        .sort((a, b) =>
            `${a.metadataType}:${a.metadataName}`.localeCompare(
                `${b.metadataType}:${b.metadataName}`
            )
        );

    return crypto
        .createHash('sha256')
        .update(JSON.stringify(metadata))
        .digest('hex');
}

async function verifyAuthenticatedDestinationOrg(refreshToken, instanceUrl, orgId) {
    if (!refreshToken || !instanceUrl || !orgId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.ORG_IDENTITY_MISMATCH,
            'Destination org credentials are required for LWC publication binding.'
        );
    }

    let verifiedOrgId;

    try {
        verifiedOrgId =
            await destinationOrgIdentity.resolveVerifiedDestinationOrgId({
                refreshToken,
                instanceUrl,
                requestedOrgId: orgId
            });
    } catch (error) {
        if (error instanceof OrgLockIdentityError) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.ORG_IDENTITY_MISMATCH,
                error.message
            );
        }

        throw error;
    }

    return normalizeOrgId(verifiedOrgId);
}

async function verifyAuthoritativePublicationBinding({
    deploymentPackage,
    refreshToken,
    instanceUrl,
    orgId
}) {
    assertBindingRequestContract(deploymentPackage);

    const binding = deploymentPackage.lwcMergePublicationBinding;
    const session = getSession(binding.lwcMergeSessionId);

    if (!session) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.SESSION_NOT_FOUND,
            'LWC merge session was not found or has expired.'
        );
    }

    if (session.status !== SESSION_STATUS.SEALED || !session.manifest) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.SESSION_NOT_SEALED,
            'LWC merge session is not sealed.'
        );
    }

    const verifiedOrgId = await verifyAuthenticatedDestinationOrg(
        refreshToken,
        instanceUrl,
        orgId
    );

    if (
        session.ownerVerifiedOrgId &&
        !orgIdsMatch(session.ownerVerifiedOrgId, verifiedOrgId)
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.ORG_IDENTITY_MISMATCH,
            'Authenticated destination org does not match the LWC session owner.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId ||
        deploymentPackage.metadataComparisonId;
    const deploymentPlanId = deploymentPackage.deploymentPlanId;

    if (String(session.comparisonId) !== String(comparisonId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMPARISON_MISMATCH,
            'comparisonId does not match the LWC merge session.'
        );
    }

    if (String(session.deploymentPlanId) !== String(deploymentPlanId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PLAN_MISMATCH,
            'deploymentPlanId does not match the LWC merge session.'
        );
    }

    const packageRepo = canonicalRepoIdentity(deploymentPackage.repoUrl);
    const sessionRepo = canonicalRepoIdentity(session.repoUrl);

    if (packageRepo !== sessionRepo) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.REPOSITORY_MISMATCH,
            'Repository URL does not match the LWC merge session.'
        );
    }

    if (packageRepo !== getApprovedLwcMergeRepositoryCanonical()) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.REPOSITORY_MISMATCH,
            'Repository URL is not the approved metadata repository.'
        );
    }

    const sourceBranch =
        deploymentPackage.sourceBranch || deploymentPackage.branch;

    if (String(session.sourceBranch) !== String(sourceBranch)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.BRANCH_MISMATCH,
            'sourceBranch does not match the LWC merge session.'
        );
    }

    if (
        deploymentPackage.destinationBranch &&
        String(session.destinationBranch) !==
            String(deploymentPackage.destinationBranch)
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.BRANCH_MISMATCH,
            'destinationBranch does not match the LWC merge session.'
        );
    }

    const manifestDigest = normalizeHexLower(binding.manifestDigest);

    if (manifestDigest !== normalizeHexLower(session.manifest.integrityDigest)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MANIFEST_MISMATCH,
            'manifestDigest does not match the sealed LWC manifest.'
        );
    }

    if (binding.lwcManifestId !== session.manifest.lwcManifestId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MANIFEST_MISMATCH,
            'lwcManifestId does not match the sealed LWC manifest.'
        );
    }

    const publication = session.publication || {};

    if (binding.publicationId !== publication.publicationId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PUBLICATION_MISMATCH,
            'publicationId does not match the LWC session publication record.'
        );
    }

    assertPublicationEvidenceEligible(publication);

    const historicalLwcPublicationCommitSha =
        resolveAuthoritativeObservedRemoteHead(publication);
    const requestedCommit = normalizeHexLower(deploymentPackage.sourceCommitSha);
    const apexMergeBinding = normalizeApexMergeBindingIdentity(deploymentPackage);

    let authoritativeSourceCommitSha = historicalLwcPublicationCommitSha;
    let combinedSourceRecovery = null;

    if (historicalLwcPublicationCommitSha !== requestedCommit) {
        const {
            resolveActiveCombinedRecoveryGrant,
            revalidateCombinedRecoveryArtifacts,
            assertLiveApexSessionEligible
        } = require('./deploymentCombinedSourceVerification.service');

        const grant = resolveActiveCombinedRecoveryGrant({
            deploymentPackage,
            binding,
            apexBinding: apexMergeBinding,
            candidateSha: requestedCommit,
            verifiedDestinationOrgId: verifiedOrgId
        });

        if (!grant) {
            const {
                isExplicitCombinedSourceRecoveryAdmission
            } = require('./deploymentCombinedSourceVerification.service');

            if (
                isExplicitCombinedSourceRecoveryAdmission(
                    deploymentPackage,
                    historicalLwcPublicationCommitSha,
                    requestedCommit
                )
            ) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.OBSOLETE_PUBLICATION_COMMIT,
                    'Requested source commit is not the historical LWC publication SHA; combined source recovery verification is required before deployment admission.',
                    {
                        historicalLwcPublicationCommitSha,
                        requestedCommit
                    }
                );
            }

            throw new DeploymentLwcBindingError(
                BINDING_ERROR.STALE_SOURCE_COMMIT,
                'Requested sourceCommitSha does not match the authoritative observed remote HEAD.',
                {
                    authoritativeHead: historicalLwcPublicationCommitSha,
                    requestedCommit
                }
            );
        }

        assertLiveApexSessionEligible(
            apexMergeBinding,
            deploymentPackage,
            requestedCommit
        );

        await revalidateCombinedRecoveryArtifacts({
            grant,
            deploymentPackage,
            publication,
            apexBinding: apexMergeBinding
        });

        authoritativeSourceCommitSha = grant.verifiedDeploymentSourceCommitSha;
        combinedSourceRecovery = {
            verificationGrantId: grant.grantId,
            verifiedDeploymentSourceCommitSha: grant.verifiedDeploymentSourceCommitSha,
            historicalLwcPublicationCommitSha: grant.historicalLwcPublicationCommitSha,
            combinedSourceIntegrityDigest: grant.combinedSourceIntegrityDigest
        };
    } else if (apexMergeBinding) {
        const {
            assertApexMergeEvidenceNotSuperseded
        } = require('./deploymentCombinedSourceVerification.service');

        assertApexMergeEvidenceNotSuperseded(apexMergeBinding, deploymentPackage, {
            requireLiveSession: false
        });
    }

    return {
        session,
        publication,
        authoritativeSourceCommitSha,
        historicalLwcPublicationCommitSha,
        combinedSourceRecovery,
        verifiedDestinationOrgId: verifiedOrgId,
        scopeFingerprint: computeDeploymentScopeFingerprint(deploymentPackage),
        bindingRequest: {
            lwcMergeSessionId: binding.lwcMergeSessionId,
            lwcManifestId: binding.lwcManifestId,
            publicationId: binding.publicationId,
            manifestDigest,
            lwcMergeBindingVersion: Number(binding.lwcMergeBindingVersion)
        },
        repository: {
            repoUrl: deploymentPackage.repoUrl,
            canonicalRepo: packageRepo,
            sourceBranch,
            destinationBranch:
                deploymentPackage.destinationBranch || session.destinationBranch
        },
        comparisonId,
        deploymentPlanId,
        apexMergeBinding
    };
}

function loadSuccessfulValidationBinding(validatedValidationId) {
    const job = deploymentValidationStatusStore.getJob(
        String(validatedValidationId || '').trim()
    );

    if (!job) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_FOUND,
            'Referenced validation record was not found or has expired.'
        );
    }

    if (job.status !== deploymentValidationStatusStore.STATUS.COMPLETED) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete successfully.'
        );
    }

    const binding = job.result?.lwcValidationBinding;

    if (!binding || binding.status !== 'COMPLETED') {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation is not eligible LWC binding evidence.'
        );
    }

    if (job.result?.deploymentExecution?.success === true) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_DEPLOY_ALREADY_RUN,
            'Referenced validation already executed an actual deployment.'
        );
    }

    if (!isCheckOnlySuccess(job.result?.checkOnlyDeployment)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete a successful check-only validation.'
        );
    }

    return { job, binding };
}

function assertBindingRecordsMatch(liveContext, storedBinding) {
    const compareFields = [
        'validatedSourceCommitSha',
        'comparisonId',
        'deploymentPlanId',
        'canonicalRepo',
        'sourceBranch',
        'destinationBranch',
        'lwcMergeSessionId',
        'lwcManifestId',
        'publicationId',
        'manifestDigest',
        'lwcMergeBindingVersion',
        'scopeFingerprint',
        'destinationOrgId'
    ];

    for (const field of compareFields) {
        const live = normalizeComparable(liveContext.bindingRequest?.[field]) ??
            normalizeComparable(liveContext[field]);
        const stored = normalizeComparable(storedBinding[field]);

        if (field === 'canonicalRepo') {
            const liveRepo =
                liveContext.repository?.canonicalRepo || liveContext.canonicalRepo;
            if (normalizeComparable(liveRepo) !== stored) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
                    `Validation binding repository mismatch (${field}).`
                );
            }
            continue;
        }

        if (field === 'destinationOrgId') {
            if (
                normalizeComparable(liveContext.verifiedDestinationOrgId) !==
                stored
            ) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
                    'Validation binding destination org mismatch.'
                );
            }
            continue;
        }

        const resolvedLive =
            field === 'validatedSourceCommitSha'
                ? liveContext.authoritativeSourceCommitSha
                : field === 'comparisonId'
                  ? liveContext.comparisonId
                  : field === 'deploymentPlanId'
                    ? liveContext.deploymentPlanId
                    : field === 'sourceBranch'
                      ? liveContext.repository?.sourceBranch
                      : field === 'destinationBranch'
                      ? liveContext.repository?.destinationBranch
                      : field === 'scopeFingerprint'
                        ? liveContext.scopeFingerprint
                        : liveContext.bindingRequest?.[field];

        if (normalizeComparable(resolvedLive) !== stored) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
                `Validation binding mismatch (${field}).`
            );
        }
    }

    const liveApex = liveContext.apexMergeBinding ?? null;
    const storedApex = storedBinding.apexMergeBinding ?? null;

    if (JSON.stringify(liveApex) !== JSON.stringify(storedApex)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
            'Validation binding Apex identity mismatch.'
        );
    }

    if (storedBinding.combinedSourceRecovery?.verificationGrantId) {
        const liveRecovery = liveContext.combinedSourceRecovery || null;
        const storedRecovery = storedBinding.combinedSourceRecovery;

        if (
            !liveRecovery ||
            liveRecovery.verificationGrantId !==
                storedRecovery.verificationGrantId ||
            normalizeComparable(liveRecovery.verifiedDeploymentSourceCommitSha) !==
                normalizeComparable(storedRecovery.verifiedDeploymentSourceCommitSha)
        ) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
                'Validation binding combined source recovery mismatch.'
            );
        }
    }

    const liveHistorical = normalizeComparable(
        liveContext.historicalLwcPublicationCommitSha
    );
    const storedHistorical = normalizeComparable(
        storedBinding.historicalLwcPublicationCommitSha
    );

    if (storedHistorical && liveHistorical !== storedHistorical) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.VALIDATION_BINDING_MISMATCH,
            'Validation binding historical LWC publication commit mismatch.'
        );
    }
}

function normalizeComparable(value) {
    if (value === undefined || value === null) {
        return null;
    }

    if (typeof value === 'string' && /^[0-9a-f]+$/i.test(value.trim())) {
        return value.trim().toLowerCase();
    }

    return String(value).trim();
}

async function assertImmutableSourceCommitAtRepo({
    repoPath,
    sourceBranch,
    sourceCommitSha
}) {
    const {
        assertRemoteBranchHeadMatches,
        assertCommitExists,
        resolveImmutableSourceCommit
    } = require('./deploymentWorkspace.service');

    await assertRemoteBranchHeadMatches(repoPath, sourceBranch, sourceCommitSha);
    await assertCommitExists(repoPath, sourceCommitSha);

    const actual = await resolveImmutableSourceCommit(
        repoPath,
        sourceBranch,
        sourceCommitSha
    );

    if (actual !== normalizeHexLower(sourceCommitSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.WORKSPACE_COMMIT_MISMATCH,
            'Immutable source commit verification failed.'
        );
    }

    return actual;
}

async function prepareLwcValidationBindingGate({
    deploymentPackage,
    deploymentMode,
    refreshToken,
    instanceUrl,
    orgId,
    profileOnlyMinimalPackage
}) {
    const {
        isRestoredSourceAdmissionRequest,
        verifyRestoredSourceAdmission,
        assertRestoredSourceValidationRecordMatches
    } = require('./deploymentRestoredSourceAdmission.service');

    if (profileOnlyMinimalPackage === true && isCompleteLwcBindingRequest(deploymentPackage)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PROFILE_ONLY_INCOMPATIBLE,
            'LWC publication binding cannot be combined with profile-only minimal validation.'
        );
    }

    if (profileOnlyMinimalPackage === true && isRestoredSourceAdmissionRequest(deploymentPackage)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PROFILE_ONLY_INCOMPATIBLE,
            'Restored-source admission cannot be combined with profile-only minimal validation.'
        );
    }

    if (isRestoredSourceAdmissionRequest(deploymentPackage)) {
        if (hasPartialLwcBindingFields(deploymentPackage)) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.INCOMPLETE_LWC_BINDING,
                'Restored-source admission cannot be combined with a partial LWC publication binding.',
                { reason: 'RESTORED_SOURCE_CONFLICT' }
            );
        }

        if (isCompleteLwcBindingRequest(deploymentPackage)) {
            const { RESTORED_SOURCE_ERROR } = require('./deploymentRestoredSourceAdmission.service');

            throw new DeploymentLwcBindingError(
                RESTORED_SOURCE_ERROR.CONFLICT_WITH_PUBLICATION_BINDING,
                'Restored-source admission cannot be combined with an active LWC publication binding.'
            );
        }

        const workspaceSourceCommitSha =
            resolveOptionalPinnedSourceCommitSha(deploymentPackage);
        const context = await verifyRestoredSourceAdmission({
            deploymentPackage,
            refreshToken,
            instanceUrl,
            orgId
        });

        if (deploymentMode === 'DEPLOY') {
            assertRestoredSourceValidationRecordMatches(deploymentPackage, context);
        } else if (deploymentPackage.validatedValidationId) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.INVALID_LWC_BINDING,
                'validatedValidationId is only permitted for deploymentMode DEPLOY.'
            );
        }

        return {
            active: false,
            restoredSourceActive: true,
            context,
            workspaceSourceCommitSha: context.authoritativeSourceCommitSha
        };
    }

    const bindingRequested = assertBindingRequestContract(deploymentPackage);

    if (!bindingRequested) {
        const workspaceSourceCommitSha =
            resolveOptionalPinnedSourceCommitSha(deploymentPackage);

        if (workspaceSourceCommitSha && deploymentMode === 'DEPLOY') {
            const {
                assertOrdinaryPinnedRecordNotRestored
            } = require('./deploymentRestoredSourceAdmission.service');

            assertOrdinaryPinnedRecordNotRestored(deploymentPackage);
            assertPinnedSourceValidationRecordMatches(
                deploymentPackage,
                workspaceSourceCommitSha
            );
        } else if (
            deploymentMode === 'DEPLOY' &&
            deploymentPackage.validatedValidationId
        ) {
            const {
                assertOrdinaryPinnedRecordNotRestored
            } = require('./deploymentRestoredSourceAdmission.service');

            assertOrdinaryPinnedRecordNotRestored(deploymentPackage);
        }

        if (
            workspaceSourceCommitSha &&
            deploymentPackage.validatedValidationId &&
            deploymentMode !== 'DEPLOY'
        ) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.INVALID_LWC_BINDING,
                'validatedValidationId is only permitted for deploymentMode DEPLOY.'
            );
        }

        return {
            active: false,
            context: null,
            workspaceSourceCommitSha
        };
    }

    const context = await verifyAuthoritativePublicationBinding({
        deploymentPackage,
        refreshToken,
        instanceUrl,
        orgId
    });

    if (deploymentMode === 'DEPLOY') {
        const validationId = deploymentPackage.validatedValidationId;

        if (!validationId) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.MISSING_VALIDATED_VALIDATION_ID,
                'validatedValidationId is required for LWC-bound deployment.'
            );
        }

        const { binding: storedBinding } =
            loadSuccessfulValidationBinding(validationId);

        if (storedBinding.contentFingerprint) {
            context.expectedContentFingerprint = storedBinding.contentFingerprint;
        }

        assertBindingRecordsMatch(
            {
                ...context,
                bindingRequest: {
                    ...context.bindingRequest,
                    validatedSourceCommitSha: context.authoritativeSourceCommitSha
                }
            },
            storedBinding
        );

        context.validatedValidationId = validationId;
        context.priorValidationBinding = storedBinding;
    } else if (deploymentPackage.validatedValidationId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.INVALID_LWC_BINDING,
            'validatedValidationId is only permitted for deploymentMode DEPLOY.'
        );
    }

    return {
        active: true,
        context,
        workspaceSourceCommitSha: context.authoritativeSourceCommitSha
    };
}

function buildCompletedValidationBindingRecord({
    validationId,
    context,
    orgId,
    generatedDeploymentPackage,
    validatedSourceCommitSha,
    checkOnlyDeployment,
    deploymentReadiness,
    deploymentExecution
}) {
    if (deploymentExecution?.success === true) {
        return null;
    }

    if (!isCheckOnlySuccess(checkOnlyDeployment)) {
        return null;
    }

    if (deploymentReadiness?.canDeploy !== true) {
        return null;
    }

    if (!validatedSourceCommitSha || !validationId) {
        return null;
    }

    return {
        status: 'COMPLETED',
        validationId,
        validationMode: 'CHECK_ONLY',
        destinationOrgId: normalizeOrgId(orgId),
        comparisonId: context.comparisonId,
        deploymentPlanId: context.deploymentPlanId,
        canonicalRepo: context.repository.canonicalRepo,
        repoUrl: context.repository.repoUrl,
        sourceBranch: context.repository.sourceBranch,
        destinationBranch: context.repository.destinationBranch,
        validatedSourceCommitSha,
        lwcMergeSessionId: context.bindingRequest.lwcMergeSessionId,
        lwcManifestId: context.bindingRequest.lwcManifestId,
        publicationId: context.bindingRequest.publicationId,
        manifestDigest: context.bindingRequest.manifestDigest,
        lwcMergeBindingVersion: context.bindingRequest.lwcMergeBindingVersion,
        apexMergeBinding: context.apexMergeBinding || null,
        scopeFingerprint: context.scopeFingerprint,
        contentFingerprint: computeDeploymentContentFingerprint(
            generatedDeploymentPackage
        ),
        historicalLwcPublicationCommitSha:
            context.historicalLwcPublicationCommitSha || null,
        combinedSourceRecovery: context.combinedSourceRecovery || null,
        recordedAt: new Date().toISOString()
    };
}

async function assertDeployBindingStillValid({
    context,
    deploymentPackage,
    repoPath,
    refreshToken,
    instanceUrl,
    orgId,
    generatedDeploymentPackage
}) {
    await verifyAuthoritativePublicationBinding({
        deploymentPackage,
        refreshToken,
        instanceUrl,
        orgId
    });

    await assertImmutableSourceCommitAtRepo({
        repoPath,
        sourceBranch: context.repository.sourceBranch,
        sourceCommitSha: context.authoritativeSourceCommitSha
    });

    const currentScope = computeDeploymentScopeFingerprint(deploymentPackage);

    if (
        context.priorValidationBinding?.scopeFingerprint &&
        currentScope !== context.priorValidationBinding.scopeFingerprint
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.SCOPE_MISMATCH,
            'Selected metadata scope changed since the validated request.'
        );
    }

    if (
        context.priorValidationBinding?.contentFingerprint &&
        generatedDeploymentPackage
    ) {
        const currentContent =
            computeDeploymentContentFingerprint(generatedDeploymentPackage);

        if (currentContent !== context.priorValidationBinding.contentFingerprint) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.SCOPE_MISMATCH,
                'Generated deployment package content changed since the validated request.'
            );
        }
    }
}

function attachBindingCredentials(context, { refreshToken, instanceUrl, orgId }) {
    context._refreshToken = refreshToken;
    context._instanceUrl = instanceUrl;
    context._orgId = orgId;
}

module.exports = {
    LWC_MERGE_BINDING_VERSION,
    BINDING_ERROR,
    DeploymentLwcBindingError,
    buildBindingBlockedEnvelope,
    assertBindingRequestContract,
    isCompleteLwcBindingRequest,
    hasPartialLwcBindingFields,
    verifyAuthoritativePublicationBinding,
    assertPublicationEvidenceEligible,
    loadSuccessfulValidationBinding,
    prepareLwcValidationBindingGate,
    assertImmutableSourceCommitAtRepo,
    buildCompletedValidationBindingRecord,
    assertDeployBindingStillValid,
    attachBindingCredentials,
    computeDeploymentScopeFingerprint,
    computeDeploymentContentFingerprint,
    resolveOptionalPinnedSourceCommitSha,
    assertPinnedSourceValidationRecordMatches,
    APPROVED_LWC_MERGE_REPOSITORY_URL,
    verifyAuthenticatedDestinationOrg,
    resolveAuthoritativeObservedRemoteHead,
    canonicalRepoIdentity,
    normalizeHexLower,
    isGitObjectId,
    normalizeApexMergeBindingIdentity
};