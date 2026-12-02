'use strict';

const crypto = require('crypto');
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    readTreeEntryAtRef,
    readIndexEntry,
    readStagedBlobBytes,
    stageBlobAtPath,
    stageDeletionAtPath,
    assertSupportedGitMode,
    assertPathIsNotSymlink,
    listStagedPaths,
    revParseHead
} = require('./lwcMergePublishGit.util');

function resolveArtifactBytes(session, entry) {
    if (entry.deleted || !entry.artifactId) {
        return null;
    }

    if (!session.sealedArtifacts?.has(entry.artifactId)) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.ARTIFACT_NOT_FOUND,
            'Sealed artifact was not found for publication.',
            { artifactId: entry.artifactId }
        );
    }

    const bytes = Buffer.from(session.sealedArtifacts.get(entry.artifactId));
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    if (sha256 !== entry.finalArtifactSha256) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
            'Sealed artifact hash does not match manifest.',
            { relativePath: entry.relativePath }
        );
    }

    if (bytes.length !== entry.finalArtifactByteLength) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
            'Sealed artifact byte length does not match manifest.',
            { relativePath: entry.relativePath }
        );
    }

    return bytes;
}

async function buildPrePublishInventory(repoPath, sourceRef, plan, git) {
    const inventory = [];

    for (const entry of plan) {
        const pre = await readTreeEntryAtRef(
            repoPath,
            sourceRef,
            entry.relativePath,
            git
        );

        inventory.push({
            relativePath: entry.relativePath,
            proposedAction: entry.proposedAction,
            deleted: entry.deleted,
            prePublishExists: pre.exists,
            prePublishGitBlobId: pre.gitBlobId || null,
            prePublishSha256: pre.exists ? pre.sha256 : null,
            prePublishByteLength: pre.exists ? pre.byteLength : 0,
            prePublishGitMode: pre.exists ? pre.mode : null
        });
    }

    return inventory;
}

function shouldStageEntry(entry, pre) {
    if (entry.deleted || entry.proposedAction === PROPOSED_ACTION.DELETE) {
        return pre.prePublishExists === true;
    }

    if (entry.proposedAction === PROPOSED_ACTION.NO_CHANGE) {
        if (entry.deleted) {
            return true;
        }

        return (
            !pre.prePublishExists ||
            pre.prePublishSha256 !== entry.finalArtifactSha256 ||
            pre.prePublishByteLength !== entry.finalArtifactByteLength ||
            String(pre.prePublishGitMode || '') !==
                String(entry.finalGitMode || '100644')
        );
    }

    return true;
}

async function stagePublicationPlan(repoPath, session, plan, prePublishInventory, git) {
    const changedPaths = [];

    for (let index = 0; index < plan.length; index += 1) {
        const entry = plan[index];
        const pre = prePublishInventory[index];

        await assertPathIsNotSymlink(repoPath, entry.relativePath);

        if (!shouldStageEntry(entry, pre)) {
            continue;
        }

        if (entry.deleted || entry.proposedAction === PROPOSED_ACTION.DELETE) {
            await stageDeletionAtPath(repoPath, entry.relativePath, git);
            changedPaths.push(entry.relativePath);
            continue;
        }

        const bytes = resolveArtifactBytes(session, entry);
        const mode = assertSupportedGitMode(entry.finalGitMode || '100644');

        await stageBlobAtPath(repoPath, entry.relativePath, bytes, mode, git);
        changedPaths.push(entry.relativePath);
    }

    return [...new Set(changedPaths)];
}

async function verifyStagedIndexMatchesPlan(repoPath, plan, changedPaths, git) {
    const changedSet = new Set(changedPaths);
    const stagedPaths = await listStagedPaths(repoPath, git);
    const stagedSet = new Set(stagedPaths);

    for (const staged of stagedSet) {
        if (!changedSet.has(staged)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Unexpected staged path: ${staged}.`
            );
        }
    }

    for (const expected of changedSet) {
        if (!stagedSet.has(expected)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Expected staged path missing: ${expected}.`
            );
        }
    }

    for (const entry of plan) {
        if (!changedSet.has(entry.relativePath)) {
            if (entry.deleted) {
                const indexEntry = await readIndexEntry(
                    repoPath,
                    entry.relativePath,
                    git
                );

                if (indexEntry.exists) {
                    throw new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                        `Deleted path remains in index: ${entry.relativePath}.`
                    );
                }
            }

            continue;
        }

        if (entry.deleted) {
            const indexEntry = await readIndexEntry(
                repoPath,
                entry.relativePath,
                git
            );

            if (indexEntry.exists) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                    `Deleted path remains in index: ${entry.relativePath}.`
                );
            }

            continue;
        }

        const indexEntry = await readIndexEntry(repoPath, entry.relativePath, git);

        if (!indexEntry.exists) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Missing staged index entry for ${entry.relativePath}.`
            );
        }

        const mode = assertSupportedGitMode(entry.finalGitMode || '100644');

        if (String(indexEntry.mode) !== String(mode)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Staged mode mismatch for ${entry.relativePath}.`,
                { expected: mode, actual: indexEntry.mode }
            );
        }

        const stagedBytes = await readStagedBlobBytes(repoPath, entry.relativePath, git);
        const sha256 = crypto
            .createHash('sha256')
            .update(stagedBytes)
            .digest('hex');

        if (sha256 !== entry.finalArtifactSha256) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
                `Staged blob bytes do not match manifest for ${entry.relativePath}.`,
                { relativePath: entry.relativePath }
            );
        }

        if (stagedBytes.length !== entry.finalArtifactByteLength) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_ARTIFACT_MISMATCH,
                `Staged blob length mismatch for ${entry.relativePath}.`
            );
        }
    }
}

async function verifyCommitTreeMatchesPlan(repoPath, commitSha, plan, git) {
    for (const entry of plan) {
        if (entry.deleted) {
            const atCommit = await readTreeEntryAtRef(
                repoPath,
                commitSha,
                entry.relativePath,
                git
            );

            if (atCommit.exists) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                    `Committed tree still contains deleted path ${entry.relativePath}.`
                );
            }

            continue;
        }

        const atCommit = await readTreeEntryAtRef(
            repoPath,
            commitSha,
            entry.relativePath,
            git
        );

        if (
            !atCommit.exists ||
            atCommit.sha256 !== entry.finalArtifactSha256 ||
            atCommit.byteLength !== entry.finalArtifactByteLength
        ) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                `Committed tree mismatch for ${entry.relativePath}.`
            );
        }

        const mode = assertSupportedGitMode(entry.finalGitMode || '100644');

        if (String(atCommit.mode) !== String(mode)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                `Committed tree mode mismatch for ${entry.relativePath}.`,
                { expected: mode, actual: atCommit.mode }
            );
        }
    }
}

async function verifyNoChangeBundleTree(repoPath, sourceRef, plan, git) {
    for (const entry of plan) {
        const atRef = await readTreeEntryAtRef(
            repoPath,
            sourceRef,
            entry.relativePath,
            git
        );

        if (entry.deleted) {
            if (!atRef.exists) {
                continue;
            }

            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_BUNDLE_INTEGRITY_FAILED,
                `NO_CHANGES publication requires absence at source for deleted path ${entry.relativePath}.`,
                { relativePath: entry.relativePath }
            );
        }

        if (
            !atRef.exists ||
            atRef.sha256 !== entry.finalArtifactSha256 ||
            atRef.byteLength !== entry.finalArtifactByteLength
        ) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Source tree does not match sealed artifact for ${entry.relativePath}.`
            );
        }

        const mode = assertSupportedGitMode(entry.finalGitMode || '100644');

        if (String(atRef.mode) !== String(mode)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.PUBLISH_STAGING_MISMATCH,
                `Source tree mode does not match manifest for ${entry.relativePath}.`
            );
        }
    }
}

function buildPostInventory(plan, prePublishInventory, gitMetaByPath = new Map()) {
    return prePublishInventory.map((pre, index) => {
        const entry = plan[index];
        const meta = gitMetaByPath.get(entry.relativePath) || {};

        if (entry.deleted) {
            return {
                ...pre,
                postPublishExists: false,
                postPublishGitBlobId: null,
                postPublishSha256: null,
                postPublishByteLength: 0,
                postPublishGitMode: null
            };
        }

        return {
            ...pre,
            postPublishExists: true,
            postPublishGitBlobId:
                meta.gitBlobId || pre.prePublishGitBlobId || null,
            postPublishSha256: entry.finalArtifactSha256,
            postPublishByteLength: entry.finalArtifactByteLength,
            postPublishGitMode:
                entry.finalGitMode ||
                meta.mode ||
                pre.prePublishGitMode ||
                '100644'
        };
    });
}

module.exports = {
    buildPrePublishInventory,
    stagePublicationPlan,
    verifyStagedIndexMatchesPlan,
    verifyCommitTreeMatchesPlan,
    verifyNoChangeBundleTree,
    buildPostInventory,
    shouldStageEntry
};