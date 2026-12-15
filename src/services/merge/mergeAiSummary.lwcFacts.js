'use strict';

const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');

const ONE_SIDED_CHANGE_CLASSIFICATIONS = new Set([
    CHANGE_CLASSIFICATION.UNCHANGED,
    CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
    CHANGE_CLASSIFICATION.DESTINATION_MODIFIED,
    CHANGE_CLASSIFICATION.BOTH_MODIFIED_IDENTICALLY,
    CHANGE_CLASSIFICATION.SOURCE_ADDED,
    CHANGE_CLASSIFICATION.DESTINATION_ADDED,
    CHANGE_CLASSIFICATION.BOTH_ADDED_IDENTICALLY,
    CHANGE_CLASSIFICATION.BOTH_DELETED
]);

function fileRepresentsConflictEvidence(file) {
    const classification = file.changeClassification;

    if (!classification || classification === CHANGE_CLASSIFICATION.UNCHANGED) {
        return false;
    }

    if (ONE_SIDED_CHANGE_CLASSIFICATIONS.has(classification)) {
        return false;
    }

    return true;
}

function isFileUnresolved(file) {
    return (
        file.resolutionStatus === RESOLUTION_STATUS.UNRESOLVED_CONFLICT ||
        file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
    );
}

function isFileResolutionComplete(file) {
    return (
        file.resolutionStatus === RESOLUTION_STATUS.AUTO_RESOLVED ||
        file.resolutionStatus === RESOLUTION_STATUS.DELETION_PENDING
    );
}

function countMethodLevelUnresolved(file) {
    const preview = file.methodMergePreview;

    if (!preview || preview.fullyResolved === true) {
        return 0;
    }

    return (
        (preview.unresolvedMethods || []).length +
        (preview.orderingConflicts || []).length +
        (preview.parseFailures || []).length
    );
}

function computeLwcFileStatistics(files = []) {
    const stats = {
        fileCount: files.length,
        unchangedFileCount: 0,
        autoResolvedFileCount: 0,
        resolvedConflictCount: 0,
        unresolvedConflictCount: 0,
        methodMergeRequiredFileCount: 0,
        addedFileCount: 0,
        modifiedFileCount: 0,
        deletedFileCount: 0
    };

    for (const file of files) {
        const classification = file.changeClassification;

        if (classification === CHANGE_CLASSIFICATION.UNCHANGED) {
            stats.unchangedFileCount += 1;
        }

        if (file.proposedAction === 'ADD') {
            stats.addedFileCount += 1;
        } else if (file.proposedAction === 'DELETE') {
            stats.deletedFileCount += 1;
        } else if (
            classification &&
            classification !== CHANGE_CLASSIFICATION.UNCHANGED
        ) {
            stats.modifiedFileCount += 1;
        }

        if (file.resolutionStatus === RESOLUTION_STATUS.METHOD_MERGE_REQUIRED) {
            stats.methodMergeRequiredFileCount += 1;
        }

        if (isFileUnresolved(file)) {
            stats.unresolvedConflictCount += 1;
            continue;
        }

        const methodUnresolved = countMethodLevelUnresolved(file);

        if (methodUnresolved > 0) {
            stats.unresolvedConflictCount += 1;
            continue;
        }

        if (
            fileRepresentsConflictEvidence(file) &&
            isFileResolutionComplete(file)
        ) {
            stats.resolvedConflictCount += 1;
        } else if (
            file.resolutionStatus === RESOLUTION_STATUS.AUTO_RESOLVED &&
            classification !== CHANGE_CLASSIFICATION.UNCHANGED
        ) {
            stats.autoResolvedFileCount += 1;
        }
    }

    return stats;
}

function aggregateLwcBundleStatistics(bundles = []) {
    const combined = {
        fileCount: 0,
        unchangedFileCount: 0,
        autoResolvedFileCount: 0,
        resolvedConflictCount: 0,
        unresolvedConflictCount: 0,
        methodMergeRequiredFileCount: 0,
        addedFileCount: 0,
        modifiedFileCount: 0,
        deletedFileCount: 0
    };

    for (const bundle of bundles) {
        const stats = computeLwcFileStatistics(bundle.preview?.files || []);

        for (const key of Object.keys(combined)) {
            combined[key] += stats[key];
        }
    }

    return combined;
}

module.exports = {
    computeLwcFileStatistics,
    aggregateLwcBundleStatistics,
    fileRepresentsConflictEvidence,
    isFileUnresolved
};