'use strict';

const crypto = require('crypto');
const { sha256Buffer } = require('./lwcMergeInventory.service');
const {
    RESOLUTION_STATUS,
    canExposeProposedBytes
} = require('./lwcMergeFile.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    computeSessionReadiness
} = require('./lwcMergeResolution.service');

const MANIFEST_SCHEMA_VERSION = 1;

function generateManifestId() {
    return `lwc_manifest_${crypto.randomUUID()}`;
}

function stableSerialize(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }

    if (Array.isArray(value)) {
        return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
    }

    const keys = Object.keys(value).sort();
    const body = keys
        .map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`)
        .join(',');

    return `{${body}}`;
}

function computeManifestDigest(manifestBody) {
    return crypto
        .createHash('sha256')
        .update(stableSerialize(manifestBody), 'utf8')
        .digest('hex');
}

function buildArtifactId(manifestId, bundleIdentity, relativePath) {
    return `lwc_art_${crypto
        .createHash('sha256')
        .update(`${manifestId}|${bundleIdentity}|${relativePath}`)
        .digest('hex')
        .slice(0, 24)}`;
}

function finalizeBundleArtifacts(bundleState, proposedByteStore) {
    const files = [];

    for (const file of bundleState.preview.files || []) {
        const proposedBytes = proposedByteStore.get(file.relativePath);

        if (
            file.resolutionStatus === RESOLUTION_STATUS.DELETION_PENDING &&
            !file.proposedExists
        ) {
            files.push({
                relativePath: file.relativePath,
                bundleRelativePath: file.bundleRelativePath,
                proposedAction: file.proposedAction,
                destinationImpact: file.proposedDestinationImpact,
                finalGitMode: null,
                finalArtifactSha256: null,
                finalArtifactByteLength: 0,
                deleted: true,
                sourceBlobId: bundleState.inventory.files.find(
                    (entry) => entry.relativePath === file.relativePath
                )?.source?.blobId || null,
                destinationBlobId: bundleState.inventory.files.find(
                    (entry) => entry.relativePath === file.relativePath
                )?.destination?.blobId || null
            });
            continue;
        }

        if (!canExposeProposedBytes(file) || !proposedBytes) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.UNRESOLVED_CONFLICT,
                `File ${file.relativePath} is not ready for finalization.`,
                { relativePath: file.relativePath }
            );
        }

        files.push({
            relativePath: file.relativePath,
            bundleRelativePath: file.bundleRelativePath,
            proposedAction: file.proposedAction,
            destinationImpact: file.proposedDestinationImpact,
            finalGitMode: file.proposedMode,
            finalArtifactSha256: sha256Buffer(proposedBytes),
            finalArtifactByteLength: proposedBytes.length,
            deleted: false,
            sourceBlobId: bundleState.inventory.files.find(
                (entry) => entry.relativePath === file.relativePath
            )?.source?.blobId || null,
            destinationBlobId: bundleState.inventory.files.find(
                (entry) => entry.relativePath === file.relativePath
            )?.destination?.blobId || null
        });
    }

    return files;
}

function buildLwcMergeManifest(session) {
    if (!session) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_MANIFEST,
            'Session is required to build LWC manifest.'
        );
    }

    const { readyToSeal, requirements } = computeSessionReadiness(
        session.bundles,
        session.previewIdentity
    );

    if (!readyToSeal) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.UNRESOLVED_CONFLICT,
            'Session is not ready to seal.',
            { requirements }
        );
    }

    const lwcManifestId = generateManifestId();
    const bundles = [];

    const artifactStore = new Map();

    for (const bundle of session.bundles || []) {
        const finalizedFiles = finalizeBundleArtifacts(
            bundle,
            bundle.proposedByteStore || new Map()
        );

        const manifestFiles = finalizedFiles.map((file) => {
            const artifactId = buildArtifactId(
                lwcManifestId,
                bundle.bundleIdentity,
                file.relativePath
            );

            if (!file.deleted) {
                const bytes = bundle.proposedByteStore.get(file.relativePath);
                artifactStore.set(artifactId, Buffer.from(bytes));
            }

            return {
                ...file,
                artifactId: file.deleted ? null : artifactId
            };
        });

        bundles.push({
            metadataName: bundle.metadataName,
            bundleDirectory: bundle.bundleDirectory,
            bundleIdentity: bundle.bundleIdentity,
            files: manifestFiles
        });
    }

    const manifestBody = {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        lwcManifestId,
        lwcMergeSessionId: session.lwcMergeSessionId,
        sealedRevision: session.revision,
        previewIdentity: session.previewIdentity,
        repository: {
            repoUrl: session.repoUrl,
            sourceBranch: session.sourceBranch,
            destinationBranch: session.destinationBranch
        },
        gitPins: { ...session.gitPins },
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        bundles
    };

    const integrityDigest = computeManifestDigest(manifestBody);

    return {
        manifest: {
            ...manifestBody,
            sealedAt: new Date().toISOString(),
            integrityDigest
        },
        sealedArtifacts: artifactStore
    };
}

function getDefensiveManifestCopy(manifest) {
    return JSON.parse(JSON.stringify(manifest));
}

module.exports = {
    MANIFEST_SCHEMA_VERSION,
    buildLwcMergeManifest,
    computeManifestDigest,
    getDefensiveManifestCopy,
    stableSerialize
};