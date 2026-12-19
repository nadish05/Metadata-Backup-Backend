'use strict';

const path = require('path');
const { shellQuote } = require('../apexMerge/apexMergeGit.service');
const { PROPOSED_ACTION } = require('./lwcMergeFile.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    assertLwcRepositoryWriteAuthorized,
    resolveExecuteSourceBranchPush
} = require('./lwcMergePublishAuth.util');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('./lwcMergePublish.state');
const { reconcilePublishPushOutcome } = require('./lwcMergePublishReconcile.service');
const { buildAttemptEvidence } = require('./lwcMergePublishEvidence.util');
const {
    runGit,
    fetchOriginForPublication,
    normalizeBranchRef,
    configureLocalGitIdentity,
    revParseHead,
    isAncestor,
    readTreeEntryAtRef,
    readGitBlobBytes,
    checkoutSourceAtPin,
    stageBlobAtPath,
    stageDeletionAtPath,
    assertSupportedGitMode,
    listStagedPaths,
    readIndexEntry,
    readStagedBlobBytes
} = require('./lwcMergePublishGit.util');
const crypto = require('crypto');
const { assertRevertExecutionEligibility } = require('./lwcMergePublishIntegrity.service');
const {
    verifyRevertCommitTreeIntegrity
} = require('./lwcMergePublishTreeIntegrity.service');

async function resolveParentSha(repoPath, commitSha, git = runGit) {
    const parent = String(
        await git(repoPath, `rev-parse ${shellQuote(`${commitSha}^`)}`)
    ).trim();

    if (!parent) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_HISTORY_DIVERGED,
            'Unable to resolve parent of published commit.',
            { publishedCommitSha: commitSha }
        );
    }

    return parent;
}

function buildRevertPathInventory(session) {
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

    const inventory = publication.pathInventory || [];

    if (!inventory.length && publication.publishState === LWC_PUBLISH_STATE.PUBLISHED) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Publication path inventory is missing.'
        );
    }

    return {
        publishedCommitSha: publication.publishedCommitSha,
        prePublishSourceHeadSha: publication.prePublishSourceHeadSha,
        pathInventory: inventory.filter(
            (entry) =>
                entry.postPublishExists !== entry.prePublishExists ||
                entry.postPublishSha256 !== entry.prePublishSha256 ||
                String(entry.postPublishGitMode || '') !==
                    String(entry.prePublishGitMode || '')
        )
    };
}

async function assertPublishedPathsUnchanged(repoPath, remoteHead, pathInventory, git) {
    for (const entry of pathInventory) {
        const current = await readTreeEntryAtRef(
            repoPath,
            remoteHead,
            entry.relativePath,
            git
        );

        if (entry.postPublishExists) {
            if (
                !current.exists ||
                current.sha256 !== entry.postPublishSha256 ||
                current.byteLength !== entry.postPublishByteLength
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.REVERT_DRIFT_DETECTED,
                    `Published path ${entry.relativePath} has drifted on source branch.`,
                    {
                        relativePath: entry.relativePath,
                        expectedSha256: entry.postPublishSha256,
                        actualSha256: current.exists ? current.sha256 : null
                    }
                );
            }

            if (
                String(current.mode || '') !==
                String(entry.postPublishGitMode || '100644')
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.REVERT_MODE_DRIFT_DETECTED,
                    `Published path ${entry.relativePath} has mode drift on source branch.`,
                    {
                        relativePath: entry.relativePath,
                        expectedMode: entry.postPublishGitMode,
                        actualMode: current.mode
                    }
                );
            }
        } else if (current.exists) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_DRIFT_DETECTED,
                `Deleted path ${entry.relativePath} is present on source branch.`,
                { relativePath: entry.relativePath }
            );
        }
    }
}

async function revertLwcMergeInRepo(
    session,
    { repoPath, deps = {}, admittedOperationId = null } = {}
) {
    assertLwcRepositoryWriteAuthorized({ repoPath, session });
    assertRevertExecutionEligibility(session, { admittedOperationId });

    if (!String(admittedOperationId || '').trim()) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
            'Revert engine execution requires a server-owned operation id.'
        );
    }

    const git = deps.runGit || runGit;
    const { publishedCommitSha, prePublishSourceHeadSha, pathInventory } =
        buildRevertPathInventory(session);

    const sourceBranch = normalizeBranchRef(session.sourceBranch);
    const destPin = session.gitPins.destinationHeadSha;
    const existing = session.publication;

    if (existing?.revertState === LWC_REVERT_STATE.REVERTED && existing.revertCommitSha) {
        const remoteHead = await revParseHead(
            repoPath,
            `origin/${sourceBranch}`,
            git
        );

        if (remoteHead === existing.revertCommitSha) {
            return {
                revertState: LWC_REVERT_STATE.REVERTED,
                revertCommitSha: existing.revertCommitSha,
                revertedAt: existing.revertedAt,
                idempotent: true,
                freshRemoteVerification: false,
                verificationScope: 'historical_stored_evidence'
            };
        }
    }

    await fetchOriginForPublication(repoPath, git);

    const remoteHead = await revParseHead(repoPath, `origin/${sourceBranch}`, git);
    const preRevertHeadSha = remoteHead;

    if (!pathInventory.length) {
        const verificationInventory = session.publication?.pathInventory || [];

        if (verificationInventory.length) {
            await assertPublishedPathsUnchanged(
                repoPath,
                remoteHead,
                verificationInventory,
                git
            );
        }

        const noGitReconciliation = {
            observedRemoteHeadSha: remoteHead,
            currentPathsVerified: true,
            remoteMutationProven: true,
            candidateRelationship: 'NO_OP_REVERT'
        };

        return {
            revertState: LWC_REVERT_STATE.REVERTED,
            revertCommitSha: null,
            observedRemoteHeadSha: remoteHead,
            revertedAt: new Date().toISOString(),
            noGitCommit: true,
            revertReconciliation: noGitReconciliation,
            currentPathsVerified: true,
            freshRemoteVerification: true,
            verificationScope: 'fresh_remote_observation'
        };
    }

    if (publishedCommitSha !== prePublishSourceHeadSha) {
        const ancestorOk = await isAncestor(
            repoPath,
            publishedCommitSha,
            remoteHead,
            git
        );

        if (!ancestorOk) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_HISTORY_DIVERGED,
                'Published commit is not an ancestor of current source branch HEAD.',
                { publishedCommitSha, remoteHead }
            );
        }

        const parentSha = await resolveParentSha(repoPath, publishedCommitSha, git);

        if (parentSha !== prePublishSourceHeadSha) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_HISTORY_DIVERGED,
                'Pre-publish SHA does not match parent of published commit.',
                { prePublishSourceHeadSha, parentSha, publishedCommitSha }
            );
        }
    }

    await assertPublishedPathsUnchanged(repoPath, remoteHead, pathInventory, git);

    await checkoutSourceAtPin(repoPath, sourceBranch, remoteHead, git);

    const pathsToStage = [];

    for (const entry of pathInventory) {
        if (entry.postPublishExists && !entry.prePublishExists) {
            await stageDeletionAtPath(repoPath, entry.relativePath, git);
            pathsToStage.push(entry.relativePath);
            continue;
        }

        if (!entry.postPublishExists && entry.prePublishExists) {
            const pre = await readTreeEntryAtRef(
                repoPath,
                prePublishSourceHeadSha,
                entry.relativePath,
                git
            );

            if (!pre.exists || pre.sha256 !== entry.prePublishSha256) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
                    `Pre-publish bytes missing for ${entry.relativePath}.`
                );
            }

            const bytes = await readGitBlobBytes(repoPath, pre.gitBlobId);
            const mode = assertSupportedGitMode(
                entry.prePublishGitMode || pre.mode || '100644'
            );

            await stageBlobAtPath(repoPath, entry.relativePath, bytes, mode, git);
            pathsToStage.push(entry.relativePath);
            continue;
        }

        const pre = await readTreeEntryAtRef(
            repoPath,
            prePublishSourceHeadSha,
            entry.relativePath,
            git
        );

        if (!pre.exists || pre.sha256 !== entry.prePublishSha256) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_NOT_ELIGIBLE,
                `Pre-publish snapshot unavailable for ${entry.relativePath}.`
            );
        }

        const bytes = await readGitBlobBytes(repoPath, pre.gitBlobId);
        const mode = assertSupportedGitMode(
            entry.prePublishGitMode || pre.mode || '100644'
        );

        await stageBlobAtPath(repoPath, entry.relativePath, bytes, mode, git);
        pathsToStage.push(entry.relativePath);
    }

    if (!pathsToStage.length) {
        const noGitReconciliation = {
            observedRemoteHeadSha: remoteHead,
            currentPathsVerified: true,
            remoteMutationProven: true,
            candidateRelationship: 'NO_OP_REVERT'
        };

        return {
            revertState: LWC_REVERT_STATE.REVERTED,
            revertCommitSha: null,
            observedRemoteHeadSha: remoteHead,
            revertedAt: new Date().toISOString(),
            noGitCommit: true,
            revertReconciliation: noGitReconciliation,
            currentPathsVerified: true,
            freshRemoteVerification: true,
            verificationScope: 'fresh_remote_observation'
        };
    }

    await configureLocalGitIdentity(repoPath, git);

    const stagedPaths = await listStagedPaths(repoPath, git);
    const stagedSet = new Set(stagedPaths);

    for (const expected of pathsToStage) {
        if (!stagedSet.has(expected)) {
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.REVERT_GIT_ERROR,
                `Revert staging missing path ${expected}.`
            );
        }
    }

    for (const relativePath of pathsToStage) {
        const indexEntry = await readIndexEntry(repoPath, relativePath, git);
        const stagedBytes = await readStagedBlobBytes(repoPath, relativePath, git);
        const entry = pathInventory.find((row) => row.relativePath === relativePath);

        if (!entry) {
            continue;
        }

        if (entry.prePublishExists) {
            if (
                crypto.createHash('sha256').update(stagedBytes).digest('hex') !==
                entry.prePublishSha256
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.REVERT_GIT_ERROR,
                    `Revert staging bytes mismatch for ${relativePath}.`
                );
            }

            if (
                String(indexEntry.mode) !==
                String(entry.prePublishGitMode || indexEntry.mode)
            ) {
                throw new LwcMergeSessionError(
                    LWC_MERGE_ERROR.REVERT_MODE_DRIFT_DETECTED,
                    `Revert staging mode mismatch for ${relativePath}.`
                );
            }
        }
    }

    const message = `LWC merge revert ${session.lwcMergeSessionId}`;

    await git(repoPath, `commit -m ${JSON.stringify(message)}`);

    const localHead = await revParseHead(repoPath, 'HEAD', git);

    await verifyRevertCommitTreeIntegrity({
        repoPath,
        preRevertHeadSha,
        candidateCommitSha: localHead,
        affectedPathInventory: pathInventory,
        git
    });

    const restoreInventory = pathInventory.map((entry) => ({
        ...entry,
        postPublishExists: entry.prePublishExists,
        postPublishSha256: entry.prePublishSha256,
        postPublishByteLength: entry.prePublishByteLength,
        postPublishGitMode: entry.prePublishGitMode,
        postPublishGitBlobId: entry.prePublishGitBlobId || null
    }));

    const attemptEvidence = buildAttemptEvidence(session, {
        operationId: admittedOperationId,
        expectedRemoteHeadSha: preRevertHeadSha,
        candidateCommitSha: localHead,
        candidateParentSha: preRevertHeadSha,
        pathInventory: restoreInventory,
        prePublishInventory: pathInventory
    });

    let pushError = null;
    const executePush = deps.executePush || resolveExecuteSourceBranchPush(session);

    try {
        await executePush(repoPath, sourceBranch);
    } catch (error) {
        pushError = error;
    }

    const reconciliation = await reconcilePublishPushOutcome({
        repoPath,
        sourceBranch,
        candidateCommitSha: localHead,
        pathInventory: restoreInventory,
        git,
        pushError
    });

    if (!reconciliation.remoteMutationProven) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_OUTCOME_UNKNOWN,
            'Revert push outcome could not be confirmed.',
            {
                candidateCommitSha: localHead,
                reconciliation,
                attemptEvidence,
                pushError
            }
        );
    }

    if (!reconciliation.currentPathsVerified) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_CURRENT_PATHS_UNVERIFIED,
            'Revert commit is on the remote branch but restored paths are not verified at current HEAD.',
            {
                candidateCommitSha: localHead,
                reconciliation,
                attemptEvidence,
                revertCommitSha: localHead
            }
        );
    }

  let destinationPinDrift = null;

    try {
        const destAfter = await revParseHead(
            repoPath,
            `origin/${normalizeBranchRef(session.destinationBranch)}`,
            git
        );

        if (destAfter !== destPin) {
            destinationPinDrift = {
                expected: destPin,
                actual: destAfter,
                status: 'drifted'
            };
        } else {
            destinationPinDrift = {
                expected: destPin,
                actual: destAfter,
                status: 'unchanged'
            };
        }
    } catch (error) {
        destinationPinDrift = {
            expected: destPin,
            actual: null,
            status: 'unknown'
        };
    }

    reconciliation.destinationPinDrift = destinationPinDrift;

    if (destinationPinDrift?.status === 'drifted') {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_STALE_GIT_PINS,
            'Destination branch changed during revert.',
            {
                expected: destPin,
                actual: destinationPinDrift.actual,
                reconciliation,
                attemptEvidence,
                revertCommitSha: localHead
            }
        );
    }

    return {
        revertState: LWC_REVERT_STATE.REVERTED,
        revertCommitSha: localHead,
        observedRemoteHeadSha: reconciliation.observedRemoteHeadSha || null,
        revertedAt: new Date().toISOString(),
        revertedPaths: pathsToStage,
        attemptEvidence,
        revertReconciliation: reconciliation,
        currentPathsVerified: true,
        freshRemoteVerification: true,
        verificationScope: 'fresh_remote_observation'
    };
}

function assertRevertEligible(session) {
    if (session.publication?.revertState === LWC_REVERT_STATE.REVERTING) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.REVERT_IN_PROGRESS,
            'A revert is already in progress for this session.'
        );
    }

    if (session.publication?.publishInProgress) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.PUBLISH_IN_PROGRESS,
            'Publication is in progress; revert is blocked.'
        );
    }
}

async function revertLwcMergePublication(session, body = {}, repoContext) {
    assertLwcRepositoryWriteAuthorized({
        repoPath: repoContext?.repoPath,
        session
    });
    assertRevertEligible(session);
    buildRevertPathInventory(session);

    if (!repoContext?.repoPath) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Repository workspace is required for revert.'
        );
    }

    return revertLwcMergeInRepo(session, {
        repoPath: repoContext.repoPath,
        deps: repoContext.deps,
        admittedOperationId: repoContext.admittedOperationId || null
    });
}

module.exports = {
    revertLwcMergeInRepo,
    revertLwcMergePublication,
    buildRevertPathInventory,
    assertPublishedPathsUnchanged,
    assertRevertEligible
};