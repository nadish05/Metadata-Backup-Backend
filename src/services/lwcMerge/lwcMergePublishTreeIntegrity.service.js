'use strict';

const crypto = require('crypto');
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { shouldStageEntry } = require('./lwcMergePublishStaging.service');
const {
    assertSupportedGitMode,
    normalizePosixRelativePath,
    revParseHead,
    listRecursiveTreeEntryMap,
    listStagedPaths,
    computeGitBlobObjectId
} = require('./lwcMergePublishGit.util');

function resolveArtifactBytes(session, entry) {
    if (entry.deleted || !entry.artifactId) {
        return null;
    }

    if (!session.sealedArtifacts?.has(entry.artifactId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
            'Sealed artifact was not found for publication tree verification.',
            { artifactId: entry.artifactId }
        );
    }

    const bytes = Buffer.from(session.sealedArtifacts.get(entry.artifactId));
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    if (sha256 !== entry.finalArtifactSha256) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
            'Sealed artifact hash does not match manifest during tree verification.',
            { relativePath: entry.relativePath }
        );
    }

    if (bytes.length !== entry.finalArtifactByteLength) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
            'Sealed artifact byte length does not match manifest during tree verification.',
            { relativePath: entry.relativePath }
        );
    }

    return bytes;
}

function treeEntryKeysEqual(left, right) {
    return (
        String(left?.mode || '') === String(right?.mode || '') &&
        String(left?.type || '') === String(right?.type || '') &&
        String(left?.gitObjectId || '') === String(right?.gitObjectId || '')
    );
}

function compareTreeMaps(expected, actual, context) {
    const unexpectedPaths = [];
    const missingPaths = [];
    const mismatchedPaths = [];

    for (const [entryPath, expectedEntry] of expected) {
        const actualEntry = actual.get(entryPath);

        if (!actualEntry) {
            missingPaths.push(entryPath);
            continue;
        }

        if (!treeEntryKeysEqual(expectedEntry, actualEntry)) {
            mismatchedPaths.push({
                path: entryPath,
                expected: expectedEntry,
                actual: actualEntry
            });
        }
    }

    for (const entryPath of actual.keys()) {
        if (!expected.has(entryPath)) {
            unexpectedPaths.push(entryPath);
        }
    }

    if (unexpectedPaths.length || missingPaths.length || mismatchedPaths.length) {
        const errorCode =
            context === 'revert'
                ? LWC_MERGE_ERROR.REVERT_GIT_ERROR
                : LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED;

        const details = {
            unexpectedPaths,
            missingPaths,
            mismatchedPaths: mismatchedPaths.map((entry) => entry.path)
        };

        throw new LwcMergeSessionError(
            errorCode,
            `Complete ${context} tree verification failed.`,
            details
        );
    }
}

async function buildExpectedPublicationTreeMap(
    session,
    sourceRef,
    plan,
    prePublishInventory,
    repoPath,
    git
) {
    const sourceMap = await listRecursiveTreeEntryMap(repoPath, sourceRef, git);
    const expected = new Map(sourceMap);

    for (let index = 0; index < plan.length; index += 1) {
        const entry = plan[index];
        const pre = prePublishInventory[index];
        const normalizedPath = normalizePosixRelativePath(entry.relativePath);

        if (entry.deleted || entry.proposedAction === PROPOSED_ACTION.DELETE) {
            if (pre.prePublishExists) {
                expected.delete(normalizedPath);
            }

            continue;
        }

        if (!shouldStageEntry(entry, pre)) {
            const sourceEntry = sourceMap.get(normalizedPath);

            if (!sourceEntry) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                    `Expected unchanged path missing from source tree: ${normalizedPath}.`
                );
            }

            expected.set(normalizedPath, sourceEntry);
            continue;
        }

        const bytes = resolveArtifactBytes(session, entry);
        const mode = assertSupportedGitMode(entry.finalGitMode || '100644');
        const gitObjectId = await computeGitBlobObjectId(repoPath, bytes);

        expected.set(normalizedPath, {
            mode: String(mode),
            type: 'blob',
            gitObjectId
        });
    }

    return expected;
}

async function verifyPublicationCommitTreeIntegrity({
    repoPath,
    sourceParentSha,
    candidateCommitSha,
    session,
    plan,
    prePublishInventory,
    git
}) {
    const parentSha = await revParseHead(
        repoPath,
        `${candidateCommitSha}^`,
        git
    );

    if (parentSha !== sourceParentSha) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
            'Publication candidate commit parent does not match pinned source head.',
            { expectedParent: sourceParentSha, actualParent: parentSha }
        );
    }

    const expected = await buildExpectedPublicationTreeMap(
        session,
        sourceParentSha,
        plan,
        prePublishInventory,
        repoPath,
        git
    );
    const actual = await listRecursiveTreeEntryMap(
        repoPath,
        candidateCommitSha,
        git
    );

    compareTreeMaps(expected, actual, 'publication');
}

async function verifyNoChangePublicationTreeIntegrity({
    repoPath,
    sourcePin,
    session,
    plan,
    prePublishInventory,
    git
}) {
    const stagedPaths = await listStagedPaths(repoPath, git);

    if (stagedPaths.length > 0) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
            'NO_CHANGES publication produced staged index changes.',
            { stagedPaths }
        );
    }

    const expected = await buildExpectedPublicationTreeMap(
        session,
        sourcePin,
        plan,
        prePublishInventory,
        repoPath,
        git
    );
    const actual = await listRecursiveTreeEntryMap(repoPath, sourcePin, git);

    compareTreeMaps(expected, actual, 'publication');
}

async function buildExpectedRevertTreeMap(
    repoPath,
    preRevertHeadSha,
    affectedPathInventory,
    git
) {
    const baseMap = await listRecursiveTreeEntryMap(repoPath, preRevertHeadSha, git);
    const expected = new Map(baseMap);

    for (const entry of affectedPathInventory) {
        const normalizedPath = normalizePosixRelativePath(entry.relativePath);

        if (entry.postPublishExists && !entry.prePublishExists) {
            expected.delete(normalizedPath);
            continue;
        }

        if (!entry.prePublishExists) {
            continue;
        }

        if (!entry.prePublishGitBlobId) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_GIT_ERROR,
                `Missing pre-publish Git object for ${entry.relativePath}.`
            );
        }

        expected.set(normalizedPath, {
            mode: String(entry.prePublishGitMode || '100644'),
            type: 'blob',
            gitObjectId: entry.prePublishGitBlobId
        });
    }

    return expected;
}

async function verifyRevertCommitTreeIntegrity({
    repoPath,
    preRevertHeadSha,
    candidateCommitSha,
    affectedPathInventory,
    git
}) {
    const parentSha = await revParseHead(
        repoPath,
        `${candidateCommitSha}^`,
        git
    );

    if (parentSha !== preRevertHeadSha) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_GIT_ERROR,
            'Revert candidate commit parent does not match verified pre-revert source head.',
            { expectedParent: preRevertHeadSha, actualParent: parentSha }
        );
    }

    const expected = await buildExpectedRevertTreeMap(
        repoPath,
        preRevertHeadSha,
        affectedPathInventory,
        git
    );
    const actual = await listRecursiveTreeEntryMap(
        repoPath,
        candidateCommitSha,
        git
    );

    compareTreeMaps(expected, actual, 'revert');
}

module.exports = {
    verifyPublicationCommitTreeIntegrity,
    verifyNoChangePublicationTreeIntegrity,
    verifyRevertCommitTreeIntegrity,
    buildExpectedPublicationTreeMap,
    buildExpectedRevertTreeMap,
    resolveArtifactBytes
};