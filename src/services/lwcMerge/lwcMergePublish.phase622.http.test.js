'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const rm = util.promisify(fs.rm);

const mergeRoutes = require('../../routes/merge.routes');
const {
    createLwcMergeSession,
    previewLwcMergeSession,
    resolveLwcMergeSession,
    approveLwcMergeSession,
    sealLwcMergeSession
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    getSession,
    resetLimitsForTests,
    SESSION_STATUS
} = require('./lwcMergeSession.store');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');
const {
    APPROVED_LWC_MERGE_REPOSITORY_URL,
    getApprovedLwcMergeRepositoryCanonical,
    canonicalizeGitHubRepositoryUrl,
    assertProductionOriginMatchesSession,
    assertLwcRepositoryWriteAuthorized,
    buildCanonicalRepositoryCoordinationKey,
    resetDisposableRepositoryWriteAuthorization
} = require('./lwcMergePublishAuth.util');
const {
    bindDisposablePublishFixture: bindFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const {
    buildGitMutationCoordinationKey,
    resetGitMutationCoordinationForTests
} = require('./lwcMergeGitMutationCoordination.util');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
const { LWC_PUBLISH_STATE } = require('./lwcMergePublish.state');
const { publicationBlocksBlindRetry } = require('./lwcMergePublishEvidence.util');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 22;

const DUMMY_GITHUB_TOKEN_FOR_TESTS = 'phase622_dummy_not_a_real_token';

function extractGitStdout(execResult) {
    if (execResult == null) {
        return '';
    }

    if (typeof execResult === 'string') {
        return execResult.trim();
    }

    if (Buffer.isBuffer(execResult)) {
        return execResult.toString('utf8').trim();
    }

    if (typeof execResult === 'object' && execResult.stdout != null) {
        const { stdout } = execResult;

        if (Buffer.isBuffer(stdout)) {
            return stdout.toString('utf8').trim();
        }

        return String(stdout).trim();
    }

    throw new TypeError(
        'Unexpected git execFile result; expected string, Buffer, or { stdout }.'
    );
}

function isValidGitObjectId(value) {
    const normalized = String(value || '').trim().toLowerCase();

    return /^[0-9a-f]{40}$/.test(normalized);
}

function withTemporaryGithubTokenForTests(fn) {
    const previous = process.env.GITHUB_TOKEN;
    const hadToken = Object.prototype.hasOwnProperty.call(
        process.env,
        'GITHUB_TOKEN'
    );

    process.env.GITHUB_TOKEN = DUMMY_GITHUB_TOKEN_FOR_TESTS;

    try {
        return fn();
    } finally {
        if (hadToken) {
            process.env.GITHUB_TOKEN = previous;
        } else {
            delete process.env.GITHUB_TOKEN;
        }
    }
}

async function runWithTemporaryGithubTokenForTests(fn) {
    const previous = process.env.GITHUB_TOKEN;
    const hadToken = Object.prototype.hasOwnProperty.call(
        process.env,
        'GITHUB_TOKEN'
    );

    process.env.GITHUB_TOKEN = DUMMY_GITHUB_TOKEN_FOR_TESTS;

    try {
        return await fn();
    } finally {
        if (hadToken) {
            process.env.GITHUB_TOKEN = previous;
        } else {
            delete process.env.GITHUB_TOKEN;
        }
    }
}

function runTest(name, fn) {
    return Promise.resolve()
        .then(() => fn())
        .then(() => {
            passCount += 1;
            console.log(`PASS: ${name}`);
        })
        .catch((error) => {
            failCount += 1;
            console.error(`FAIL: ${name}`);
            console.error(error);
            process.exitCode = 1;
        });
}

function requestJson(method, routePath, body = {}, baseUrl) {
    const payload = JSON.stringify(body);

    return new Promise((resolve, reject) => {
        const req = http.request(
            `${baseUrl}${routePath}`,
            {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                }
            },
            (res) => {
                let data = '';
                res.on('data', (chunk) => {
                    data += chunk;
                });
                res.on('end', () => {
                    let parsed = {};
                    try {
                        parsed = data ? JSON.parse(data) : {};
                    } catch {
                        parsed = { raw: data };
                    }
                    resolve({ status: res.statusCode, body: parsed, headers: res.headers });
                });
            }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

function authBody(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00D000000000MOCK',
        comparisonId: 'cmp-http622',
        deploymentPlanId: 'plan-http622',
        ...overrides
    };
}

function formatHttpResponseForAssertion(response) {
    return `status=${response.status} code=${response.body?.code || 'n/a'} reason=${response.body?.details?.reason || 'n/a'} error=${response.body?.error || 'n/a'}`;
}

async function createHttpMergeSession() {
    return createLwcMergeSession({
        ...authBody(),
        repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        bundles: [
            {
                metadataName: COMPONENT,
                bundleDirectory: BUNDLE_ROOT,
                selectedFilePaths: []
            }
        ]
    });
}

function formatReadinessBlockers(readiness) {
    const requirements = readiness?.requirements || {};
    return [
        `readyToSeal=${readiness?.readyToSeal === true}`,
        `unresolvedFiles=${requirements.unresolvedFiles ?? 'n/a'}`,
        `missingScopeApprovals=${requirements.missingScopeApprovals ?? 'n/a'}`,
        `missingDeletionApprovals=${requirements.missingDeletionApprovals ?? 'n/a'}`,
        `structuralBlockers=${requirements.structuralBlockers ?? 'n/a'}`
    ].join('; ');
}

function collectPendingApprovalsFromBundles(bundles = []) {
    const scopeApprovals = [];
    const deletionApprovals = [];

    for (const bundle of bundles) {
        for (const file of bundle.preview?.files || []) {
            if (file.requiresScopeApproval) {
                scopeApprovals.push({
                    bundleIdentity: bundle.bundleIdentity,
                    relativePath: file.relativePath
                });
            }

            if (file.requiresDeletionConfirmation) {
                deletionApprovals.push({
                    bundleIdentity: bundle.bundleIdentity,
                    relativePath: file.relativePath,
                    kind: 'FILE_DELETION'
                });
            }

            for (const entry of file.methodMergePreview?.declarations || []) {
                if (entry.status === 'DELETION_PENDING') {
                    deletionApprovals.push({
                        bundleIdentity: bundle.bundleIdentity,
                        relativePath: file.relativePath,
                        declarationId: entry.declarationId,
                        kind: 'DECLARATION_DELETION'
                    });
                }
            }
        }
    }

    return { scopeApprovals, deletionApprovals };
}

async function sealSessionThroughService(lwcMergeSessionId) {
    const auth = authBody();
    const previewed = await previewLwcMergeSession(lwcMergeSessionId, auth);

    const fileChoices = [];

    for (const bundle of previewed.bundles || []) {
        for (const file of bundle.preview?.files || []) {
            if (file.resolutionStatus === 'UNRESOLVED_CONFLICT') {
                fileChoices.push({
                    bundleIdentity: bundle.bundleIdentity,
                    relativePath: file.relativePath,
                    strategy: 'ACCEPT_SOURCE'
                });
            }
        }
    }

    let latest = previewed;

    if (fileChoices.length) {
        latest = await resolveLwcMergeSession(lwcMergeSessionId, {
            ...auth,
            expectedRevision: previewed.revision,
            fileChoices,
            declarationChoices: []
        });
    }

    const { scopeApprovals, deletionApprovals } =
        collectPendingApprovalsFromBundles(latest.bundles);

    let sealRevision = latest.revision;

    if (scopeApprovals.length || deletionApprovals.length) {
        latest = await approveLwcMergeSession(lwcMergeSessionId, {
            ...auth,
            expectedRevision: latest.revision,
            scopeApprovals,
            deletionApprovals
        });
        sealRevision = latest.revision;
    }

    assert.strictEqual(
        latest.readiness?.readyToSeal,
        true,
        `Session must be ready to seal for HTTP fixture (${formatReadinessBlockers(latest.readiness)}).`
    );

    const sealed = await sealLwcMergeSession(lwcMergeSessionId, {
        ...auth,
        expectedRevision: sealRevision
    });

    const stored = getSession(lwcMergeSessionId);

    assert.strictEqual(stored.status, SESSION_STATUS.SEALED);
    assert.ok(stored.manifest?.integrityDigest);
    assert.strictEqual(
        stored.manifest.integrityDigest,
        sealed.manifest.integrityDigest
    );

    return sealed;
}

const COMPONENT = 'customerDashboard';
const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';

async function seedMinimalRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-622-http-repo-')
    );

    async function git(args) {
        await execFileAsync('git', ['-C', repoPath, ...args], {
            maxBuffer: 10 * 1024 * 1024
        });
    }

    try {
        await git(['init']);
        await git(['config', 'user.email', 'http622@test.local']);
        await git(['config', 'user.name', 'HTTP 622']);
        await git(['config', 'core.autocrlf', 'false']);
        const bundlePath = path.join(repoPath, BUNDLE_ROOT, `${COMPONENT}.js`);
        await fs.promises.mkdir(path.dirname(bundlePath), { recursive: true });
        await fs.promises.writeFile(
            bundlePath,
            'export default class X {}\n',
            'utf8'
        );
        await git(['add', '.']);
        await git(['commit', '-m', 'init']);
        const revParseResult = await execFileAsync(
            'git',
            ['-C', repoPath, 'rev-parse', 'HEAD'],
            { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
        );
        const sourceSha = extractGitStdout(revParseResult);

        assert.ok(
            isValidGitObjectId(sourceSha),
            `Expected rev-parse HEAD to return a Git object id, got: ${sourceSha}`
        );

        await git(['branch', '-f', 'destination', sourceSha]);
        await git(['branch', '-f', 'source', sourceSha]);

        return {
            repoPath,
            async cleanup() {
                await rm(repoPath, { recursive: true, force: true });
            }
        };
    } catch (error) {
        await rm(repoPath, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

async function main() {
    resetDisposableRepositoryWriteAuthorization();
    resetGitMutationCoordinationForTests();
    clearAllSessions();
    resetLimitsForTests();
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    const app = express();
    app.use(express.json());
    app.use('/api/merge', mergeRoutes);

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        await runTest('production: unsupported repository host is rejected', () => {
            assert.throws(
                () => canonicalizeGitHubRepositoryUrl('https://evil.example.com/o/r.git'),
                (error) => error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
            );
        });

        await runTest('production: canonical GitHub repository identity is normalized', () => {
            const canonical = canonicalizeGitHubRepositoryUrl(
                'https://github.com/Org-Name/repo-name.git'
            );
            assert.strictEqual(
                canonical,
                'https://github.com/org-name/repo-name'
            );
        });

        await runTest('production: coordination key uses canonical repo and branch', () => {
            const session = {
                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                sourceBranch: 'feature/lwc'
            };
            const key = buildCanonicalRepositoryCoordinationKey(
                session,
                'feature/lwc'
            );
            assert.strictEqual(
                key,
                `${getApprovedLwcMergeRepositoryCanonical()}::feature/lwc`
            );
        });

        await runTest('production: equivalent SSH URL form normalizes to approved repo', () => {
            const canonical = canonicalizeGitHubRepositoryUrl(
                'git@github.com:nadish05/New-salesforce-Backup.git'
            );
            assert.strictEqual(canonical, getApprovedLwcMergeRepositoryCanonical());
        });

        await runTest(
            'production: missing GITHUB_TOKEN is rejected after repository policy check',
            () => {
                const hadToken = Object.prototype.hasOwnProperty.call(
                    process.env,
                    'GITHUB_TOKEN'
                );
                const previous = process.env.GITHUB_TOKEN;

                delete process.env.GITHUB_TOKEN;

                try {
                    assert.throws(
                        () =>
                            assertLwcRepositoryWriteAuthorized({
                                session: {
                                    repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                                    sourceBranch: 'source',
                                    destinationBranch: 'destination'
                                }
                            }),
                        (error) =>
                            error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED &&
                            error.details?.reason === 'MISSING_GITHUB_TOKEN'
                    );
                } finally {
                    if (hadToken) {
                        process.env.GITHUB_TOKEN = previous;
                    }
                }
            }
        );

        await runTest(
            'production: unapproved repository is rejected with token configured',
            () => {
                withTemporaryGithubTokenForTests(() => {
                    assert.throws(
                        () =>
                            assertLwcRepositoryWriteAuthorized({
                                session: {
                                    repoUrl:
                                        'https://github.com/acme/metadata.git',
                                    sourceBranch: 'source',
                                    destinationBranch: 'destination'
                                }
                            }),
                        (error) =>
                            error.code ===
                                LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED &&
                            error.details?.reason === 'UNAPPROVED_REPOSITORY'
                    );
                });
            }
        );

        await runTest(
            'production: approved fixed repository admitted with token configured',
            () => {
                withTemporaryGithubTokenForTests(() => {
                    assert.doesNotThrow(() =>
                        assertLwcRepositoryWriteAuthorized({
                            session: {
                                repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
                                sourceBranch: 'dynamic/user-branch',
                                destinationBranch: 'destination'
                            }
                        })
                    );
                });
            }
        );

        await runTest('production: origin/session mismatch is rejected (mocked adapter)', async () => {
            const fixtureRoot = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-622-origin-')
            );
            const bareA = path.join(fixtureRoot, 'a.git');
            const bareB = path.join(fixtureRoot, 'b.git');
            const clone = path.join(fixtureRoot, 'clone');

            await execFileAsync('git', ['init', '--bare', bareA]);
            await execFileAsync('git', ['init', '--bare', bareB]);
            await execFileAsync('git', ['clone', bareA, clone]);
            await execFileAsync('git', [
                '-C',
                clone,
                'remote',
                'set-url',
                'origin',
                bareB
            ]);

            const session = {
                repoUrl: 'https://github.com/acme/from-session.git'
            };

            try {
                assert.throws(
                    () => assertProductionOriginMatchesSession(clone, session),
                    (error) =>
                        error.code === LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED
                );
            } finally {
                await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
            }
        });

        await runTest('disposable authorization path remains unchanged', async () => {
            const fixtureRoot = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-622-disp-')
            );
            const bare = path.join(fixtureRoot, 'remote.git');
            const clone = path.join(fixtureRoot, 'clone');
            await execFileAsync('git', ['init', '--bare', bare]);
            await execFileAsync('git', ['clone', bare, clone]);
            bindFixture(fixtureRoot);

            try {
                const key = buildGitMutationCoordinationKey(clone, 'source');
                assert.ok(key.includes('::source'));
            } finally {
                clearDisposablePublishFixture();
                await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
            }
        });

        const repo = await seedMinimalRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createHttpMergeSession();
            const unsealedOnly = await createHttpMergeSession();
            const sealedCreated = await createHttpMergeSession();
            await sealSessionThroughService(sealedCreated.lwcMergeSessionId);
            const sealedSession = getSession(sealedCreated.lwcMergeSessionId);

            await runTest('HTTP: publish without OAuth returns 401', async () => {
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/publish`,
                {
                    comparisonId: 'cmp-http622',
                    deploymentPlanId: 'plan-http622',
                    expectedRevision: 1
                },
                baseUrl
            );
            assert.strictEqual(response.status, 401);
            assert.strictEqual(response.body.code, 'LWC_DESTINATION_AUTH_FAILED');
        });

        await runTest('HTTP: unsealed publish returns publish not eligible', async () => {
            await previewLwcMergeSession(
                created.lwcMergeSessionId,
                authBody()
            );
            const session = getSession(created.lwcMergeSessionId);
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/publish`,
                {
                    ...authBody(),
                    expectedRevision: session.revision
                },
                baseUrl
            );
            assert.ok(response.status === 409 || response.status === 422);
            assert.notStrictEqual(response.body.success, true);
        });

        await runTest(
            'HTTP: sealed publish blocks before GitHub push when origin is not verified',
            async () => {
                await runWithTemporaryGithubTokenForTests(async () => {
                    const response = await requestJson(
                        'POST',
                        `/api/merge/lwc/sessions/${sealedCreated.lwcMergeSessionId}/publish`,
                        {
                            ...authBody(),
                            expectedRevision: sealedSession.revision
                        },
                        baseUrl
                    );

                    assert.strictEqual(
                        response.status,
                        403,
                        formatHttpResponseForAssertion(response)
                    );
                    assert.strictEqual(
                        response.body.code,
                        'LWC_PUBLISH_NOT_AUTHORIZED',
                        formatHttpResponseForAssertion(response)
                    );
                    assert.ok(
                        ['ORIGIN_SESSION_MISMATCH', 'MISSING_ORIGIN_URL'].includes(
                            response.body.details?.reason
                        ),
                        formatHttpResponseForAssertion(response)
                    );
                });
            }
        );

        await runTest('HTTP: stale expected revision returns 409', async () => {
            const session = getSession(sealedCreated.lwcMergeSessionId);
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${sealedCreated.lwcMergeSessionId}/publish`,
                {
                    ...authBody(),
                    expectedRevision: session.revision - 1
                },
                baseUrl
            );
            assert.strictEqual(
                response.status,
                409,
                formatHttpResponseForAssertion(response)
            );
            assert.strictEqual(response.body.code, 'LWC_STALE_REVISION');
        });

        await runTest('HTTP: revert-publish rejected before Git write (not eligible)', async () => {
            const session = getSession(sealedCreated.lwcMergeSessionId);
            const revisionBefore = session.revision;
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${sealedCreated.lwcMergeSessionId}/revert-publish`,
                {
                    ...authBody(),
                    expectedRevision: session.revision
                },
                baseUrl
            );
            assert.strictEqual(
                response.status,
                409,
                formatHttpResponseForAssertion(response)
            );
            assert.strictEqual(
                response.body.code,
                'LWC_REVERT_NOT_ELIGIBLE',
                formatHttpResponseForAssertion(response)
            );
            const after = getSession(sealedCreated.lwcMergeSessionId);
            assert.strictEqual(after.revision, revisionBefore);
            assert.notStrictEqual(after.publication?.publishState, 'PUBLISHING');
        });

        await runTest('HTTP: POST manifest/read on sealed session returns manifest', async () => {
            const beforeRevision = getSession(sealedCreated.lwcMergeSessionId).revision;
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${sealedCreated.lwcMergeSessionId}/manifest/read`,
                authBody(),
                baseUrl
            );
            assert.strictEqual(response.status, 200, formatHttpResponseForAssertion(response));
            assert.strictEqual(
                response.body.manifest?.integrityDigest,
                sealedSession.manifest.integrityDigest
            );
            assert.strictEqual(
                getSession(sealedCreated.lwcMergeSessionId).revision,
                beforeRevision
            );
        });

        await runTest('HTTP: POST /read returns session and preserves revision', async () => {
            const before = getSession(created.lwcMergeSessionId).revision;
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                authBody(),
                baseUrl
            );
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.body.lwcMergeSessionId, created.lwcMergeSessionId);
            assert.strictEqual(getSession(created.lwcMergeSessionId).revision, before);
        });

        await runTest('HTTP: GET session remains compatible', async () => {
            const response = await requestJson(
                'GET',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}`,
                authBody(),
                baseUrl
            );
            assert.strictEqual(response.status, 200);
        });

        await runTest('HTTP: POST manifest/read before valid seal returns 400', async () => {
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${unsealedOnly.lwcMergeSessionId}/manifest/read`,
                authBody(),
                baseUrl
            );
            assert.strictEqual(
                response.status,
                400,
                formatHttpResponseForAssertion(response)
            );
            assert.strictEqual(response.body.code, 'LWC_INVALID_REQUEST');
        });

        await runTest('HTTP: POST artifact/read returns exact sealed bytes', async () => {
            const manifestFile =
                sealedSession.manifest?.bundles?.[0]?.files?.[0] || null;
            assert.ok(manifestFile?.artifactId, 'Sealed manifest must list an artifact.');

            const store = getSession(sealedCreated.lwcMergeSessionId).sealedArtifacts;
            const expectedBytes = Buffer.from(
                store.get(manifestFile.artifactId)
            );
            const beforeRevision = getSession(sealedCreated.lwcMergeSessionId).revision;

            const artifactPath = `/api/merge/lwc/sessions/${sealedCreated.lwcMergeSessionId}/artifacts/${manifestFile.artifactId}`;
            const oauth = authBody();

            const getResponse = await requestJson(
                'GET',
                artifactPath,
                oauth,
                baseUrl
            );
            assert.strictEqual(
                getResponse.status,
                200,
                formatHttpResponseForAssertion(getResponse)
            );

            const response = await requestJson(
                'POST',
                `${artifactPath}/read`,
                oauth,
                baseUrl
            );
            assert.strictEqual(
                response.status,
                200,
                formatHttpResponseForAssertion(response)
            );

            const getContentType = getResponse.headers['content-type'];
            const postContentType = response.headers['content-type'];
            assert.ok(
                getContentType,
                'GET artifact must include Content-Type for JSON artifact contract.'
            );
            assert.strictEqual(
                postContentType,
                getContentType,
                'POST artifact/read must match GET artifact Content-Type.'
            );
            assert.ok(
                String(getContentType).toLowerCase().includes('application/json'),
                'Artifact responses must use JSON (contentBase64), not binary.'
            );

            assert.strictEqual(getResponse.body.artifactId, manifestFile.artifactId);
            assert.strictEqual(response.body.artifactId, manifestFile.artifactId);
            assert.strictEqual(
                response.body.contentBase64,
                getResponse.body.contentBase64
            );
            assert.strictEqual(response.body.sha256, getResponse.body.sha256);
            assert.strictEqual(
                response.body.byteLength,
                getResponse.body.byteLength
            );

            const actual = Buffer.from(response.body.contentBase64 || '', 'base64');
            assert.ok(actual.equals(expectedBytes));
            assert.strictEqual(
                response.body.sha256,
                manifestFile.finalArtifactSha256
            );
            assert.strictEqual(
                response.body.byteLength,
                manifestFile.finalArtifactByteLength
            );
            assert.strictEqual(
                getSession(sealedCreated.lwcMergeSessionId).revision,
                beforeRevision
            );
        });

        await runTest('HTTP: query OAuth on POST read is rejected', async () => {
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read?orgId=x&refreshToken=y&instanceUrl=https://x.salesforce.com`,
                {
                    comparisonId: 'cmp-http622',
                    deploymentPlanId: 'plan-http622'
                },
                baseUrl
            );
            assert.strictEqual(response.status, 400);
            assert.strictEqual(response.body.code, 'LWC_INVALID_REQUEST');
        });

        await runTest('HTTP: missing OAuth on POST read returns 401', async () => {
            const response = await requestJson(
                'POST',
                `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                {
                    comparisonId: 'cmp-http622',
                    deploymentPlanId: 'plan-http622'
                },
                baseUrl
            );
            assert.strictEqual(response.status, 401);
        });

        await runTest('HTTP: uncertain publication blocks blind retry semantics', () => {
            const blocked = publicationBlocksBlindRetry({
                publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            });
            assert.strictEqual(blocked, true);
        });
        } finally {
            resetLwcMergeRepositoryAccessForTests();
            clearAllSessions();
            await repo.cleanup();
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
        resetDisposableRepositoryWriteAuthorization();
    }

    console.log(
        `\nLWC Phase 6.2.2 HTTP tests: ${passCount} passed, ${failCount} failed, ${REGISTERED_TEST_COUNT} registered.`
    );

    if (passCount + failCount !== REGISTERED_TEST_COUNT) {
        throw new Error(
            `Test runner mismatch: expected ${REGISTERED_TEST_COUNT} executions, got ${passCount + failCount}.`
        );
    }
}

main();