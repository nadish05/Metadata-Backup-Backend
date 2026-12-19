'use strict';

const {
    MAX_PREVIEW_OBJECT_BYTES
} = require('./lwcMergeFileContentPreview.service');
const { buildLwcGitWorkspaceStatus } = require('../merge/mergeGitWorkspaceStatus.util');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_REVERT_STATE } = require('./lwcMergePublish.state');

/** Salesforce-oriented cap for full POST/GET read responses that include contentRequest. */
const MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES = 2 * 1024 * 1024;

function sanitizeFileForPublic(file) {
    const copy = { ...file };
    delete copy.proposedBytes;
    delete copy.methodMergePreviewBaseline;
    return copy;
}

function shrinkMethodMergePreviewForContentRead(preview, { focusFile = false } = {}) {
    if (!preview || typeof preview !== 'object') {
        return preview;
    }

    if (!focusFile) {
        return {
            metadataName: preview.metadataName,
            relativePath: preview.relativePath,
            baseAbsent: preview.baseAbsent,
            baseAvailability: preview.baseAvailability,
            unresolvedDeclarationCount: preview.unresolvedDeclarationCount,
            fullyResolved: preview.fullyResolved,
            composedSha256: preview.composedSha256,
            composedByteLength: preview.composedByteLength,
            structuralVerification: preview.structuralVerification,
            encodingPolicy: preview.encodingPolicy,
            declarations: [],
            contentProjection: 'METHOD_SUMMARY_ONLY'
        };
    }

    const declarations = (preview.declarations || []).map((entry) => ({
        declarationId: entry.declarationId,
        name: entry.name,
        kind: entry.kind,
        status: entry.status,
        selectedSide: entry.selectedSide,
        selectedText: entry.selectedText,
        included: entry.included,
        isClassHeader: entry.isClassHeader,
        isGap: entry.isGap,
        decorators: entry.decorators,
        baseText: entry.baseText,
        sourceText:
            entry.status === 'CONFLICT' || entry.status === 'RESOLVED'
                ? entry.sourceText
                : null,
        destText:
            entry.status === 'CONFLICT' || entry.status === 'RESOLVED'
                ? entry.destText
                : null
    }));

    return {
        metadataName: preview.metadataName,
        relativePath: preview.relativePath,
        baseAbsent: preview.baseAbsent,
        baseAvailability: preview.baseAvailability,
        unresolvedDeclarationCount: preview.unresolvedDeclarationCount,
        deletionPendingCount: preview.deletionPendingCount,
        orderingConflicts: preview.orderingConflicts,
        parseFailures: preview.parseFailures,
        composedContent: preview.composedContent,
        composedSha256: preview.composedSha256,
        composedByteLength: preview.composedByteLength,
        fullyResolved: preview.fullyResolved,
        structuralVerification: preview.structuralVerification,
        declarations,
        encodingPolicy: preview.encodingPolicy,
        contentProjection: 'METHOD_DETAIL_WITHOUT_TEMPLATE_BLOBS'
    };
}

function sanitizeFileForContentRead(file, focusRelativePath) {
    const copy = sanitizeFileForPublic(file);

    if (copy.methodMergePreview) {
        copy.methodMergePreview = shrinkMethodMergePreviewForContentRead(
            copy.methodMergePreview,
            { focusFile: file.relativePath === focusRelativePath }
        );
    }

    return copy;
}

function sanitizeBundleForPublic(bundle, options = {}) {
    const focusRelativePath = options.contentReadFocusPath || null;

    return {
        bundleIdentity: bundle.bundleIdentity,
        metadataName: bundle.metadataName,
        bundleDirectory: bundle.bundleDirectory,
        selectedFilePaths: [...(bundle.selectedFilePaths || [])],
        inventorySummary: bundle.inventory?.summary || null,
        preview: bundle.preview
            ? {
                  ...bundle.preview,
                  files: (bundle.preview.files || []).map((file) =>
                      focusRelativePath
                          ? sanitizeFileForContentRead(file, focusRelativePath)
                          : sanitizeFileForPublic(file)
                  )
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
        manifestDigest: publication.manifestDigest || null,
        observedRemoteHeadSha: publication.observedRemoteHeadSha || null,
        revertObservedRemoteHeadSha: publication.revertObservedRemoteHeadSha || null,
        freshRemoteVerification:
            publication.revertState === LWC_REVERT_STATE.REVERTED
                ? publication.revertFreshRemoteVerification === true
                : publication.freshRemoteVerification === true,
        revertFreshRemoteVerification:
            publication.revertFreshRemoteVerification === true,
        verificationScope: publication.verificationScope || null
    };
}

function toPublicLwcMergeSession(session, extras = {}) {
    const boundedContentRead = extras.boundedContentRead === true;
    const contentReadFocusPath = boundedContentRead
        ? extras.contentReadFocusPath || null
        : null;

    const payload = {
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
        bundles: (session.bundles || []).map((bundle) =>
            sanitizeBundleForPublic(bundle, { contentReadFocusPath })
        ),
        readiness: extras.readiness || null,
        manifest: extras.includeManifest ? session.manifest : undefined,
        publication: sanitizePublicationForPublic(session.publication),
        expiresAt: extras.expiresAt || null,
        gitWorkspaceStatus: extras.includeGitWorkspaceStatus
            ? buildLwcGitWorkspaceStatus(session)
            : undefined
    };

    if (boundedContentRead) {
        payload.sessionEnvelopeProjection = 'CONTENT_READ_BOUNDED';
    }

    if (boundedContentRead) {
        enforceContentReadEnvelopeBudget(payload, extras.fileContentPreview || null);
    }

    return payload;
}

function enforceContentReadEnvelopeBudget(payload, fileContentPreview) {
    const assembled = fileContentPreview
        ? { ...payload, fileContentPreview }
        : payload;
    const serialized = JSON.stringify(assembled);
    const byteLength = Buffer.byteLength(serialized, 'utf8');

    if (byteLength > MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
            'Content read response exceeds HTTP envelope budget.',
            {
                byteLength,
                maxContentReadHttpEnvelopeBytes: MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES,
                maxPreviewObjectBytes: MAX_PREVIEW_OBJECT_BYTES
            }
        );
    }

    return byteLength;
}

module.exports = {
    MAX_CONTENT_READ_HTTP_ENVELOPE_BYTES,
    toPublicLwcMergeSession,
    sanitizeFileForPublic,
    sanitizeBundleForPublic,
    sanitizeFileForContentRead,
    enforceContentReadEnvelopeBudget
};