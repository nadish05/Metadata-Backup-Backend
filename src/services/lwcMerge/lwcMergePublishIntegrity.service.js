'use strict';

const { SESSION_STATUS } = require('./lwcMergeSession.store');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { computeManifestDigest } = require('./lwcMergeManifest.service');

function buildManifestBodyForDigest(manifest) {
    const copy = { ...manifest };

    delete copy.sealedAt;
    delete copy.integrityDigest;

    return copy;
}
const { assertPathWithinBundleDirectory } = require('./lwcMergePublishGit.util');
const {
    publicationBlocksBlindRetry,
    publicationBlocksPublishExecution,
    publicationBlocksRevertExecution,
    publicationHasVerifiedCurrentPaths
} = require('./lwcMergePublishEvidence.util');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');

function rebuildManifestDigest(manifest) {
    const body = buildManifestBodyForDigest(manifest);

    return computeManifestDigest(body);
}

function assertManifestSessionBinding(session) {
    if (session.status !== SESSION_STATUS.SEALED || !session.manifest) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'Only sealed sessions with a manifest can be published.'
        );
    }

    if (
        session.manifest.lwcMergeSessionId &&
        session.manifest.lwcMergeSessionId !== session.lwcMergeSessionId
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH,
            'Sealed manifest does not belong to this session.'
        );
    }

    const recomputed = rebuildManifestDigest(session.manifest);

    if (recomputed !== session.manifest.integrityDigest) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH,
            'Sealed manifest digest recomputation failed.'
        );
    }

    const repo = session.manifest.repository || {};

    if (
        repo.repoUrl !== session.repoUrl ||
        repo.sourceBranch !== session.sourceBranch ||
        repo.destinationBranch !== session.destinationBranch
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH,
            'Sealed manifest repository identity does not match the session.'
        );
    }

    if (
        session.manifest.comparisonId !== session.comparisonId ||
        session.manifest.deploymentPlanId !== session.deploymentPlanId
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.CORRELATION_MISMATCH,
            'Sealed manifest correlation identifiers do not match the session.'
        );
    }

    const pins = session.manifest.gitPins || {};

    if (
        pins.sourceHeadSha !== session.gitPins.sourceHeadSha ||
        pins.destinationHeadSha !== session.gitPins.destinationHeadSha
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS,
            'Sealed manifest Git pins do not match the session pins.'
        );
    }
}

function validatePublicationPlan(session, plan) {
    const seenExact = new Set();
    const seenLower = new Map();
    const bundlePrefixes = [];

    for (const bundle of session.manifest.bundles || []) {
        bundlePrefixes.push(
            assertPathWithinBundleDirectory(
                bundle.bundleDirectory,
                bundle.bundleDirectory
            )
        );
    }

    for (const entry of plan) {
        if (seenExact.has(entry.relativePath)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                `Duplicate manifest path: ${entry.relativePath}.`
            );
        }

        seenExact.add(entry.relativePath);
        const lower = entry.relativePath.toLowerCase();

        if (seenLower.has(lower) && seenLower.get(lower) !== entry.relativePath) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                `Case-insensitive path collision: ${entry.relativePath}.`
            );
        }

        seenLower.set(lower, entry.relativePath);

        if (!entry.deleted) {
            if (!entry.artifactId) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
                    `Artifact identity missing for ${entry.relativePath}.`
                );
            }

            if (!session.sealedArtifacts?.has(entry.artifactId)) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
                    `Unexpected or missing artifact for ${entry.relativePath}.`,
                    { artifactId: entry.artifactId }
                );
            }
        }
    }

    for (let i = 0; i < bundlePrefixes.length; i += 1) {
        for (let j = i + 1; j < bundlePrefixes.length; j += 1) {
            const left = `${bundlePrefixes[i]}/`;
            const right = `${bundlePrefixes[j]}/`;

            if (
                bundlePrefixes[i] === bundlePrefixes[j] ||
                bundlePrefixes[i].startsWith(right) ||
                bundlePrefixes[j].startsWith(left)
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                    'Bundle directory prefix collision detected.'
                );
            }
        }
    }
}

function assertPublishEligibility(session, body = {}) {
    assertManifestSessionBinding(session);

    if (publicationBlocksBlindRetry(session.publication)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'Publication or revert outcome is uncertain or still in progress.',
            { publication: session.publication?.publishState || null }
        );
    }

    if (
        session.publication?.publishState === LWC_PUBLISH_STATE.PUBLISHED &&
        !publicationHasVerifiedCurrentPaths(session.publication)
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'Publication remote mutation is recorded but current affected paths are not verified.',
            {
                publication: session.publication.publishState,
                reconciliation: session.publication.reconciliation || null
            }
        );
    }

    if (session.publication?.revertState === LWC_REVERT_STATE.REVERTED) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'A reverted session cannot be published again; start a new merge session.'
        );
    }

    const expectedDigest = String(body.integrityDigest || body.manifestDigest || '').trim();

    if (expectedDigest && expectedDigest !== session.manifest.integrityDigest) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_MANIFEST_MISMATCH,
            'Supplied manifest digest does not match the sealed session manifest.'
        );
    }
}

/**
 * Publication engine execution: manifest binding and drift checks apply, but an
 * in-progress publish may proceed only when admittedOperationId matches the
 * server-owned id stored on the session publication record.
 */
function assertPublishExecutionEligibility(session, internal = {}) {
    assertManifestSessionBinding(session);

    const admittedOperationId = internal.admittedOperationId || null;

    if (
        publicationBlocksPublishExecution(session.publication, admittedOperationId)
    ) {
        const publishState = session.publication?.publishState || null;

        if (publishState === LWC_PUBLISH_STATE.PUBLISHING) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS,
                'A publication is already in progress for this session.'
            );
        }

        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'Publication or revert outcome is uncertain or still in progress.',
            { publication: publishState }
        );
    }

    if (session.publication?.revertState === LWC_REVERT_STATE.REVERTED) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_NOT_ELIGIBLE,
            'A reverted session cannot be published again; start a new merge session.'
        );
    }
}

function assertRevertAdmissionEligibility(session) {
    assertManifestSessionBinding(session);

    if (publicationBlocksBlindRetry(session.publication)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Revert is blocked because publication or revert outcome is uncertain or still in progress.',
            {
                publishState: session.publication?.publishState || null,
                revertState: session.publication?.revertState || null
            }
        );
    }

    const publication = session.publication;

    if (
        !publication ||
        ![LWC_PUBLISH_STATE.PUBLISHED, LWC_PUBLISH_STATE.NO_CHANGES].includes(
            publication.publishState
        )
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Session has not been successfully published.',
            { publishState: publication?.publishState ?? null }
        );
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Publication outcome is uncertain; revert is blocked.'
        );
    }
}

function assertRevertExecutionEligibility(session, internal = {}) {
    const admittedOperationId = internal.admittedOperationId || null;

    if (
        publicationBlocksRevertExecution(session.publication, admittedOperationId)
    ) {
        if (session.publication?.revertState === LWC_REVERT_STATE.REVERTING) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_IN_PROGRESS,
                'A revert is already in progress for this session.'
            );
        }

        if (
            session.publication?.publishState === LWC_PUBLISH_STATE.PUBLISHING ||
            session.publication?.publishInProgress
        ) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS,
                'Publication is in progress; revert is blocked.'
            );
        }

        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Revert is blocked because publication outcome is uncertain or in progress.',
            {
                publishState: session.publication?.publishState || null,
                revertState: session.publication?.revertState || null
            }
        );
    }
}

module.exports = {
    assertPublishEligibility,
    assertPublishExecutionEligibility,
    assertRevertAdmissionEligibility,
    assertRevertExecutionEligibility,
    validatePublicationPlan,
    rebuildManifestDigest
};