'use strict';

function sanitizeFileForPublic(file) {
    const copy = { ...file };
    delete copy.proposedBytes;
    delete copy.methodMergePreviewBaseline;
    return copy;
}

function sanitizeBundleForPublic(bundle) {
    return {
        bundleIdentity: bundle.bundleIdentity,
        metadataName: bundle.metadataName,
        bundleDirectory: bundle.bundleDirectory,
        selectedFilePaths: [...(bundle.selectedFilePaths || [])],
        inventorySummary: bundle.inventory?.summary || null,
        preview: bundle.preview
            ? {
                  ...bundle.preview,
                  files: (bundle.preview.files || []).map(sanitizeFileForPublic)
              }
            : null,
        scopeApprovals: [...(bundle.scopeApprovals || [])],
        deletionApprovals: [...(bundle.deletionApprovals || [])]
    };
}

function sanitizePublicationForPublic(publication) {
    if (!publication) {
        return {
            publishState: 'NOT_PUBLISHED',
            revertState: 'NOT_REVERTED'
        };
    }

    return {
        publicationId: publication.publicationId || null,
        publishState: publication.publishState || 'NOT_PUBLISHED',
        revertState: publication.revertState || 'NOT_REVERTED',
        publishedCommitSha: publication.publishedCommitSha || null,
        publishedAt: publication.publishedAt || null,
        revertCommitSha: publication.revertCommitSha || null,
        revertedAt: publication.revertedAt || null,
        changedPathCount: (publication.changedPaths || []).length,
        manifestDigest: publication.manifestDigest || null
    };
}

function toPublicLwcMergeSession(session, extras = {}) {
    return {
        success: true,
        lwcMergeSessionId: session.lwcMergeSessionId,
        schemaVersion: session.schemaVersion,
        status: session.status,
        revision: session.revision,
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        repoUrl: session.repoUrl,
        sourceBranch: session.sourceBranch,
        destinationBranch: session.destinationBranch,
        gitPins: session.gitPins,
        previewIdentity: session.previewIdentity,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        sealedAt: session.sealedAt,
        bundles: (session.bundles || []).map(sanitizeBundleForPublic),
        readiness: extras.readiness || null,
        manifest: extras.includeManifest ? session.manifest : undefined,
        publication: sanitizePublicationForPublic(session.publication),
        expiresAt: extras.expiresAt || null
    };
}

module.exports = {
    toPublicLwcMergeSession,
    sanitizeFileForPublic,
    sanitizeBundleForPublic
};