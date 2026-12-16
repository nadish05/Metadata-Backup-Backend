'use strict';

const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { withApexMergeRepository } = require('./apexMergeGit.service');
const {
    buildCanonicalRepositoryCoordinationKey,
    isDisposableGitAuthorizationActive,
    assertLwcRepositoryWriteAuthorized
} = require('../lwcMerge/lwcMergePublishAuth.util');
const {
    buildGitMutationCoordinationKey,
    acquireGitMutationCoordination,
    releaseGitMutationCoordination
} = require('../lwcMerge/lwcMergeGitMutationCoordination.util');

async function resolveApexGitMutationCoordinationKey(session) {
    if (isDisposableGitAuthorizationActive()) {
        let coordinationKey = null;

        await withApexMergeRepository(session.repoUrl, async ({ repoPath }) => {
            assertLwcRepositoryWriteAuthorized({ repoPath, session });
            coordinationKey = buildGitMutationCoordinationKey(
                repoPath,
                session.sourceBranch,
                session
            );
        });

        return coordinationKey;
    }

    return buildCanonicalRepositoryCoordinationKey(session, session.sourceBranch);
}

async function withApexGitMutationCoordination(session, callback) {
    const coordinationKey = await resolveApexGitMutationCoordinationKey(session);
    const holderId = String(session.mergeSessionId || '').trim();

    try {
        acquireGitMutationCoordination(coordinationKey, holderId);
        return await callback();
    } catch (error) {
        if (error?.code === 'LWC_ORDERING_CONFLICT' || error?.code === 'APEX_ORDERING_CONFLICT') {
            throw new ApexMergeError(
                MERGE_ERROR.ORDERING_CONFLICT,
                'Another merge operation is mutating this repository source branch.',
                error.details || {}
            );
        }

        throw error;
    } finally {
        releaseGitMutationCoordination(coordinationKey, holderId);
    }
}

module.exports = {
    withApexGitMutationCoordination,
    resolveApexGitMutationCoordinationKey
};