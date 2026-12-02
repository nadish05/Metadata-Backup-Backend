'use strict';

const util = require('util');
const { exec } = require('child_process');
const { shellQuote } = require('../apexMerge/apexMergeGit.service');
const {
    withFetchedRepository,
    collectBranchHeads
} = require('../apexMerge/apexMergeGit.service');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const {
    isDisposableGitAuthorizationActive,
    assertApprovedRepositoryUrlForProductionAccess
} = require('./lwcMergePublishAuth.util');

const execAsync = util.promisify(exec);

let repositoryAccessMode = 'clone';
let directRepositoryPath = null;

function setLwcMergeRepositoryAccessForTests(options = {}) {
    repositoryAccessMode = options.mode === 'direct' ? 'direct' : 'clone';
    directRepositoryPath = options.repoPath || null;
}

function resetLwcMergeRepositoryAccessForTests() {
    repositoryAccessMode = 'clone';
    directRepositoryPath = null;
}

function isLwcMergeDirectRepositoryAccessForTests() {
    return repositoryAccessMode === 'direct' && Boolean(directRepositoryPath);
}

async function withLwcMergeRepository(repoUrl, callback) {
    if (isLwcMergeDirectRepositoryAccessForTests()) {
        return callback({ repoPath: directRepositoryPath });
    }

    if (!isDisposableGitAuthorizationActive()) {
        assertApprovedRepositoryUrlForProductionAccess(repoUrl);
    }

    return withFetchedRepository(repoUrl, callback);
}

async function revParseRef(repoPath, branch) {
    const ref = String(branch || '').replace(/^origin\//, '');

    const candidates = [
        `origin/${ref}`,
        ref
    ];

    let lastError = null;

    for (const candidate of candidates) {
        try {
            const result = await execAsync(
                `cd ${shellQuote(repoPath)} && git rev-parse ${shellQuote(candidate)}`
            );
            const sha = String(result.stdout || '').trim();

            if (sha) {
                return sha;
            }
        } catch (error) {
            lastError = error;
        }
    }

    throw new LwcMergeSessionError(
        LWC_MERGE_ERROR.INVALID_REQUEST,
        `Unable to resolve branch ref: ${ref}.`,
        { branch: ref, cause: lastError?.message }
    );
}

async function mergeBaseBetween(repoPath, sourceBranch, destinationBranch) {
    const sourceRef = String(sourceBranch || '').replace(/^origin\//, '');
    const destRef = String(destinationBranch || '').replace(/^origin\//, '');

    const attempts = [
        [`origin/${destRef}`, `origin/${sourceRef}`],
        [destRef, sourceRef]
    ];

    let lastError = null;

    for (const [left, right] of attempts) {
        try {
            const result = await execAsync(
                `cd ${shellQuote(repoPath)} && git merge-base ${shellQuote(left)} ${shellQuote(right)}`
            );
            const sha = String(result.stdout || '').trim();

            if (sha) {
                return sha;
            }
        } catch (error) {
            lastError = error;
        }
    }

    throw new LwcMergeSessionError(
        LWC_MERGE_ERROR.NO_COMMON_ANCESTOR,
        'No common ancestor between source and destination branches.',
        { sourceBranch, destinationBranch, cause: lastError?.message }
    );
}

async function collectLwcSessionGitPins(repoPath, sourceBranch, destinationBranch) {
    let sourceHeadSha;
    let destinationHeadSha;

    if (repositoryAccessMode === 'direct') {
        sourceHeadSha = await revParseRef(repoPath, sourceBranch);
        destinationHeadSha = await revParseRef(repoPath, destinationBranch);
    } else {
        const heads = await collectBranchHeads(
            repoPath,
            sourceBranch,
            destinationBranch
        );
        sourceHeadSha = heads.sourceHeadSha;
        destinationHeadSha = heads.destinationHeadSha;
    }

    const mergeBaseSha = await mergeBaseBetween(
        repoPath,
        sourceBranch,
        destinationBranch
    );

    return {
        sourceHeadSha,
        destinationHeadSha,
        baseSha: mergeBaseSha,
        mergeBaseSha,
        recordedAt: new Date().toISOString()
    };
}

async function assertBranchPinsMatchSession(repoPath, session) {
    const currentPins = await collectLwcSessionGitPins(
        repoPath,
        session.sourceBranch,
        session.destinationBranch
    );

    if (
        currentPins.sourceHeadSha !== session.gitPins.sourceHeadSha ||
        currentPins.destinationHeadSha !== session.gitPins.destinationHeadSha
    ) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.STALE_GIT_PINS,
            'Git branch HEAD SHAs changed since session creation.',
            { sessionPins: session.gitPins, currentPins }
        );
    }

    return currentPins;
}

module.exports = {
    withLwcMergeRepository,
    collectLwcSessionGitPins,
    assertBranchPinsMatchSession,
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests,
    isLwcMergeDirectRepositoryAccessForTests,
    revParseRef,
    mergeBaseBetween
};