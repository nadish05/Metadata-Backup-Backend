'use strict';

const { SESSION_STATUS } = require('./lwcMergeSession.store');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');

const INSPECTION_SCOPE = Object.freeze({
    ACTIVE: 'ACTIVE',
    HISTORICAL: 'HISTORICAL'
});

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function hasValidManifestAndInventory(session) {
    if (!session?.manifest?.bundles?.length) {
        return false;
    }

    if (!Array.isArray(session.bundles) || !session.bundles.length) {
        return false;
    }

    for (const bundle of session.bundles) {
        if (!bundle?.inventory?.files?.length || !bundle?.preview?.files?.length) {
            return false;
        }
    }

    if (!(session.sealedArtifacts instanceof Map)) {
        return false;
    }

    return true;
}

function publicationBlocksHistoricalInspection(publication) {
    if (!publication || typeof publication !== 'object') {
        return true;
    }

    if (publication.publishInProgress === true) {
        return true;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISHING) {
        return true;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN) {
        return true;
    }

    if (publication.publishState === LWC_PUBLISH_STATE.PUBLISH_FAILED) {
        return true;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERTING) {
        return true;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERT_OUTCOME_UNKNOWN) {
        return true;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERT_FAILED) {
        return true;
    }

    return false;
}

function publicationConfirmsHistoricalInspection(publication) {
    if (publicationBlocksHistoricalInspection(publication)) {
        return false;
    }

    if (publication.revertState === LWC_REVERT_STATE.REVERTED) {
        return (
            publication.publishState === LWC_PUBLISH_STATE.PUBLISHED ||
            publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES
        );
    }

    return (
        publication.publishState === LWC_PUBLISH_STATE.PUBLISHED ||
        publication.publishState === LWC_PUBLISH_STATE.NO_CHANGES
    );
}

/**
 * Server-owned predicate: historical content read may skip live branch HEAD pin checks.
 */
function isEligibleForHistoricalContentInspection(session) {
    if (!session || session.status !== SESSION_STATUS.SEALED) {
        return false;
    }

    if (!hasValidManifestAndInventory(session)) {
        return false;
    }

    return publicationConfirmsHistoricalInspection(session.publication);
}

function resolveContentInspectionScope(session) {
    return isEligibleForHistoricalContentInspection(session)
        ? INSPECTION_SCOPE.HISTORICAL
        : INSPECTION_SCOPE.ACTIVE;
}

function findManifestFileEntry(session, bundleIdentity, relativePath) {
    const normalizedPath = normalizePosixPath(relativePath);

    for (const bundle of session.manifest?.bundles || []) {
        if (bundle.bundleIdentity !== bundleIdentity) {
            continue;
        }

        const file = (bundle.files || []).find(
            (entry) => normalizePosixPath(entry.relativePath) === normalizedPath
        );

        if (file) {
            return file;
        }
    }

    return null;
}

module.exports = {
    INSPECTION_SCOPE,
    isEligibleForHistoricalContentInspection,
    resolveContentInspectionScope,
    findManifestFileEntry,
    hasValidManifestAndInventory,
    publicationBlocksHistoricalInspection,
    publicationConfirmsHistoricalInspection
};