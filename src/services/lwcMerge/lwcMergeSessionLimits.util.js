'use strict';

const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

const DEFAULT_MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_SESSION_RETAINED_BYTES = 50 * 1024 * 1024;

let maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES;
let maxSessionRetainedBytes = DEFAULT_MAX_SESSION_RETAINED_BYTES;

function setSessionLimitsForTests(overrides = {}) {
    if (Number.isFinite(overrides.maxArtifactBytes)) {
        maxArtifactBytes = overrides.maxArtifactBytes;
    }

    if (Number.isFinite(overrides.maxSessionRetainedBytes)) {
        maxSessionRetainedBytes = overrides.maxSessionRetainedBytes;
    }
}

function resetSessionLimitsForTests() {
    maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES;
    maxSessionRetainedBytes = DEFAULT_MAX_SESSION_RETAINED_BYTES;
}

function assertArtifactWithinLimit(buffer, relativePath = '') {
    const size = buffer?.length || 0;

    if (size > maxArtifactBytes) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
            `Artifact byte length exceeds limit for ${relativePath || 'artifact'}.`,
            { byteLength: size, maxArtifactBytes }
        );
    }
}

function measureBundlesRetainedBytes(bundles = []) {
    let total = 0;

    for (const bundle of bundles) {
        if (bundle.proposedByteStore instanceof Map) {
            for (const buffer of bundle.proposedByteStore.values()) {
                total += buffer?.length || 0;
            }
        }

        if (bundle.sealedArtifacts instanceof Map) {
            for (const buffer of bundle.sealedArtifacts.values()) {
                total += buffer?.length || 0;
            }
        }
    }

    return total;
}

function assertSessionRetainedWithinLimit(bundles = []) {
    const total = measureBundlesRetainedBytes(bundles);

    if (total > maxSessionRetainedBytes) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
            'Session retained artifact memory exceeds configured limit.',
            { totalBytes: total, maxSessionRetainedBytes }
        );
    }
}

module.exports = {
    DEFAULT_MAX_ARTIFACT_BYTES,
    DEFAULT_MAX_SESSION_RETAINED_BYTES,
    assertArtifactWithinLimit,
    assertSessionRetainedWithinLimit,
    measureBundlesRetainedBytes,
    setSessionLimitsForTests,
    resetSessionLimitsForTests,
    getMaxArtifactBytes: () => maxArtifactBytes,
    getMaxSessionRetainedBytes: () => maxSessionRetainedBytes
};