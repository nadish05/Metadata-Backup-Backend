'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { execFileSync, execFile } = require('child_process');
const util = require('util');

const { shellQuote } = require('../apexMerge/apexMergeGitShell.util');
const {
    GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
    runGitArgv
} = require('./lwcMergeGitSubprocess.util');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

const execFileAsync = util.promisify(execFile);

let disposableAuthorization = null;

const PRODUCTION_GITHUB_HOST = 'github.com';

/** Server-owned fixed metadata repository for LWC merge Git publication. */
const APPROVED_LWC_MERGE_REPOSITORY_URL =
    'https://github.com/nadish05/New-salesforce-Backup.git';

function isPathInsideRoot(rootDir, targetPath) {
    const root = path.resolve(rootDir);
    const target = path.resolve(targetPath);
    const relative = path.relative(root, target);

    return (
        relative === '' ||
        (!relative.startsWith('..') && !path.isAbsolute(relative))
    );
}

function realpathSafe(targetPath) {
    try {
        return fs.realpathSync.native(targetPath);
    } catch {
        return path.resolve(targetPath);
    }
}

function isDisposableGitAuthorizationActive() {
    return Boolean(disposableAuthorization);
}

function stripProcessGitConfigOverrides(env) {
    const cleaned = { ...env };

    delete cleaned.GIT_CONFIG_COUNT;

    for (const key of Object.keys(cleaned)) {
        if (
            key.startsWith('GIT_CONFIG_KEY_') ||
            key.startsWith('GIT_CONFIG_VALUE_')
        ) {
            delete cleaned[key];
        }
    }

    return cleaned;
}

function buildDisposableGitProcessEnv(registration = disposableAuthorization) {
    if (!registration?.isolatedGlobalConfigPath) {
        throw new Error(
            'Disposable Git execution requires an isolated global configuration file.'
        );
    }

    const env = stripProcessGitConfigOverrides(process.env);

    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = registration.isolatedGlobalConfigPath;

    return env;
}

function runGitInDisposableEnv(repoPath, args, registration = disposableAuthorization) {
    const env = buildDisposableGitProcessEnv(registration);

    return execFileSync('git', ['-C', repoPath, ...args], {
        encoding: 'utf8',
        env
    });
}

function isNetworkOrRemoteHelperRemote(url) {
    const normalized = String(url || '').trim();

    if (/^(https?|git|ssh|ftp):\/\//i.test(normalized)) {
        return true;
    }

    if (/^git@[^:]+:/.test(normalized)) {
        return true;
    }

    return false;
}

function canonicalizeLocalRemotePath(repoPath, remoteUrl) {
    const raw = String(remoteUrl || '').trim();

    if (!raw) {
        throw new Error('Remote URL is empty.');
    }

    if (isNetworkOrRemoteHelperRemote(raw)) {
        throw new Error(
            `Network or external remote transport is not authorized (${raw}).`
        );
    }

    if (raw.startsWith('file://')) {
        return path.resolve(fileURLToPath(raw));
    }

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        throw new Error(
            `Unsupported remote transport for disposable authorization (${raw}).`
        );
    }

    return path.resolve(repoPath, raw);
}

function assertBareGitRepository(repoPath) {
    const isBare = String(
        execFileSync('git', ['-C', repoPath, 'rev-parse', '--is-bare-repository'], {
            encoding: 'utf8'
        })
    ).trim();

    if (isBare !== 'true') {
        throw new Error('Authorized remote target is not a bare Git repository.');
    }
}

function readDisposableGitConfig(repoPath, args, registration = disposableAuthorization) {
    const env = buildDisposableGitProcessEnv(registration);
    const output = execFileSync('git', ['-C', repoPath, 'config', ...args], {
        encoding: 'utf8',
        env
    });

    return String(output || '').trim();
}

function readLocalGitConfigAll(repoPath, key) {
    try {
        return readDisposableGitConfig(repoPath, [
            '--local',
            '--get-all',
            key
        ])
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter(Boolean);
    } catch {
        return [];
    }
}

function readLocalGitConfigValue(repoPath, key) {
    try {
        return readDisposableGitConfig(repoPath, ['--local', '--get', key]);
    } catch {
        return null;
    }
}

function assertNoUnsafeGitConfiguration(repoPath) {
    let rewriteKeys = [];

    try {
        rewriteKeys = readDisposableGitConfig(repoPath, [
            '--get-regexp',
            '^url\\.'
        ])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
    } catch (error) {
        if (error.status !== 1 && error.code !== 1) {
            throw error;
        }
    }

    if (rewriteKeys.length) {
        throw new Error(
            'Git URL rewrite rules are not permitted for disposable publish authorization.'
        );
    }

    let includeConfigLines = [];

    try {
        includeConfigLines = readDisposableGitConfig(repoPath, [
            '--get-regexp',
            '^include'
        ])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
    } catch (error) {
        if (error.status !== 1 && error.code !== 1) {
            throw error;
        }
    }

    if (includeConfigLines.length) {
        throw new Error(
            'Included Git configuration is not permitted for disposable publish authorization.'
        );
    }
}

function resolveLocalOriginFetchUrl(repoPath) {
    const fetchUrl = readLocalGitConfigValue(repoPath, 'remote.origin.url');

    if (!fetchUrl) {
        throw new Error(
            'Repository has no local remote.origin.url for disposable authorization.'
        );
    }

    return fetchUrl;
}

function resolveLocalOriginPushUrl(repoPath) {
    const configuredPushUrls = readLocalGitConfigAll(
        repoPath,
        'remote.origin.pushurl'
    );

    if (configuredPushUrls.length > 1) {
        throw new Error('Multiple remote.origin.pushurl values are not permitted.');
    }

    if (configuredPushUrls.length === 1) {
        return configuredPushUrls[0];
    }

    return resolveLocalOriginFetchUrl(repoPath);
}

function resolveAuthorizedBareRemotePathFromLocalConfig(repoPath) {
    assertNoUnsafeGitConfiguration(repoPath);

    const fetchUrl = resolveLocalOriginFetchUrl(repoPath);
    const pushUrl = resolveLocalOriginPushUrl(repoPath);

    const fetchPath = canonicalizeLocalRemotePath(repoPath, fetchUrl);
    const pushPath = canonicalizeLocalRemotePath(repoPath, pushUrl);

    if (realpathSafe(fetchPath) !== realpathSafe(pushPath)) {
        throw new Error(
            'Effective fetch and push destinations must match the registered local bare remote.'
        );
    }

    return pushPath;
}

function resolveEffectivePushDestinationPath(repoPath) {
    return resolveAuthorizedBareRemotePathFromLocalConfig(repoPath);
}

function assertDisposableRepositoryAuthorization(repoPath, registration) {
    if (!repoPath) {
        throw new Error('Repository path is required for disposable authorization.');
    }

    const fixtureRoot = realpathSafe(registration.fixtureRoot);
    const tmpRoot = realpathSafe(os.tmpdir());

    if (!isPathInsideRoot(tmpRoot, fixtureRoot)) {
        throw new Error(
            'Disposable publish authorization requires a fixture root under the OS temp directory.'
        );
    }

    const resolvedRepoPath = realpathSafe(repoPath);

    if (!isPathInsideRoot(fixtureRoot, resolvedRepoPath)) {
        throw new Error(
            'Repository path is outside the registered disposable publish fixture.'
        );
    }

  const pushDestinationPath = realpathSafe(
        resolveAuthorizedBareRemotePathFromLocalConfig(resolvedRepoPath)
    );

    if (!isPathInsideRoot(fixtureRoot, pushDestinationPath)) {
        throw new Error(
            'Effective push destination is outside the registered disposable publish fixture.'
        );
    }

    assertBareGitRepository(pushDestinationPath);

    const boundRepositoryPath = registration.verifiedRepositoryPath
        ? realpathSafe(registration.verifiedRepositoryPath)
        : null;
    const boundBareRemotePath = registration.verifiedBareRemotePath
        ? realpathSafe(registration.verifiedBareRemotePath)
        : null;

    if (
        boundRepositoryPath &&
        boundRepositoryPath !== resolvedRepoPath
    ) {
        throw new Error(
            'Repository path does not match registered disposable authorization identity.'
        );
    }

    if (boundBareRemotePath && boundBareRemotePath !== pushDestinationPath) {
        throw new Error(
            'Effective push destination changed after disposable authorization registration.'
        );
    }

    if (!boundRepositoryPath || !boundBareRemotePath) {
        registration.verifiedRepositoryPath = resolvedRepoPath;
        registration.verifiedBareRemotePath = pushDestinationPath;
    }

    return {
        repositoryPath: resolvedRepoPath,
        bareRemotePath: pushDestinationPath
    };
}

function registerDisposableRepositoryWriteAuthorization(registration) {
    if (!registration?.fixtureRoot) {
        throw new Error('Invalid disposable publish authorization registration.');
    }

    const resolvedRoot = path.resolve(registration.fixtureRoot);
    const isolatedGlobalConfigPath = path.join(
        resolvedRoot,
        '.disposable-git-global.config'
    );

    fs.mkdirSync(resolvedRoot, { recursive: true });
    fs.writeFileSync(isolatedGlobalConfigPath, '\n', 'utf8');

    disposableAuthorization = {
        registrationId:
            registration.registrationId ||
            crypto.randomBytes(8).toString('hex'),
        fixtureRoot: resolvedRoot,
        isolatedGlobalConfigPath,
        verifiedBareRemotePath: null,
        verifiedRepositoryPath: null,
        assertRepoPath(repoPath) {
            assertDisposableRepositoryAuthorization(repoPath, disposableAuthorization);
        }
    };
}

function resetDisposableRepositoryWriteAuthorization() {
    disposableAuthorization = null;
}

function getDisposableAuthorizationSnapshot() {
    if (!disposableAuthorization) {
        return null;
    }

    return {
        registrationId: disposableAuthorization.registrationId,
        fixtureRoot: disposableAuthorization.fixtureRoot,
        verifiedRepositoryPath: disposableAuthorization.verifiedRepositoryPath,
        verifiedBareRemotePath: disposableAuthorization.verifiedBareRemotePath
    };
}

function throwAuthorizationError(error) {
    throw new LwcMergeSessionError(
        LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED,
        error.message ||
            'Repository is not authorized for disposable publish.',
        { phase: 'PUBLISH_BLOCKED_PENDING_PHASE_6' }
    );
}

function throwProductionAuthorizationError(message, details = {}) {
    throw new LwcMergeSessionError(
        LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED,
        message ||
            'Repository write authorization is not established for production Git operations.',
        { phase: 'PRODUCTION_REPOSITORY_WRITE_BLOCKED', ...details }
    );
}

function stripEmbeddedCredentialsFromRemoteUrl(url) {
    return String(url || '')
        .trim()
        .replace(/^https:\/\/[^@\s/]+@/i, 'https://')
        .replace(/^http:\/\/[^@\s/]+@/i, 'http://');
}

function normalizeGitHubRepoUrlForComparison(repoUrl) {
    let normalized = stripEmbeddedCredentialsFromRemoteUrl(repoUrl);

    if (/^git@[^:]+:/i.test(normalized)) {
        normalized = normalized.replace(
            /^git@[^:]+:/i,
            `https://${PRODUCTION_GITHUB_HOST}/`
        );
    }

    if (normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }

    if (normalized.toLowerCase().endsWith('.git')) {
        normalized = normalized.slice(0, -4);
    }

    return normalized.toLowerCase();
}

const APPROVED_LWC_MERGE_REPOSITORY_CANONICAL = normalizeGitHubRepoUrlForComparison(
    APPROVED_LWC_MERGE_REPOSITORY_URL
);

function getApprovedLwcMergeRepositoryCanonical() {
    return APPROVED_LWC_MERGE_REPOSITORY_CANONICAL;
}

/**
 * Canonical HTTPS GitHub repository identity (host + owner + name).
 * Rejects unsupported hosts and non-GitHub transports for production mutation.
 */
function canonicalizeGitHubRepositoryUrl(repoUrl) {
    const normalized = normalizeGitHubRepoUrlForComparison(repoUrl);
    const pattern = new RegExp(
        `^https://${PRODUCTION_GITHUB_HOST}/[a-z0-9_.-]+/[a-z0-9_.-]+$`,
        'i'
    );

    if (!pattern.test(normalized)) {
        throwProductionAuthorizationError(
            'Unsupported or unsafe repository URL for production Git operations.',
            { reason: 'UNSUPPORTED_REPOSITORY_HOST_OR_SHAPE' }
        );
    }

    return normalized;
}

/**
 * Shared branch-access policy: authenticated session owners may write the session
 * source branch on the approved fixed repository (same model as Apex Merge).
 */
function assertApprovedRepositoryUrlForProductionAccess(repoUrl) {
    const canonical = canonicalizeGitHubRepositoryUrl(repoUrl);

    if (canonical !== APPROVED_LWC_MERGE_REPOSITORY_CANONICAL) {
        throwProductionAuthorizationError(
            'Repository URL is not the approved fixed metadata repository for LWC merge publication.',
            { reason: 'UNAPPROVED_REPOSITORY' }
        );
    }
}

function assertApprovedFixedRepositoryForSession(session) {
    if (!session?.repoUrl) {
        throwProductionAuthorizationError(
            'Session repository identity is required for production Git authorization.',
            { reason: 'MISSING_SESSION_REPO' }
        );
    }

    assertApprovedRepositoryUrlForProductionAccess(session.repoUrl);
}

function assertValidSessionSourceBranch(session) {
    const branch = session?.sourceBranch;

    if (!branch || !String(branch).trim()) {
        throwProductionAuthorizationError(
            'Authorized session source branch is required for production Git write.',
            { reason: 'MISSING_SOURCE_BRANCH' }
        );
    }

    normalizeAuthorizedBranchRef(branch);
}

function readStandardGitConfig(repoPath, args) {
    const output = execFileSync('git', ['-C', repoPath, 'config', ...args], {
        encoding: 'utf8'
    });

    return String(output || '').trim();
}

function readStandardGitConfigAll(repoPath, key) {
    try {
        return readStandardGitConfig(repoPath, ['--local', '--get-all', key])
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .filter(Boolean);
    } catch {
        return [];
    }
}

function assertNoUnsafeProductionGitConfiguration(repoPath) {
    let rewriteKeys = [];

    try {
        rewriteKeys = readStandardGitConfig(repoPath, [
            '--get-regexp',
            '^url\\.'
        ])
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
    } catch (error) {
        if (error.status !== 1 && error.code !== 1) {
            throw error;
        }
    }

    if (rewriteKeys.length) {
        throwProductionAuthorizationError(
            'Git URL rewrite rules are not permitted for production publish authorization.',
            { reason: 'UNSAFE_GIT_URL_REWRITE' }
        );
    }
}

function resolveStandardOriginFetchUrl(repoPath) {
    let fetchUrl = '';

    try {
        fetchUrl = readStandardGitConfig(repoPath, [
            '--local',
            '--get',
            'remote.origin.url'
        ]);
    } catch (error) {
        if (error?.status === 1 || error?.code === 1) {
            throwProductionAuthorizationError(
                'Repository has no remote.origin.url for production authorization.',
                { reason: 'MISSING_ORIGIN_URL' }
            );
        }

        throw error;
    }

    if (!fetchUrl) {
        throwProductionAuthorizationError(
            'Repository has no remote.origin.url for production authorization.',
            { reason: 'MISSING_ORIGIN_URL' }
        );
    }

    return fetchUrl;
}

function resolveStandardOriginPushUrl(repoPath) {
    const configuredPushUrls = readStandardGitConfigAll(
        repoPath,
        'remote.origin.pushurl'
    );

    if (configuredPushUrls.length > 1) {
        throwProductionAuthorizationError(
            'Multiple remote.origin.pushurl values are not permitted.',
            { reason: 'MULTIPLE_PUSH_URLS' }
        );
    }

    if (configuredPushUrls.length === 1) {
        return configuredPushUrls[0];
    }

    return resolveStandardOriginFetchUrl(repoPath);
}

function assertProductionOriginMatchesSession(repoPath, session) {
    if (!session?.repoUrl) {
        throwProductionAuthorizationError(
            'Session repository identity is required for production Git authorization.',
            { reason: 'MISSING_SESSION_REPO' }
        );
    }

    const expected = canonicalizeGitHubRepositoryUrl(session.repoUrl);
    assertNoUnsafeProductionGitConfiguration(repoPath);

    const fetchUrl = resolveStandardOriginFetchUrl(repoPath);
    const pushUrl = resolveStandardOriginPushUrl(repoPath);
    const fetchCanonical = canonicalizeGitHubRepositoryUrl(fetchUrl);
    const pushCanonical = canonicalizeGitHubRepositoryUrl(pushUrl);

    if (fetchCanonical !== pushCanonical) {
        throwProductionAuthorizationError(
            'Effective fetch and push destinations must match for production authorization.',
            { reason: 'FETCH_PUSH_DESTINATION_MISMATCH' }
        );
    }

    if (fetchCanonical !== expected) {
        throwProductionAuthorizationError(
            'Local origin does not match the session repository identity.',
            { reason: 'ORIGIN_SESSION_MISMATCH' }
        );
    }

    return fetchCanonical;
}

function assertProductionRepositoryWritePrerequisites(context = {}) {
    const session = context.session || null;

    if (!session) {
        throwProductionAuthorizationError(
            'Sealed session context is required for production repository write authorization.',
            { reason: 'MISSING_SESSION_CONTEXT' }
        );
    }

    if (!process.env.GITHUB_TOKEN) {
        throwProductionAuthorizationError(
            'GitHub credentials are not configured for production repository write.',
            { reason: 'MISSING_GITHUB_TOKEN' }
        );
    }

    assertApprovedFixedRepositoryForSession(session);
    assertValidSessionSourceBranch(session);

    const repoPath = context.repoPath || context.clonePath || null;

    if (repoPath) {
        assertProductionOriginMatchesSession(repoPath, session);
    }
}

function assertDisposableRepositoryWriteAuthorized(context = {}) {
    const repoPath = context.repoPath || context.clonePath || null;

    if (!repoPath) {
        return;
    }

    try {
        disposableAuthorization.assertRepoPath(repoPath);
    } catch (error) {
        throwAuthorizationError(error);
    }
}

/**
 * Repository write gate: disposable fixtures for integration tests;
 * production path requires GitHub host validation, origin verification, GITHUB_TOKEN,
 * and explicit trusted write permission (fail-closed by default).
 */
function assertLwcRepositoryWriteAuthorized(context = {}) {
    if (disposableAuthorization) {
        assertDisposableRepositoryWriteAuthorized(context);
        return;
    }

    assertProductionRepositoryWritePrerequisites(context);
}

function assertLwcPushDestinationAuthorized(repoPath, session = null) {
    if (disposableAuthorization) {
        try {
            const verified = assertDisposableRepositoryAuthorization(
                repoPath,
                disposableAuthorization
            );

            return verified.bareRemotePath;
        } catch (error) {
            throwAuthorizationError(error);
        }
    }

    if (!session) {
        throwProductionAuthorizationError(
            'Session context is required for production push destination authorization.',
            { reason: 'MISSING_SESSION_CONTEXT' }
        );
    }

    return assertProductionOriginMatchesSession(repoPath, session);
}

function normalizeAuthorizedBranchRef(branch) {
    const value = String(branch || '').replace(/^origin\//, '');

    if (!/^[A-Za-z0-9._/-]+$/.test(value)) {
        throw new Error('Source branch ref is not safe for authorized push binding.');
    }

    return value;
}

function buildAuthorizedSourceBranchPushCommand(repoPath, sourceBranch) {
    const bareRemotePath = assertLwcPushDestinationAuthorized(repoPath);
    const branch = normalizeAuthorizedBranchRef(sourceBranch);

    return `push ${shellQuote(bareRemotePath)} refs/heads/${branch}:refs/heads/${branch}`;
}

async function executeAuthorizedSourceBranchPush(repoPath, sourceBranch) {
    const bareRemotePath = assertLwcPushDestinationAuthorized(repoPath);
    const branch = normalizeAuthorizedBranchRef(sourceBranch);
    const env = buildDisposableGitProcessEnv();
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;

    await runGitArgv(repoPath, ['push', bareRemotePath, refspec], {
        env,
        timeoutMs: GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
        operation: 'authorizedSourcePush'
    });
}

async function executeProductionSourceBranchPush(
    repoPath,
    sourceBranch,
    session = null
) {
    assertLwcPushDestinationAuthorized(repoPath, session);
    const branch = normalizeAuthorizedBranchRef(sourceBranch);
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;

    assertCommandDoesNotForcePush(`push origin ${refspec}`);

    await runGitArgv(repoPath, ['push', 'origin', refspec], {
        timeoutMs: GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
        operation: 'productionSourcePush'
    });
}

function assertCommandDoesNotForcePush(command) {
    if (/--force\b|--force-with-lease\b|\s-f\b/.test(String(command))) {
        throw new LwcMergeSessionError(
            LWC_MERGE_ERROR.INVALID_REQUEST,
            'Force push is not permitted for LWC publish.'
        );
    }
}

function resolveExecuteSourceBranchPush(session) {
    if (isDisposableGitAuthorizationActive()) {
        return (repoPath, branch) =>
            executeAuthorizedSourceBranchPush(repoPath, branch);
    }

    return (repoPath, branch) =>
        executeProductionSourceBranchPush(repoPath, branch, session);
}

function buildCanonicalRepositoryCoordinationKey(session, sourceBranch) {
    const canonicalRepo = canonicalizeGitHubRepositoryUrl(session.repoUrl);
    const branch = normalizeAuthorizedBranchRef(sourceBranch);

    return `${canonicalRepo}::${branch}`;
}

async function fetchAuthorizedDisposableRemote(repoPath) {
    const bareRemotePath = assertLwcPushDestinationAuthorized(repoPath);
    const env = buildDisposableGitProcessEnv();

    await runGitArgv(
        repoPath,
        ['fetch', bareRemotePath, '+refs/heads/*:refs/remotes/origin/*'],
        {
            env,
            timeoutMs: GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
            operation: 'authorizedDisposableFetch'
        }
    );
}

/** @deprecated Use bindDisposablePublishFixture from lwcMergePublishTestHarness.js */
function setLwcRepositoryWriteAuthorizedForTests() {
    throw new Error(
        'setLwcRepositoryWriteAuthorizedForTests is removed. Use bindDisposablePublishFixture(fixtureRoot).'
    );
}

/** @deprecated */
function resetLwcRepositoryWriteAuthorizedForTests() {
    resetDisposableRepositoryWriteAuthorization();
}

module.exports = {
    assertLwcRepositoryWriteAuthorized,
    assertLwcPushDestinationAuthorized,
    buildAuthorizedSourceBranchPushCommand,
    executeAuthorizedSourceBranchPush,
    executeProductionSourceBranchPush,
    resolveExecuteSourceBranchPush,
    fetchAuthorizedDisposableRemote,
    isDisposableGitAuthorizationActive,
    buildDisposableGitProcessEnv,
    getDisposableAuthorizationSnapshot,
    registerDisposableRepositoryWriteAuthorization,
    resetDisposableRepositoryWriteAuthorization,
    setLwcRepositoryWriteAuthorizedForTests,
    resetLwcRepositoryWriteAuthorizedForTests,
    APPROVED_LWC_MERGE_REPOSITORY_URL,
    getApprovedLwcMergeRepositoryCanonical,
    assertApprovedRepositoryUrlForProductionAccess,
    assertApprovedFixedRepositoryForSession,
    canonicalizeGitHubRepositoryUrl,
    normalizeGitHubRepoUrlForComparison,
    assertProductionOriginMatchesSession,
    buildCanonicalRepositoryCoordinationKey,
    isPathInsideRoot,
    resolveEffectivePushDestinationPath,
    canonicalizeLocalRemotePath,
    assertDisposableRepositoryAuthorization
};