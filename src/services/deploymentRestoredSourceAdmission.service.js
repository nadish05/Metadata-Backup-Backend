'use strict';

const crypto = require('crypto');

const {
    BINDING_ERROR,
    DeploymentLwcBindingError,
    verifyAuthenticatedDestinationOrg,
    canonicalRepoIdentity,
    normalizeHexLower,
    isGitObjectId,
    computeDeploymentScopeFingerprint,
    computeDeploymentContentFingerprint,
    normalizeApexMergeBindingIdentity
} = require('./deploymentLwcValidationBinding.service');
const { getApprovedLwcMergeRepositoryCanonical } = require('./lwcMerge/lwcMergePublishAuth.util');
const {
    getSession: getLwcSession,
    SESSION_STATUS: LWC_SESSION_STATUS
} = require('./lwcMerge/lwcMergeSession.store');
const {
    getSession: getApexSession,
    SESSION_STATUS: APEX_SESSION_STATUS
} = require('./apexMerge/mergeSession.store');
const { PUBLISH_STATE: APEX_PUBLISH_STATE } = require('./apexMerge/apexMergePublish.service');
const { REVERT_STATE: APEX_REVERT_STATE } = require('./apexMerge/apexMergeRevertPublish.service');
const { buildRevertUnits } = require('./apexMerge/apexMergeRevertPublish.service');
const { buildRevertPathInventory } = require('./lwcMerge/lwcMergeRevertPublish.service');
const {
    publicationBlocksBlindRetry,
    revertHasVerifiedCurrentPaths,
    publicationHasVerifiedCurrentPaths
} = require('./lwcMerge/lwcMergePublishEvidence.util');
const {
    LWC_PUBLISH_STATE,
    LWC_REVERT_STATE
} = require('./lwcMerge/lwcMergePublish.state');
const {
    readTreeEntryAtRef: defaultReadTreeEntryAtRef
} = require('./lwcMerge/lwcMergePublishGit.util');
const deploymentValidationStatusStore = require('./deploymentValidationStatus.store');
const { isCheckOnlySuccess } = require('./deploymentCheckOnlyGate.service');
const { orgIdsMatch } = require('./deploymentOrgLock/destinationOrgIdentity.service');

const ADMISSION_MODE = 'RESTORED_SOURCE';

const PUBLICATION_ROLE = Object.freeze({
    SKIPPED: 'SKIPPED',
    REVERTED: 'REVERTED',
    SURVIVING_PUBLICATION: 'SURVIVING_PUBLICATION'
});

const RESTORED_SOURCE_ERROR = Object.freeze({
    CONFLICT_WITH_PUBLICATION_BINDING:
        'RESTORED_SOURCE_CONFLICT_WITH_PUBLICATION_BINDING',
    CONFLICT_WITH_COMBINED_RECOVERY:
        'RESTORED_SOURCE_CONFLICT_WITH_COMBINED_RECOVERY',
    INVALID_REQUEST: 'RESTORED_SOURCE_INVALID_REQUEST',
    INCOMPLETE_REQUEST: 'RESTORED_SOURCE_INCOMPLETE_REQUEST',
    SESSION_NOT_FOUND: 'RESTORED_SOURCE_SESSION_NOT_FOUND',
    SESSION_NOT_SEALED: 'RESTORED_SOURCE_SESSION_NOT_SEALED',
    IDENTITY_MISMATCH: 'RESTORED_SOURCE_IDENTITY_MISMATCH',
    REVERT_NOT_CONFIRMED: 'RESTORED_SOURCE_REVERT_NOT_CONFIRMED',
    REVERT_UNCERTAIN: 'RESTORED_SOURCE_REVERT_UNCERTAIN',
    PUBLICATION_NOT_ELIGIBLE: 'RESTORED_SOURCE_PUBLICATION_NOT_ELIGIBLE',
    STALE_PUBLICATION_PIN: 'RESTORED_SOURCE_STALE_PUBLICATION_PIN',
    STALE_SOURCE_COMMIT: 'RESTORED_SOURCE_STALE_SOURCE_COMMIT',
    METADATA_DRIFT: 'RESTORED_SOURCE_METADATA_DRIFT',
    MISSING_SESSION_EVIDENCE: 'RESTORED_SOURCE_MISSING_SESSION_EVIDENCE',
    VALIDATION_RECORD_MISMATCH: 'RESTORED_SOURCE_VALIDATION_RECORD_MISMATCH',
    VALIDATION_ADMISSION_MODE_MISMATCH:
        'RESTORED_SOURCE_VALIDATION_ADMISSION_MODE_MISMATCH',
    SCOPE_MISMATCH: 'RESTORED_SOURCE_SCOPE_MISMATCH',
    ROLE_NOT_AUTHORIZED: 'RESTORED_SOURCE_ROLE_NOT_AUTHORIZED',
    PARTICIPATING_EVIDENCE_MISMATCH:
        'RESTORED_SOURCE_PARTICIPATING_EVIDENCE_MISMATCH'
});

let readTreeEntryAtRef = defaultReadTreeEntryAtRef;
let remoteHeadVerifier = null;
let apexSurvivingVerifier = null;
let lwcSurvivingVerifier = null;
let repositoryPreparer = null;

function restoredSourceError(code, message, details = {}) {
    return new DeploymentLwcBindingError(code, message, details);
}

function setRestoredSourceGitVerificationForTests(overrides = {}) {
    if (typeof overrides.readTreeEntryAtRef === 'function') {
        readTreeEntryAtRef = overrides.readTreeEntryAtRef;
    }

    if (typeof overrides.remoteHeadVerifier === 'function') {
        remoteHeadVerifier = overrides.remoteHeadVerifier;
    }

    if (typeof overrides.apexSurvivingVerifier === 'function') {
        apexSurvivingVerifier = overrides.apexSurvivingVerifier;
    }

    if (typeof overrides.lwcSurvivingVerifier === 'function') {
        lwcSurvivingVerifier = overrides.lwcSurvivingVerifier;
    }

    if (typeof overrides.prepareRepository === 'function') {
        repositoryPreparer = overrides.prepareRepository;
    }
}

function resetRestoredSourceGitVerificationForTests() {
    readTreeEntryAtRef = defaultReadTreeEntryAtRef;
    remoteHeadVerifier = null;
    apexSurvivingVerifier = null;
    lwcSurvivingVerifier = null;
    repositoryPreparer = null;
}

function isRestoredSourceAdmissionRequest(deploymentPackage = {}) {
    return deploymentPackage?.restoredSourceAdmission?.requested === true;
}

function normalizePublicationRole(value) {
    const role = String(value || '').trim().toUpperCase();

    if (!Object.values(PUBLICATION_ROLE).includes(role)) {
        return null;
    }

    return role;
}

function parseRestoredSourceAdmission(deploymentPackage = {}) {
    const block = deploymentPackage.restoredSourceAdmission;

    if (!block || block.requested !== true) {
        return null;
    }

    const apexRole = normalizePublicationRole(block.apex?.role);
    const lwcRole = normalizePublicationRole(block.lwc?.role);

    if (!apexRole || !lwcRole) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.INVALID_REQUEST,
            'restoredSourceAdmission.apex.role and restoredSourceAdmission.lwc.role are required.',
            {
                allowedRoles: Object.values(PUBLICATION_ROLE)
            }
        );
    }

    assertRestoredSourceRolePolicy(block, apexRole, lwcRole);

    return {
        apexRole,
        lwcRole,
        lwcMergeSessionId: String(block.lwc?.lwcMergeSessionId || '').trim() || null,
        lwcManifestId: String(block.lwc?.lwcManifestId || '').trim() || null,
        apexMergeSessionId: String(block.apex?.mergeSessionId || '').trim() || null,
        apexMergeManifestId:
            String(block.apex?.mergeManifestId || '').trim() || null
    };
}

function assertRestoredSourceRolePolicy(block, apexRole, lwcRole) {
    const revertedCount = [apexRole, lwcRole].filter(
        (role) => role === PUBLICATION_ROLE.REVERTED
    ).length;

    if (revertedCount < 1) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.ROLE_NOT_AUTHORIZED,
            'Restored-source admission requires at least one REVERTED publication role with terminal revert evidence.'
        );
    }

    if (
        apexRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION &&
        lwcRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.ROLE_NOT_AUTHORIZED,
            'Two surviving publications without a reverted side must use publication binding or ordinary deployment.'
        );
    }

    if (
        apexRole === PUBLICATION_ROLE.SKIPPED &&
        lwcRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.ROLE_NOT_AUTHORIZED,
            'LWC-only surviving publication must use LWC publication binding, not restored-source admission.'
        );
    }

    if (
        apexRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION &&
        lwcRole === PUBLICATION_ROLE.SKIPPED
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.ROLE_NOT_AUTHORIZED,
            'Apex-only surviving publication must use ordinary publication-bound deployment, not restored-source admission.'
        );
    }

    if (apexRole === PUBLICATION_ROLE.SKIPPED) {
        if (
            block.apex?.mergeSessionId ||
            block.apex?.mergeManifestId
        ) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.PARTICIPATING_EVIDENCE_MISMATCH,
                'Apex merge identity fields are not permitted when apex.role is SKIPPED.'
            );
        }
    }

    if (lwcRole === PUBLICATION_ROLE.SKIPPED) {
        if (block.lwc?.lwcMergeSessionId || block.lwc?.lwcManifestId) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.PARTICIPATING_EVIDENCE_MISMATCH,
                'LWC merge identity fields are not permitted when lwc.role is SKIPPED.'
            );
        }
    }
}

function assertRestoredSourceRoleMatchesPackageEvidence(
    deploymentPackage,
    restoredSourceAdmission
) {
    if (
        restoredSourceAdmission.apexRole === PUBLICATION_ROLE.SKIPPED &&
        deploymentPackage.apexMergeManifest
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PARTICIPATING_EVIDENCE_MISMATCH,
            'apexMergeManifest is present but restoredSourceAdmission.apex.role is SKIPPED.'
        );
    }
}

function assertRestoredSourceRequestContract(deploymentPackage = {}) {
    if (!isRestoredSourceAdmissionRequest(deploymentPackage)) {
        return false;
    }

    const parsed = parseRestoredSourceAdmission(deploymentPackage);

    if (!isGitObjectId(deploymentPackage.sourceCommitSha)) {
        throw restoredSourceError(
            BINDING_ERROR.MALFORMED_SOURCE_COMMIT_SHA,
            'sourceCommitSha must be a 40-character hexadecimal Git commit identity.'
        );
    }

    const required = [
        deploymentPackage.repoUrl,
        deploymentPackage.sourceBranch || deploymentPackage.branch,
        deploymentPackage.comparisonId || deploymentPackage.metadataComparisonId,
        deploymentPackage.deploymentPlanId
    ];

    if (!required.every((value) => String(value || '').trim().length > 0)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.INCOMPLETE_REQUEST,
            'Restored-source admission requires repoUrl, sourceBranch, comparisonId, and deploymentPlanId.'
        );
    }

    if (parsed.lwcRole !== PUBLICATION_ROLE.SKIPPED) {
        if (!parsed.lwcMergeSessionId || !parsed.lwcManifestId) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.INCOMPLETE_REQUEST,
                'LWC restored-source admission requires lwcMergeSessionId and lwcManifestId.'
            );
        }
    }

    if (parsed.apexRole !== PUBLICATION_ROLE.SKIPPED) {
        if (!parsed.apexMergeSessionId || !parsed.apexMergeManifestId) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.INCOMPLETE_REQUEST,
                'Apex restored-source admission requires mergeSessionId and mergeManifestId.'
            );
        }

        if (!deploymentPackage.apexMergeManifest) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.INCOMPLETE_REQUEST,
                'Apex restored-source admission requires apexMergeManifest on the deployment package.'
            );
        }

        const apexBinding = normalizeApexMergeBindingIdentity(deploymentPackage);

        if (
            !apexBinding ||
            apexBinding.mergeSessionId !== parsed.apexMergeSessionId ||
            apexBinding.mergeManifestId !== parsed.apexMergeManifestId
        ) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.INVALID_REQUEST,
                'apexMergeManifest must match restoredSourceAdmission.apex identity.'
            );
        }
    }

    const combinedRecovery = deploymentPackage.combinedSourceRecovery;

    if (
        combinedRecovery &&
        typeof combinedRecovery === 'object' &&
        (combinedRecovery.requested === true ||
            combinedRecovery.verificationGrantId)
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.CONFLICT_WITH_COMBINED_RECOVERY,
            'Restored-source admission cannot be combined with combined source recovery on the same request.'
        );
    }

    assertRestoredSourceRoleMatchesPackageEvidence(deploymentPackage, parsed);

    return parsed;
}

function sha256Buffer(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function resolveLwcRestoredVerificationInventory(session, changedPathInventory) {
    if (Array.isArray(changedPathInventory) && changedPathInventory.length) {
        return changedPathInventory;
    }

    const publicationInventory = session?.publication?.pathInventory;

    if (Array.isArray(publicationInventory) && publicationInventory.length) {
        return publicationInventory;
    }

    const entries = [];

    for (const bundle of session?.manifest?.bundles || []) {
        for (const file of bundle.files || []) {
            const relativePath = String(file.relativePath || '')
                .trim()
                .replace(/\\/g, '/');

            if (!relativePath) {
                continue;
            }

            if (file.deleted) {
                entries.push({
                    relativePath,
                    prePublishExists: false,
                    prePublishSha256: null
                });
                continue;
            }

            const artifactId = file.artifactId;
            const artifactBytes = session.sealedArtifacts?.get(artifactId);

            if (!artifactBytes) {
                throw restoredSourceError(
                    RESTORED_SOURCE_ERROR.MISSING_SESSION_EVIDENCE,
                    'Sealed LWC artifact bytes are unavailable for restored verification.',
                    { relativePath, artifactId }
                );
            }

            entries.push({
                relativePath,
                prePublishExists: true,
                prePublishSha256:
                    file.finalArtifactSha256 || sha256Buffer(Buffer.from(artifactBytes))
            });
        }
    }

    if (!entries.length) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.MISSING_SESSION_EVIDENCE,
            'No authoritative LWC path inventory or sealed artifact evidence is available for restored verification.'
        );
    }

    return entries;
}

function assertLwcSessionIdentity(session, deploymentPackage, verifiedOrgId) {
    if (!session) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SESSION_NOT_FOUND,
            'LWC merge session was not found or has expired.'
        );
    }

    if (session.status !== LWC_SESSION_STATUS.SEALED || !session.manifest) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED,
            'LWC merge session is not sealed.'
        );
    }

    if (
        session.ownerVerifiedOrgId &&
        !orgIdsMatch(session.ownerVerifiedOrgId, verifiedOrgId)
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'Authenticated destination org does not match the LWC session owner.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId ||
        deploymentPackage.metadataComparisonId;

    if (String(session.comparisonId) !== String(comparisonId)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'comparisonId does not match the LWC merge session.'
        );
    }

    if (String(session.deploymentPlanId) !== String(deploymentPackage.deploymentPlanId)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'deploymentPlanId does not match the LWC merge session.'
        );
    }

    const packageRepo = canonicalRepoIdentity(deploymentPackage.repoUrl);
    const sessionRepo = canonicalRepoIdentity(session.repoUrl);

    if (packageRepo !== sessionRepo) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'Repository URL does not match the LWC merge session.'
        );
    }

    if (packageRepo !== getApprovedLwcMergeRepositoryCanonical()) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'Repository URL is not the approved metadata repository.'
        );
    }

    const sourceBranch =
        deploymentPackage.sourceBranch || deploymentPackage.branch;

    if (String(session.sourceBranch) !== String(sourceBranch)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'sourceBranch does not match the LWC merge session.'
        );
    }

    return session;
}

function assertApexSessionAdmissibleStatus(session, apexRole) {
    if (!session.manifest) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED,
            'Apex merge session is not sealed.'
        );
    }

    if (apexRole === PUBLICATION_ROLE.REVERTED) {
        if (
            session.status !== APEX_SESSION_STATUS.SEALED &&
            session.status !== APEX_SESSION_STATUS.REVERTED
        ) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED,
                'Apex merge session is not sealed.',
                { status: session.status || null, apexRole }
            );
        }

        return;
    }

    if (session.status !== APEX_SESSION_STATUS.SEALED) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SESSION_NOT_SEALED,
            'Apex merge session is not sealed.',
            { status: session.status || null, apexRole: apexRole || null }
        );
    }
}

function assertApexSessionIdentity(
    session,
    deploymentPackage,
    verifiedOrgId,
    { apexRole = null } = {}
) {
    if (!session) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SESSION_NOT_FOUND,
            'Apex merge session was not found or has expired.'
        );
    }

    assertApexSessionAdmissibleStatus(session, apexRole);

    if (
        session.ownerVerifiedOrgId &&
        !orgIdsMatch(session.ownerVerifiedOrgId, verifiedOrgId)
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'Authenticated destination org does not match the Apex session owner.'
        );
    }

    const comparisonId =
        deploymentPackage.comparisonId ||
        deploymentPackage.metadataComparisonId;

    if (String(session.comparisonId) !== String(comparisonId)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'comparisonId does not match the Apex merge session.'
        );
    }

    if (String(session.deploymentPlanId) !== String(deploymentPackage.deploymentPlanId)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'deploymentPlanId does not match the Apex merge session.'
        );
    }

    const packageRepo = canonicalRepoIdentity(deploymentPackage.repoUrl);
    const sessionRepo = canonicalRepoIdentity(session.repoUrl);

    if (packageRepo !== sessionRepo) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'Repository URL does not match the Apex merge session.'
        );
    }

    const sourceBranch =
        deploymentPackage.sourceBranch || deploymentPackage.branch;

    if (String(session.sourceBranch) !== String(sourceBranch)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
            'sourceBranch does not match the Apex merge session.'
        );
    }

    return session;
}

function assertLwcTerminalRevert(publication) {
    if (publicationBlocksBlindRetry(publication)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.REVERT_UNCERTAIN,
            'LWC publication or revert outcome is pending or uncertain.'
        );
    }

    if (publication?.revertState !== LWC_REVERT_STATE.REVERTED) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.REVERT_NOT_CONFIRMED,
            'LWC publication revert is not in a terminal confirmed state.',
            { revertState: publication?.revertState ?? null }
        );
    }

    if (!revertHasVerifiedCurrentPaths(publication)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.REVERT_NOT_CONFIRMED,
            'LWC revert path verification is incomplete on the session.'
        );
    }
}

function assertLwcSurvivingPublication(publication) {
    if (publicationBlocksBlindRetry(publication)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.REVERT_UNCERTAIN,
            'LWC publication outcome is pending or uncertain.'
        );
    }

    if (
        publication?.revertState &&
        publication.revertState !== LWC_REVERT_STATE.NOT_REVERTED
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'LWC publication is not eligible as surviving publication evidence.'
        );
    }

    const eligible =
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHED ||
        publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES;

    if (!eligible) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'LWC publication is not in an eligible published state.'
        );
    }

    if (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHED &&
        !publicationHasVerifiedCurrentPaths(publication)
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'LWC publication path verification is incomplete on the session.'
        );
    }
}

function assertApexTerminalRevert(session) {
    const revert = session.revert;

    if (!revert || revert.revertState !== APEX_REVERT_STATE.REVERTED) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.REVERT_NOT_CONFIRMED,
            'Apex publication revert is not in a terminal confirmed state.',
            { revertState: revert?.revertState ?? null }
        );
    }
}

function assertApexSurvivingPublication(session) {
    const publish = session.publish;

    if (!publish || publish.publishState !== APEX_PUBLISH_STATE.PUBLISHED) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'Apex publication is not in an eligible published state.'
        );
    }

    if (session.revert?.revertState === APEX_REVERT_STATE.REVERTED) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.PUBLICATION_NOT_ELIGIBLE,
            'Apex publication has been reverted and cannot be surviving publication evidence.'
        );
    }
}

async function verifyLwcRestoredPathInventoryAtCommit(
    pathInventory,
    repoPath,
    candidateSha
) {
    for (const entry of pathInventory || []) {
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
        const expectExists = entry.prePublishExists === true;
        const expectedSha = normalizeHexLower(entry.prePublishSha256);

        if (!expectExists) {
            if (atCommit.exists) {
                throw restoredSourceError(
                    RESTORED_SOURCE_ERROR.METADATA_DRIFT,
                    'Restored LWC path should be absent at candidate commit.',
                    { relativePath }
                );
            }

            continue;
        }

        if (!expectedSha) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.METADATA_DRIFT,
                'LWC revert inventory entry is missing prePublishSha256.',
                { relativePath }
            );
        }

        if (!atCommit.exists) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.METADATA_DRIFT,
                'Expected restored LWC path is missing at candidate commit.',
                { relativePath }
            );
        }

        if (normalizeHexLower(atCommit.sha256) !== expectedSha) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.METADATA_DRIFT,
                'Restored LWC file content does not match expected pre-publication inventory.',
                {
                    relativePath,
                    expectedSha256: expectedSha,
                    actualSha256: atCommit.sha256
                }
            );
        }
    }
}

async function verifyLwcSurvivingInventoryAtCommit(
    publication,
    repoPath,
    candidateSha
) {
    if (typeof lwcSurvivingVerifier === 'function') {
        await lwcSurvivingVerifier(publication, repoPath, candidateSha);
        return;
    }

    const { verifyLwcPathInventoryAtCommit } = require('./deploymentCombinedSourceVerification.service');

    await verifyLwcPathInventoryAtCommit(publication, repoPath, candidateSha);
}

async function verifyApexRestoredFileMatchesPrePublish(
    repoPath,
    candidateSha,
    prePublishSha,
    relativePath,
    metadataName,
    role
) {
    const normalizedPath = String(relativePath || '').replace(/\\/g, '/');

    if (!normalizedPath) {
        return;
    }

    const atCandidate = await readTreeEntryAtRef(
        repoPath,
        candidateSha,
        normalizedPath
    );
    const atPre = await readTreeEntryAtRef(
        repoPath,
        prePublishSha,
        normalizedPath
    );

    if (!atPre.exists) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.METADATA_DRIFT,
            `Pre-publication Apex ${role} reference is missing for restored verification.`,
            { metadataName, filePath: normalizedPath, role }
        );
    }

    if (!atCandidate.exists) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.METADATA_DRIFT,
            `Restored Apex ${role} file is missing at candidate commit.`,
            { metadataName, filePath: normalizedPath, role }
        );
    }

    if (normalizeHexLower(atCandidate.sha256) !== normalizeHexLower(atPre.sha256)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.METADATA_DRIFT,
            `Restored Apex ${role} content does not match expected pre-publication bytes.`,
            {
                metadataName,
                filePath: normalizedPath,
                role,
                expectedSha256: atPre.sha256,
                actualSha256: atCandidate.sha256
            }
        );
    }
}

async function verifyApexRestoredUnitsAtCommit(session, repoPath, candidateSha) {
    const revertUnits = buildRevertUnits(session).units;
    const prePublishSha = session.inputMergePins?.sourceHeadSha;

    if (!isGitObjectId(prePublishSha)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.MISSING_SESSION_EVIDENCE,
            'Apex session is missing inputMergePins.sourceHeadSha for restored verification.'
        );
    }

    for (const unit of revertUnits) {
        await verifyApexRestoredFileMatchesPrePublish(
            repoPath,
            candidateSha,
            prePublishSha,
            unit.filePath,
            unit.metadataName,
            'cls'
        );

        const liveUnit = (session.classes || []).find(
            (row) => row.metadataName === unit.metadataName
        );
        const metaXmlPath = liveUnit?.metaXmlPath || unit.metaXmlPath;

        if (metaXmlPath) {
            await verifyApexRestoredFileMatchesPrePublish(
                repoPath,
                candidateSha,
                prePublishSha,
                metaXmlPath,
                unit.metadataName,
                'metaXml'
            );
        }
    }
}

async function verifyApexSurvivingArtifactsAtCommit(
    apexSession,
    repoPath,
    candidateSha
) {
    if (typeof apexSurvivingVerifier === 'function') {
        await apexSurvivingVerifier(apexSession, repoPath, candidateSha);
        return;
    }

    const { verifyApexManifestArtifactsAtCommit } = require('./deploymentCombinedSourceVerification.service');

    await verifyApexManifestArtifactsAtCommit(
        apexSession,
        repoPath,
        candidateSha
    );
}

async function resolveRepositoryPath(repoUrl) {
    if (typeof repositoryPreparer === 'function') {
        return repositoryPreparer(repoUrl);
    }

    const { prepareRepository } = require('./deploymentWorkspace.service');

    return prepareRepository(repoUrl);
}

async function assertFreshRemoteHeadMatchesCandidate(
    repoPath,
    sourceBranch,
    candidateSha
) {
    if (typeof remoteHeadVerifier === 'function') {
        await remoteHeadVerifier(repoPath, sourceBranch, candidateSha);
        return;
    }

    const { assertRemoteBranchHeadMatches } = require('./deploymentWorkspace.service');

    await assertRemoteBranchHeadMatches(repoPath, sourceBranch, candidateSha);
}

function buildRestoredSourceEvidenceDigest(context) {
    return crypto
        .createHash('sha256')
        .update(
            JSON.stringify({
                admissionMode: ADMISSION_MODE,
                authoritativeSourceCommitSha: context.authoritativeSourceCommitSha,
                comparisonId: context.comparisonId,
                deploymentPlanId: context.deploymentPlanId,
                canonicalRepo: context.repository.canonicalRepo,
                sourceBranch: context.repository.sourceBranch,
                destinationBranch: context.repository.destinationBranch,
                scopeFingerprint: context.scopeFingerprint,
                restoredSourceAdmission: context.restoredSourceAdmission,
                apexMergeBinding: context.apexMergeBinding,
                lwcEvidence: context.lwcEvidence,
                apexEvidence: context.apexEvidence
            })
        )
        .digest('hex');
}

async function verifyRestoredSourceAdmission({
    deploymentPackage,
    refreshToken,
    instanceUrl,
    orgId
}) {
    const restoredSourceAdmission =
        assertRestoredSourceRequestContract(deploymentPackage);

    const candidateSha = normalizeHexLower(deploymentPackage.sourceCommitSha);
    const verifiedOrgId = await verifyAuthenticatedDestinationOrg(
        refreshToken,
        instanceUrl,
        orgId
    );
    const sourceBranch =
        deploymentPackage.sourceBranch || deploymentPackage.branch;
    const comparisonId =
        deploymentPackage.comparisonId ||
        deploymentPackage.metadataComparisonId;
    const deploymentPlanId = deploymentPackage.deploymentPlanId;
    const packageRepo = canonicalRepoIdentity(deploymentPackage.repoUrl);
    const scopeFingerprint = computeDeploymentScopeFingerprint(deploymentPackage);
    const apexMergeBinding = normalizeApexMergeBindingIdentity(deploymentPackage);

    let lwcSession = null;
    let lwcEvidence = null;
    let apexSession = null;
    let apexEvidence = null;

    if (restoredSourceAdmission.lwcRole !== PUBLICATION_ROLE.SKIPPED) {
        lwcSession = assertLwcSessionIdentity(
            getLwcSession(restoredSourceAdmission.lwcMergeSessionId),
            deploymentPackage,
            verifiedOrgId
        );

        if (
            restoredSourceAdmission.lwcManifestId !==
            lwcSession.manifest.lwcManifestId
        ) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
                'lwcManifestId does not match the sealed LWC manifest.'
            );
        }

        const publication = lwcSession.publication || {};

        if (
            restoredSourceAdmission.lwcRole === PUBLICATION_ROLE.REVERTED
        ) {
            assertLwcTerminalRevert(publication);

            lwcEvidence = {
                role: PUBLICATION_ROLE.REVERTED,
                lwcMergeSessionId: lwcSession.lwcMergeSessionId,
                lwcManifestId: lwcSession.manifest.lwcManifestId,
                publicationId: publication.publicationId || null,
                manifestDigest: lwcSession.manifest.integrityDigest || null,
                revertCommitSha: publication.revertCommitSha || null,
                noGitCommit: publication.revertNoGitCommit === true
            };
        } else {
            assertLwcSurvivingPublication(publication);
            lwcEvidence = {
                role: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
                lwcMergeSessionId: lwcSession.lwcMergeSessionId,
                lwcManifestId: lwcSession.manifest.lwcManifestId,
                publicationId: publication.publicationId || null,
                manifestDigest: lwcSession.manifest.integrityDigest || null,
                publishedCommitSha: publication.publishedCommitSha || null
            };
        }
    }

    if (restoredSourceAdmission.apexRole !== PUBLICATION_ROLE.SKIPPED) {
        apexSession = assertApexSessionIdentity(
            getApexSession(restoredSourceAdmission.apexMergeSessionId),
            deploymentPackage,
            verifiedOrgId,
            { apexRole: restoredSourceAdmission.apexRole }
        );

        if (
            restoredSourceAdmission.apexMergeManifestId !==
            apexSession.manifest.mergeManifestId
        ) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.IDENTITY_MISMATCH,
                'mergeManifestId does not match the sealed Apex manifest.'
            );
        }

        if (
            restoredSourceAdmission.apexRole === PUBLICATION_ROLE.REVERTED
        ) {
            assertApexTerminalRevert(apexSession);
            apexEvidence = {
                role: PUBLICATION_ROLE.REVERTED,
                mergeSessionId: apexSession.mergeSessionId,
                mergeManifestId: apexSession.manifest.mergeManifestId,
                revertCommitSha: apexSession.revert?.revertCommitSha || null,
                noGitCommit: apexSession.revert?.noGitCommit === true
            };
        } else {
            assertApexSurvivingPublication(apexSession);
            apexEvidence = {
                role: PUBLICATION_ROLE.SURVIVING_PUBLICATION,
                mergeSessionId: apexSession.mergeSessionId,
                mergeManifestId: apexSession.manifest.mergeManifestId,
                publishedCommitSha: apexSession.publish?.publishedCommitSha || null
            };
        }
    }

    const repoPath = await resolveRepositoryPath(deploymentPackage.repoUrl);

    try {
        await assertFreshRemoteHeadMatchesCandidate(
            repoPath,
            sourceBranch,
            candidateSha
        );
    } catch (error) {
        if (error instanceof DeploymentLwcBindingError) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.STALE_SOURCE_COMMIT,
                error.message,
                error.details || {}
            );
        }

        throw error;
    }

    if (lwcSession && restoredSourceAdmission.lwcRole === PUBLICATION_ROLE.REVERTED) {
        const { pathInventory: changedInventory } =
            buildRevertPathInventory(lwcSession);
        const verificationInventory = resolveLwcRestoredVerificationInventory(
            lwcSession,
            changedInventory
        );

        await verifyLwcRestoredPathInventoryAtCommit(
            verificationInventory,
            repoPath,
            candidateSha
        );
    }

    if (
        lwcSession &&
        restoredSourceAdmission.lwcRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION
    ) {
        await verifyLwcSurvivingInventoryAtCommit(
            lwcSession.publication,
            repoPath,
            candidateSha
        );
    }

    if (apexSession && restoredSourceAdmission.apexRole === PUBLICATION_ROLE.REVERTED) {
        await verifyApexRestoredUnitsAtCommit(apexSession, repoPath, candidateSha);
    }

    if (
        apexSession &&
        restoredSourceAdmission.apexRole === PUBLICATION_ROLE.SURVIVING_PUBLICATION
    ) {
        await verifyApexSurvivingArtifactsAtCommit(
            apexSession,
            repoPath,
            candidateSha
        );
    }

    const context = {
        admissionMode: ADMISSION_MODE,
        authoritativeSourceCommitSha: candidateSha,
        verifiedDestinationOrgId: verifiedOrgId,
        scopeFingerprint,
        comparisonId,
        deploymentPlanId,
        apexMergeBinding: apexMergeBinding || null,
        restoredSourceAdmission: {
            apexRole: restoredSourceAdmission.apexRole,
            lwcRole: restoredSourceAdmission.lwcRole
        },
        lwcEvidence,
        apexEvidence,
        repository: {
            repoUrl: deploymentPackage.repoUrl,
            canonicalRepo: packageRepo,
            sourceBranch,
            destinationBranch:
                deploymentPackage.destinationBranch ||
                lwcSession?.destinationBranch ||
                apexSession?.destinationBranch ||
                null
        }
    };

    context.restoredSourceEvidenceDigest =
        buildRestoredSourceEvidenceDigest(context);

    return context;
}

function loadRestoredSourceValidationBinding(validatedValidationId) {
    const job = deploymentValidationStatusStore.getJob(
        String(validatedValidationId || '').trim()
    );

    if (!job) {
        throw restoredSourceError(
            BINDING_ERROR.VALIDATION_NOT_FOUND,
            'Referenced validation record was not found or has expired.'
        );
    }

    if (job.status !== deploymentValidationStatusStore.STATUS.COMPLETED) {
        throw restoredSourceError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete successfully.'
        );
    }

    const binding = job.result?.restoredSourceValidationBinding;

    if (!binding || binding.status !== 'COMPLETED') {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH,
            'Referenced validation is not eligible restored-source admission evidence.'
        );
    }

    if (job.result?.lwcValidationBinding?.status === 'COMPLETED') {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH,
            'Referenced validation used publication binding and cannot authorize restored-source deployment.'
        );
    }

    if (!isCheckOnlySuccess(job.result?.checkOnlyDeployment)) {
        throw restoredSourceError(
            BINDING_ERROR.VALIDATION_NOT_SUCCESSFUL,
            'Referenced validation did not complete a successful check-only validation.'
        );
    }

    if (job.result?.deploymentExecution?.success === true) {
        throw restoredSourceError(
            BINDING_ERROR.VALIDATION_DEPLOY_ALREADY_RUN,
            'Referenced validation already executed an actual deployment.'
        );
    }

    return { job, binding };
}

function assertRestoredBindingRecordsMatch(liveContext, storedBinding) {
    const fields = [
        'validatedSourceCommitSha',
        'comparisonId',
        'deploymentPlanId',
        'canonicalRepo',
        'sourceBranch',
        'destinationBranch',
        'scopeFingerprint',
        'restoredSourceEvidenceDigest',
        'destinationOrgId'
    ];

    for (const field of fields) {
        const stored = storedBinding[field];

        let live;

        if (field === 'validatedSourceCommitSha') {
            live = liveContext.authoritativeSourceCommitSha;
        } else if (field === 'canonicalRepo') {
            live = liveContext.repository?.canonicalRepo;
        } else if (field === 'sourceBranch') {
            live = liveContext.repository?.sourceBranch;
        } else if (field === 'destinationBranch') {
            live = liveContext.repository?.destinationBranch;
        } else if (field === 'destinationOrgId') {
            live = liveContext.verifiedDestinationOrgId;
        } else if (field === 'restoredSourceEvidenceDigest') {
            live = liveContext.restoredSourceEvidenceDigest;
        } else {
            live = liveContext[field];
        }

        if (normalizeComparable(live) !== normalizeComparable(stored)) {
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.VALIDATION_RECORD_MISMATCH,
                `Restored-source validation binding mismatch (${field}).`
            );
        }
    }

    if (
        JSON.stringify(storedBinding.restoredSourceAdmission || null) !==
        JSON.stringify(liveContext.restoredSourceAdmission || null)
    ) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.VALIDATION_RECORD_MISMATCH,
            'Restored-source admission roles changed since validation.'
        );
    }
}

function normalizeComparable(value) {
    if (value === undefined || value === null) {
        return null;
    }

    if (typeof value === 'string') {
        const trimmed = value.trim();

        if (/^[0-9a-f]+$/i.test(trimmed)) {
            return trimmed.toLowerCase();
        }

        return trimmed;
    }

    return value;
}

function assertRestoredSourceValidationRecordMatches(deploymentPackage, liveContext) {
    if (!isRestoredSourceAdmissionRequest(deploymentPackage)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH,
            'Restored-source deployment requires restoredSourceAdmission.requested on the deployment package.'
        );
    }

    const validationId = String(deploymentPackage.validatedValidationId || '').trim();

    if (!validationId) {
        throw restoredSourceError(
            BINDING_ERROR.MISSING_VALIDATED_VALIDATION_ID,
            'validatedValidationId is required for restored-source deployment.'
        );
    }

    const { binding: storedBinding } =
        loadRestoredSourceValidationBinding(validationId);

    if (storedBinding.contentFingerprint) {
        liveContext.expectedContentFingerprint = storedBinding.contentFingerprint;
    }

    assertRestoredBindingRecordsMatch(liveContext, storedBinding);

    liveContext.validatedValidationId = validationId;
    liveContext.priorValidationBinding = storedBinding;
}

function assertOrdinaryPinnedRecordNotRestored(deploymentPackage) {
    const validationId = String(deploymentPackage.validatedValidationId || '').trim();

    if (!validationId) {
        return;
    }

    const job = deploymentValidationStatusStore.getJob(validationId);

    if (!job?.result?.restoredSourceValidationBinding) {
        return;
    }

    throw restoredSourceError(
        RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH,
        'Referenced validation used restored-source admission and cannot authorize ordinary pinned deployment.'
    );
}

function buildRestoredSourceValidationBindingRecord({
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

    if (!validatedSourceCommitSha || !validationId || !context) {
        return null;
    }

    if (context.admissionMode !== ADMISSION_MODE) {
        return null;
    }

    return {
        status: 'COMPLETED',
        admissionMode: ADMISSION_MODE,
        validationId,
        validationMode: 'CHECK_ONLY',
        destinationOrgId: context.verifiedDestinationOrgId,
        comparisonId: context.comparisonId,
        deploymentPlanId: context.deploymentPlanId,
        canonicalRepo: context.repository.canonicalRepo,
        repoUrl: context.repository.repoUrl,
        sourceBranch: context.repository.sourceBranch,
        destinationBranch: context.repository.destinationBranch,
        validatedSourceCommitSha,
        scopeFingerprint: context.scopeFingerprint,
        restoredSourceAdmission: context.restoredSourceAdmission,
        restoredSourceEvidenceDigest: context.restoredSourceEvidenceDigest,
        lwcEvidence: context.lwcEvidence,
        apexEvidence: context.apexEvidence,
        apexMergeBinding: context.apexMergeBinding,
        contentFingerprint: generatedDeploymentPackage
            ? computeDeploymentContentFingerprint(generatedDeploymentPackage)
            : null,
        recordedAt: new Date().toISOString()
    };
}

async function assertRestoredSourceDeployStillValid({
    context,
    deploymentPackage,
    repoPath,
    refreshToken,
    instanceUrl,
    orgId,
    generatedDeploymentPackage
}) {
    if (!isRestoredSourceAdmissionRequest(deploymentPackage)) {
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.VALIDATION_ADMISSION_MODE_MISMATCH,
            'Restored-source deployment execution requires restoredSourceAdmission.requested on the request.'
        );
    }

    if (deploymentPackage.validatedValidationId) {
        assertRestoredSourceValidationRecordMatches(deploymentPackage, context);
    }

    await verifyRestoredSourceAdmission({
        deploymentPackage,
        refreshToken,
        instanceUrl,
        orgId
    });

    const { assertImmutableSourceCommitAtRepo } = require('./deploymentLwcValidationBinding.service');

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
        throw restoredSourceError(
            RESTORED_SOURCE_ERROR.SCOPE_MISMATCH,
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
            throw restoredSourceError(
                RESTORED_SOURCE_ERROR.SCOPE_MISMATCH,
                'Generated deployment package content changed since the validated request.'
            );
        }
    }
}

module.exports = {
    ADMISSION_MODE,
    PUBLICATION_ROLE,
    RESTORED_SOURCE_ERROR,
    isRestoredSourceAdmissionRequest,
    parseRestoredSourceAdmission,
    assertRestoredSourceRequestContract,
    verifyRestoredSourceAdmission,
    buildRestoredSourceValidationBindingRecord,
    assertRestoredSourceValidationRecordMatches,
    assertOrdinaryPinnedRecordNotRestored,
    loadRestoredSourceValidationBinding,
    assertRestoredSourceDeployStillValid,
    verifyLwcRestoredPathInventoryAtCommit,
    resolveLwcRestoredVerificationInventory,
    setRestoredSourceGitVerificationForTests,
    resetRestoredSourceGitVerificationForTests
};