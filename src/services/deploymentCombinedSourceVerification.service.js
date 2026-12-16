'use strict';

const crypto = require('crypto');

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    verifyAuthenticatedDestinationOrg,
    canonicalRepoIdentity,
    normalizeHexLower,
    isGitObjectId,
    assertPublicationEvidenceEligible,
    resolveAuthoritativeObservedRemoteHead
} = require('./deploymentLwcValidationBinding.service');
const { orgIdsMatch } = require('./deploymentOrgLock/destinationOrgIdentity.service');
const { getApprovedLwcMergeRepositoryCanonical } = require('./lwcMerge/lwcMergePublishAuth.util');
const { getSession: getLwcSession, SESSION_STATUS: LWC_SESSION_STATUS } = require('./lwcMerge/lwcMergeSession.store');
const {
    getSession: getApexSession,
    SESSION_STATUS: APEX_SESSION_STATUS
} = require('./apexMerge/mergeSession.store');
const { PUBLISH_STATE: APEX_PUBLISH_STATE } = require('./apexMerge/apexMergePublish.service');
const {
    readTreeEntryAtRef: defaultReadTreeEntryAtRef
} = require('./lwcMerge/lwcMergePublishGit.util');

let readTreeEntryAtRef = defaultReadTreeEntryAtRef;
const {
    generateGrantId,
    putGrant,
    getGrant,
    buildGrantExpiryIso
} = require('./deploymentCombinedSourceVerification.store');

let pathInventoryVerifier = verifyLwcPathInventoryAtCommit;
let remoteHeadVerifier = assertRemoteHeadMatchesCandidate;
let apexArtifactsVerifier = verifyApexManifestArtifactsAtCommit;
let repositoryPreparer = null;

function setPathInventoryVerifierForTests(fn) {
    pathInventoryVerifier =
        typeof fn === 'function' ? fn : verifyLwcPathInventoryAtCommit;
}

function resetPathInventoryVerifierForTests() {
    pathInventoryVerifier = verifyLwcPathInventoryAtCommit;
}

function setCombinedGitVerificationForTests(overrides = {}) {
    if (overrides.pathInventoryVerifier) {
        pathInventoryVerifier = overrides.pathInventoryVerifier;
    }

    if (overrides.remoteHeadVerifier) {
        remoteHeadVerifier = overrides.remoteHeadVerifier;
    }

    if (overrides.apexArtifactsVerifier) {
        apexArtifactsVerifier = overrides.apexArtifactsVerifier;
    }

    if (overrides.prepareRepository) {
        repositoryPreparer = overrides.prepareRepository;
    }
}

function resetCombinedGitVerificationForTests() {
    pathInventoryVerifier = verifyLwcPathInventoryAtCommit;
    remoteHeadVerifier = assertRemoteHeadMatchesCandidate;
    apexArtifactsVerifier = verifyApexManifestArtifactsAtCommit;
    repositoryPreparer = null;
    readTreeEntryAtRef = defaultReadTreeEntryAtRef;
}

function setReadTreeEntryAtRefForTests(fn) {
    readTreeEntryAtRef =
        typeof fn === 'function' ? fn : defaultReadTreeEntryAtRef;
}

async function resolveRepositoryPath(repoUrl) {
    if (typeof repositoryPreparer === 'function') {
        return repositoryPreparer(repoUrl);
    }

    const { prepareRepository } = require('./deploymentWorkspace.service');

    return prepareRepository(repoUrl);
}

function normalizeApexBinding(manifest = {}) {
    const mergeManifestId = String(manifest.mergeManifestId || '').trim();
    const mergeSessionId = String(manifest.mergeSessionId || '').trim();

    if (!mergeManifestId || !mergeSessionId) {
        return null;
    }

    return { mergeManifestId, mergeSessionId };
}

function assertCorrelationMatch(session, comparisonId, deploymentPlanId) {
    if (String(session.comparisonId) !== String(comparisonId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMPARISON_MISMATCH,
            'comparisonId does not match the preserved merge session.'
        );
    }

    if (String(session.deploymentPlanId) !== String(deploymentPlanId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.PLAN_MISMATCH,
            'deploymentPlanId does not match the preserved merge session.'
        );
    }
}

function loadEligibleLwcSession(binding, deploymentPackage) {
    const session = getLwcSession(binding.lwcMergeSessionId);

    if (!session) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.SESSION_NOT_FOUND,
            'LWC merge session was not found or has expired.'
        );
    }

    if (session.status !== LWC_SESSION_STATUS.SEALED || !session.manifest) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.SESSION_NOT_SEALED,
            'LWC merge session is not sealed.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId || deploymentPackage.metadataComparisonId;
    const deploymentPlanId = deploymentPackage.deploymentPlanId;

    assertCorrelationMatch(session, comparisonId, deploymentPlanId);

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

    return { session, publication, sourceBranch, packageRepo };
}

function assertApexMergeEvidenceNotSuperseded(
    apexBinding,
    deploymentPackage,
    { requireLiveSession = true } = {}
) {
    if (!apexBinding) {
        return null;
    }

    const session = getApexSession(apexBinding.mergeSessionId);

    if (!session) {
        if (requireLiveSession) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.APEX_SESSION_NOT_FOUND,
                'Apex merge session was not found or has expired.'
            );
        }

        return null;
    }

    if (session.status === APEX_SESSION_STATUS.REVERTED) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_EVIDENCE_SUPERSEDED,
            'Apex merge session has been reverted and cannot authorize deployment.',
            { mergeSessionId: session.mergeSessionId }
        );
    }

    if (session.manifest?.deploymentEvidenceSuperseded === true) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_EVIDENCE_SUPERSEDED,
            'Apex sealed deployment evidence was superseded.',
            {
                mergeSessionId: session.mergeSessionId,
                supersededReason: session.manifest.supersededReason || null
            }
        );
    }

    if (session.status !== APEX_SESSION_STATUS.SEALED || !session.manifest) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_SESSION_NOT_SEALED,
            'Apex merge session must be sealed for deployment admission.'
        );
    }

    if (session.manifest.mergeManifestId !== apexBinding.mergeManifestId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_MANIFEST_MISMATCH,
            'apexMergeManifest mergeManifestId does not match the live sealed Apex session.'
        );
    }

    if (session.manifest.mergeSessionId !== apexBinding.mergeSessionId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_MANIFEST_MISMATCH,
            'apexMergeManifest mergeSessionId does not match the live sealed Apex session.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId || deploymentPackage.metadataComparisonId;
    const deploymentPlanId = deploymentPackage.deploymentPlanId;

    assertCorrelationMatch(session, comparisonId, deploymentPlanId);

    const publish = session.publish || {};

    if (publish.publishState !== APEX_PUBLISH_STATE.PUBLISHED) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_PUBLICATION_NOT_ELIGIBLE,
            'Apex merge session does not have a successful publication for deployment admission.',
            { publishState: publish.publishState || null }
        );
    }

    const publishedSha = normalizeHexLower(publish.publishedCommitSha);

    if (!isGitObjectId(publishedSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.APEX_PUBLICATION_NOT_ELIGIBLE,
            'Apex publication is missing publishedCommitSha evidence.'
        );
    }

    return session;
}

function assertLiveApexSessionEligible(apexBinding, deploymentPackage, candidateSha) {
    if (!apexBinding) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_APEX_EVIDENCE_REQUIRED,
            'apexMergeManifest with mergeSessionId and mergeManifestId is required for combined source recovery.'
        );
    }

    const session = assertApexMergeEvidenceNotSuperseded(apexBinding, deploymentPackage);
    const publishedSha = normalizeHexLower(session.publish?.publishedCommitSha);

    if (publishedSha !== normalizeHexLower(candidateSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_APEX_COMMIT_MISMATCH,
            'Candidate source commit does not match the authoritative new Apex publication SHA.',
            { candidateSha, apexPublishedCommitSha: publishedSha }
        );
    }

    return session;
}

function isExplicitCombinedSourceRecoveryAdmission(deploymentPackage, historicalSha, requestedSha) {
    const recovery = deploymentPackage.combinedSourceRecovery;

    if (!recovery || recovery.requested !== true) {
        return false;
    }

    const candidateSha = normalizeHexLower(
        recovery.candidateSourceCommitSha || deploymentPackage.sourceCommitSha
    );

    if (!isGitObjectId(candidateSha) || candidateSha === historicalSha) {
        return false;
    }

    return candidateSha === requestedSha;
}

async function verifyApexManifestArtifactsAtCommit(apexSession, repoPath, candidateSha) {
    const manifest = apexSession.manifest;

    for (const unit of manifest.units || []) {
        const liveUnit = (apexSession.classes || []).find(
            (entry) => entry.metadataName === unit.metadataName
        );

        if (!liveUnit) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.COMBINED_APEX_ARTIFACT_DRIFT,
                `Apex class ${unit.metadataName} is missing from the sealed session.`,
                { metadataName: unit.metadataName }
            );
        }

        for (const role of ['cls', 'metaXml']) {
            const descriptor = unit.artifacts?.[role];
            const content =
                role === 'cls'
                    ? liveUnit.artifacts?.cls?.content
                    : liveUnit.artifacts?.metaXml?.content;
            const filePath =
                role === 'cls' ? unit.filePath : unit.metaXmlPath;

            if (!descriptor?.sha256 || !filePath) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_APEX_ARTIFACT_DRIFT,
                    `Apex manifest descriptor missing for ${unit.metadataName} (${role}).`,
                    { metadataName: unit.metadataName, role }
                );
            }

            const expected = normalizeHexLower(descriptor.sha256);
            const sessionHash = crypto
                .createHash('sha256')
                .update(String(content ?? ''), 'utf8')
                .digest('hex');

            if (sessionHash !== expected) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_APEX_ARTIFACT_DRIFT,
                    `Apex session artifact hash mismatch for ${unit.metadataName} (${role}).`,
                    { metadataName: unit.metadataName, role }
                );
            }

            const atCommit = await readTreeEntryAtRef(
                repoPath,
                candidateSha,
                filePath.replace(/\\/g, '/')
            );

            if (!atCommit.exists) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_APEX_ARTIFACT_DRIFT,
                    `Apex file missing at candidate commit for ${unit.metadataName}.`,
                    { metadataName: unit.metadataName, filePath }
                );
            }

            if (normalizeHexLower(atCommit.sha256) !== expected) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_APEX_ARTIFACT_DRIFT,
                    `Apex file content at candidate commit does not match sealed manifest for ${unit.metadataName}.`,
                    {
                        metadataName: unit.metadataName,
                        filePath,
                        expectedSha256: expected,
                        actualSha256: atCommit.sha256
                    }
                );
            }
        }
    }
}

async function verifyLwcPathInventoryAtCommit(publication, repoPath, candidateSha) {
    const inventory = publication.pathInventory;

    if (!Array.isArray(inventory) || !inventory.length) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_LWC_INVENTORY_UNAVAILABLE,
            'LWC publication path inventory is required for combined source verification.'
        );
    }

    for (const entry of inventory) {
        const relativePath = String(entry.relativePath || '')
            .trim()
            .replace(/\\/g, '/');

        if (!relativePath) {
            continue;
        }

        const atCommit = await readTreeEntryAtRef(
            repoPath,
            candidateSha,
            relativePath
        );
        const deleted = entry.deleted === true || entry.postPublishExists === false;
        const expectedSha = normalizeHexLower(entry.postPublishSha256);

        if (deleted) {
            if (atCommit.exists) {
                throw new DeploymentLwcBindingError(
                    BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT,
                    'Deleted LWC path still exists at candidate source commit.',
                    { relativePath }
                );
            }

            continue;
        }

        if (!expectedSha) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.COMBINED_LWC_INVENTORY_UNAVAILABLE,
                'LWC path inventory entry is missing postPublishSha256.',
                { relativePath }
            );
        }

        if (!atCommit.exists) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT,
                'Expected LWC path is missing at candidate source commit.',
                { relativePath, expectedSha256: expectedSha }
            );
        }

        if (normalizeHexLower(atCommit.sha256) !== expectedSha) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.COMBINED_LWC_ARTIFACT_DRIFT,
                'LWC file content at candidate commit does not match publication inventory.',
                {
                    relativePath,
                    expectedSha256: expectedSha,
                    actualSha256: atCommit.sha256
                }
            );
        }
    }
}

function buildIntegrityDigest(payload) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex');
}

async function assertRemoteHeadMatchesCandidate(repoPath, sourceBranch, candidateSha) {
    const { assertRemoteBranchHeadMatches } = require('./deploymentWorkspace.service');

    try {
        await assertRemoteBranchHeadMatches(repoPath, sourceBranch, candidateSha);
    } catch (error) {
        if (
            error?.code === BINDING_ERROR.STALE_SOURCE_COMMIT ||
            error?.code === 'LWC_BINDING_STALE_SOURCE_COMMIT'
        ) {
            throw new DeploymentLwcBindingError(
                BINDING_ERROR.STALE_SOURCE_COMMIT,
                error.message,
                error.details || {}
            );
        }

        throw error;
    }
}

async function performCombinedGitVerification({
    repoPath,
    sourceBranch,
    candidateSha,
    publication,
    apexSession
}) {
    await remoteHeadVerifier(repoPath, sourceBranch, candidateSha);
    await pathInventoryVerifier(publication, repoPath, candidateSha);
    await apexArtifactsVerifier(apexSession, repoPath, candidateSha);
}

function resolveCombinedRecoveryRequest(deploymentPackage) {
    const recovery = deploymentPackage.combinedSourceRecovery;

    if (!recovery || recovery.requested !== true) {
        return null;
    }

    const candidateSourceCommitSha = normalizeHexLower(
        recovery.candidateSourceCommitSha || deploymentPackage.sourceCommitSha
    );

    if (!isGitObjectId(candidateSourceCommitSha)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.MALFORMED_SOURCE_COMMIT_SHA,
            'combinedSourceRecovery.candidateSourceCommitSha must be a 40-character Git commit SHA.'
        );
    }

    if (
        normalizeHexLower(deploymentPackage.sourceCommitSha) !==
        candidateSourceCommitSha
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'deploymentPackage.sourceCommitSha must equal combinedSourceRecovery.candidateSourceCommitSha.'
        );
    }

    return { candidateSourceCommitSha };
}

function assertGrantMatchesPackage(grant, {
    deploymentPackage,
    binding,
    apexBinding,
    candidateSha,
    verifiedDestinationOrgId
}) {
    if (!grant) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_NOT_FOUND,
            'Combined source verification grant was not found or has expired.'
        );
    }

    const verificationGrantId = String(
        deploymentPackage.combinedSourceRecovery?.verificationGrantId || ''
    ).trim();

    if (!verificationGrantId || grant.grantId !== verificationGrantId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'combinedSourceRecovery.verificationGrantId does not match an active verification grant.'
        );
    }

    if (normalizeHexLower(grant.verifiedDeploymentSourceCommitSha) !== candidateSha) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant candidate commit does not match deployment sourceCommitSha.'
        );
    }

    if (grant.lwcMergeSessionId !== binding.lwcMergeSessionId) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant LWC session does not match binding.'
        );
    }

    if (JSON.stringify(grant.apexMergeBinding) !== JSON.stringify(apexBinding)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant Apex identity does not match deployment package.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId || deploymentPackage.metadataComparisonId;

    if (String(grant.comparisonId) !== String(comparisonId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant comparisonId mismatch.'
        );
    }

    if (String(grant.deploymentPlanId) !== String(deploymentPackage.deploymentPlanId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant deploymentPlanId mismatch.'
        );
    }

    if (!orgIdsMatch(grant.destinationOrgId, verifiedDestinationOrgId)) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_MISMATCH,
            'Verification grant destination org mismatch.'
        );
    }
}

async function verifyCombinedDeploymentSource({
    refreshToken,
    instanceUrl,
    orgId,
    deploymentPackage
}) {
    const binding = deploymentPackage.lwcMergePublicationBinding;

    if (!binding) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.INCOMPLETE_LWC_BINDING,
            'lwcMergePublicationBinding is required for combined source verification.'
        );
    }

    const recoveryRequest = resolveCombinedRecoveryRequest(deploymentPackage);

    if (!recoveryRequest) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.COMBINED_RECOVERY_REQUIRED,
            'combinedSourceRecovery.requested must be true for combined source verification.'
        );
    }

    const verifiedDestinationOrgId = await verifyAuthenticatedDestinationOrg(
        refreshToken,
        instanceUrl,
        orgId
    );

    const { session, publication, sourceBranch } = loadEligibleLwcSession(
        binding,
        deploymentPackage
    );

    if (
        session.ownerVerifiedOrgId &&
        String(session.ownerVerifiedOrgId).toUpperCase() !==
            String(verifiedDestinationOrgId).toUpperCase()
    ) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.ORG_IDENTITY_MISMATCH,
            'Authenticated destination org does not match the LWC session owner.'
        );
    }

    const historicalLwcPublicationCommitSha =
        resolveAuthoritativeObservedRemoteHead(publication);
    const candidateSha = recoveryRequest.candidateSourceCommitSha;
    const apexBinding = normalizeApexBinding(deploymentPackage.apexMergeManifest);

    if (candidateSha === historicalLwcPublicationCommitSha) {
        throw new DeploymentLwcBindingError(
            BINDING_ERROR.OBSOLETE_PUBLICATION_COMMIT,
            'Candidate commit equals the historical LWC publication SHA; use ordinary LWC binding without combined recovery.',
            { historicalLwcPublicationCommitSha, candidateSha }
        );
    }

    const apexSession = assertLiveApexSessionEligible(
        apexBinding,
        deploymentPackage,
        candidateSha
    );

    const repoPath = await resolveRepositoryPath(deploymentPackage.repoUrl);

    await performCombinedGitVerification({
        repoPath,
        sourceBranch,
        candidateSha,
        publication,
        apexSession
    });

    const integrityPayload = {
        candidateSha,
        historicalLwcPublicationCommitSha,
        apexMergeBinding: apexBinding,
        lwcMergeSessionId: binding.lwcMergeSessionId,
        lwcManifestId: binding.lwcManifestId,
        publicationId: binding.publicationId,
        manifestDigest: normalizeHexLower(binding.manifestDigest),
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        canonicalRepo: canonicalRepoIdentity(deploymentPackage.repoUrl),
        sourceBranch
    };

    const grant = putGrant({
        grantId: generateGrantId(),
        verifiedDeploymentSourceCommitSha: candidateSha,
        historicalLwcPublicationCommitSha,
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        canonicalRepo: integrityPayload.canonicalRepo,
        sourceBranch,
        destinationBranch:
            deploymentPackage.destinationBranch || session.destinationBranch,
        lwcMergeSessionId: binding.lwcMergeSessionId,
        lwcManifestId: binding.lwcManifestId,
        publicationId: binding.publicationId,
        manifestDigest: integrityPayload.manifestDigest,
        lwcMergeBindingVersion: Number(binding.lwcMergeBindingVersion),
        apexMergeBinding: apexBinding,
        combinedSourceIntegrityDigest: buildIntegrityDigest(integrityPayload),
        destinationOrgId: verifiedDestinationOrgId,
        createdAt: new Date().toISOString(),
        expiresAt: buildGrantExpiryIso()
    });

    return {
        success: true,
        combinedSourceVerification: {
            status: 'VERIFIED',
            verificationGrantId: grant.grantId,
            verifiedDeploymentSourceCommitSha: candidateSha,
            historicalLwcPublicationCommitSha,
            apexMergeBinding: apexBinding,
            historicalLwcPublication: {
                lwcMergeSessionId: binding.lwcMergeSessionId,
                publicationId: binding.publicationId,
                observedRemoteHeadSha: historicalLwcPublicationCommitSha
            },
            combinedSourceIntegrityDigest: grant.combinedSourceIntegrityDigest,
            expiresAt: grant.expiresAt
        }
    };
}

function resolveActiveCombinedRecoveryGrant({
    deploymentPackage,
    binding,
    apexBinding,
    candidateSha,
    verifiedDestinationOrgId
}) {
    const recovery = deploymentPackage.combinedSourceRecovery;

    if (!recovery?.verificationGrantId) {
        return null;
    }

    const grant = getGrant(recovery.verificationGrantId);

    try {
        assertGrantMatchesPackage(grant, {
            deploymentPackage,
            binding,
            apexBinding,
            candidateSha,
            verifiedDestinationOrgId
        });
    } catch (error) {
        throw error;
    }

    return grant;
}

async function revalidateCombinedRecoveryArtifacts({
    grant,
    deploymentPackage,
    publication,
    apexBinding
}) {
    const apexSession = assertLiveApexSessionEligible(
        apexBinding,
        deploymentPackage,
        grant.verifiedDeploymentSourceCommitSha
    );

    const repoPath = await resolveRepositoryPath(deploymentPackage.repoUrl);
    const sourceBranch =
        deploymentPackage.sourceBranch || deploymentPackage.branch;

    await performCombinedGitVerification({
        repoPath,
        sourceBranch,
        candidateSha: grant.verifiedDeploymentSourceCommitSha,
        publication,
        apexSession
    });
}

module.exports = {
    verifyCombinedDeploymentSource,
    resolveActiveCombinedRecoveryGrant,
    revalidateCombinedRecoveryArtifacts,
    assertApexMergeEvidenceNotSuperseded,
    assertLiveApexSessionEligible,
    isExplicitCombinedSourceRecoveryAdmission,
    verifyLwcPathInventoryAtCommit,
    verifyApexManifestArtifactsAtCommit,
    setPathInventoryVerifierForTests,
    resetPathInventoryVerifierForTests,
    setCombinedGitVerificationForTests,
    resetCombinedGitVerificationForTests,
    setReadTreeEntryAtRefForTests,
    normalizeApexBinding
};