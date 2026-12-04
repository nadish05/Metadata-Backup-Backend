'use strict';

const assert = require('assert');
const http = require('http');
const express = require('express');
const mergeRoutes = require('../../routes/merge.routes');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const rm = util.promisify(fs.rm);

const {
    createLwcMergeSession,
    previewLwcMergeSession
} = require('./lwcMergeSession.service');
const {
    clearAllSessions,
    resetLimitsForTests
} = require('./lwcMergeSession.store');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('./lwcMergeSessionGit.util');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./lwcMergeAuth.util');

let passCount = 0;
let failCount = 0;
let server;
let baseUrl;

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

function requestJson(method, routePath, body = {}) {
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
                    } catch (error) {
                        parsed = { parseError: error.message, raw: data };
                    }

                    resolve({ status: res.statusCode, body: parsed });
                });
            }
        );

        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

const BUNDLE_ROOT = 'force-app/main/default/lwc/customerDashboard';
const COMPONENT = 'customerDashboard';

async function git(repoPath, args) {
    await execFileAsync('git', ['-C', repoPath, ...args], {
        maxBuffer: 50 * 1024 * 1024
    });
}

async function seedMinimalRepo() {
    const repoPath = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-http-')
    );

    await git(repoPath, ['init']);
    await git(repoPath, ['config', 'user.email', 'test@example.com']);
    await git(repoPath, ['config', 'user.name', 'Test User']);
    await git(repoPath, ['config', 'core.autocrlf', 'false']);

    const metaPath = path.join(
        repoPath,
        ...`${BUNDLE_ROOT}/customerDashboard.js-meta.xml`.split('/')
    );
    await fs.promises.mkdir(path.dirname(metaPath), { recursive: true });
    await fs.promises.writeFile(metaPath, '<LightningComponentBundle/>', 'utf8');

    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'base']);
    const baseSha = (
        await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
            maxBuffer: 10 * 1024 * 1024
        })
    ).stdout.trim();

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.writeFile(metaPath, '<LightningComponentBundle Version="2"/>', 'utf8');
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'source']);
    const sourceSha = (
        await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
            maxBuffer: 10 * 1024 * 1024
        })
    ).stdout.trim();

    await git(repoPath, ['reset', '--hard', baseSha]);
    await fs.promises.writeFile(
        metaPath,
        '<LightningComponentBundle DestinationOnly="true"/>',
        'utf8'
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', 'destination']);
    const destinationSha = (
        await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
            maxBuffer: 10 * 1024 * 1024
        })
    ).stdout.trim();

    await git(repoPath, ['branch', '-f', 'source', sourceSha]);
    await git(repoPath, ['branch', '-f', 'destination', destinationSha]);
    await git(repoPath, ['rev-parse', '--verify', 'refs/heads/source']);
    await git(repoPath, ['rev-parse', '--verify', 'refs/heads/destination']);

    return {
        repoPath,
        async cleanup() {
            await rm(repoPath, { recursive: true, force: true });
        }
    };
}

function authBody(overrides = {}) {
    return {
        refreshToken: 'mock-refresh-token',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00D000000000MOCK',
        comparisonId: 'cmp-http',
        deploymentPlanId: 'plan-http',
        ...overrides
    };
}

async function main() {
    clearAllSessions();
    resetLimitsForTests();
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);

    const app = express();
    app.use(express.json());
    app.use('/api/merge', mergeRoutes);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;

  try {
        await runTest('create without auth returns 401', async () => {
            const response = await requestJson('POST', '/api/merge/lwc/sessions', {
                repoUrl: 'https://example.com/repo.git',
                sourceBranch: 'source',
                destinationBranch: 'destination',
                comparisonId: 'cmp-http',
                deploymentPlanId: 'plan-http',
                bundles: [
                    {
                        metadataName: 'demo',
                        bundleDirectory: 'force-app/main/default/lwc/demo',
                        selectedFilePaths: []
                    }
                ]
            });

            assert.strictEqual(response.status, 401);
            assert.strictEqual(response.body.code, 'LWC_DESTINATION_AUTH_FAILED');
        });

        await runTest('unknown session returns 404', async () => {
            const response = await requestJson(
                'GET',
                '/api/merge/lwc/sessions/lwc_merge_missing',
                authBody()
            );

            assert.strictEqual(response.status, 404);
            assert.strictEqual(response.body.code, 'LWC_SESSION_NOT_FOUND');
        });

        await runTest('GET rejects OAuth credentials in query parameters', async () => {
            const payload = JSON.stringify({
                comparisonId: 'cmp-http',
                deploymentPlanId: 'plan-http'
            });

            const response = await new Promise((resolve, reject) => {
                const req = http.request(
                    `${baseUrl}/api/merge/lwc/sessions/lwc_merge_missing?orgId=00D000000000MOCK&refreshToken=x&instanceUrl=https://example.my.salesforce.com`,
                    {
                        method: 'GET',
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
                            resolve({
                                status: res.statusCode,
                                body: JSON.parse(data || '{}')
                            });
                        });
                    }
                );

                req.on('error', reject);
                req.write(payload);
                req.end();
            });

            assert.strictEqual(response.status, 400);
            assert.strictEqual(response.body.code, 'LWC_INVALID_REQUEST');
        });

        const repo = await seedMinimalRepo();

        try {
            setLwcMergeRepositoryAccessForTests({
                mode: 'direct',
                repoPath: repo.repoPath
            });

            const created = await createLwcMergeSession({
                ...authBody(),
                repoUrl: 'direct-local',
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

            await runTest('authenticated GET session with JSON body succeeds', async () => {
                const response = await requestJson(
                    'GET',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}`,
                    authBody()
                );

                assert.strictEqual(response.status, 200);
                assert.strictEqual(
                    response.body.lwcMergeSessionId,
                    created.lwcMergeSessionId
                );
            });

            await runTest('manifest GET before seal is rejected', async () => {
                await previewLwcMergeSession(created.lwcMergeSessionId, authBody());

                const response = await requestJson(
                    'GET',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/manifest`,
                    authBody()
                );

                assert.strictEqual(response.status, 400);
                assert.strictEqual(response.body.code, 'LWC_INVALID_REQUEST');
            });

            await runTest('org identity mismatch on GET returns 403', async () => {
                setResolveOrgIdentityForTests(async () => '00DOTHERORG');

                const response = await requestJson(
                    'GET',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}`,
                    authBody({ orgId: '00DREQUESTED' })
                );

                assert.strictEqual(response.status, 403);
                assert.strictEqual(response.body.code, 'LWC_ORG_IDENTITY_MISMATCH');

                setResolveOrgIdentityForTests(async ({ requestedOrgId }) => requestedOrgId);
            });

            const previewed = await previewLwcMergeSession(created.lwcMergeSessionId, {
                ...authBody(),
                expectedRevision: created.revision
            });

            await runTest('POST read without contentRequest returns standard envelope', async () => {
                const response = await requestJson(
                    'POST',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                    authBody()
                );

                assert.strictEqual(response.status, 200);
                assert.strictEqual(response.body.revision, previewed.revision);
                assert.strictEqual(response.body.fileContentPreview, undefined);
                assert.strictEqual(response.body.sessionEnvelopeProjection, undefined);
            });

            await runTest('POST read with contentRequest returns fileContentPreview', async () => {
                const response = await requestJson(
                    'POST',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                    {
                        ...authBody(),
                        contentRequest: {
                            bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                            relativePath: `${BUNDLE_ROOT}/customerDashboard.js-meta.xml`,
                            expectedRevision: previewed.revision
                        }
                    }
                );

                assert.strictEqual(response.status, 200);
                assert.ok(response.body.fileContentPreview);
                assert.strictEqual(
                    response.body.fileContentPreview.revision,
                    previewed.revision
                );
                assert.strictEqual(
                    response.body.sessionEnvelopeProjection,
                    'CONTENT_READ_BOUNDED'
                );
            });

            await runTest('POST read rejects wrong comparison id', async () => {
                const response = await requestJson(
                    'POST',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                    authBody({ comparisonId: 'wrong-comparison' })
                );

                assert.strictEqual(response.status, 409);
                assert.strictEqual(response.body.code, 'LWC_CORRELATION_MISMATCH');
            });

            await runTest('POST read rejects unknown inventory path', async () => {
                const response = await requestJson(
                    'POST',
                    `/api/merge/lwc/sessions/${created.lwcMergeSessionId}/read`,
                    {
                        ...authBody(),
                        contentRequest: {
                            bundleId: `${COMPONENT}::${BUNDLE_ROOT}`,
                            relativePath: `${BUNDLE_ROOT}/missing.js`,
                            expectedRevision: previewed.revision
                        }
                    }
                );

                assert.strictEqual(response.status, 404);
                assert.strictEqual(response.body.code, 'LWC_UNKNOWN_FILE');
            });
        } finally {
            await repo.cleanup();
            resetLwcMergeRepositoryAccessForTests();
            clearAllSessions();
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    console.log(`\nLWC HTTP contract tests: ${passCount} passed, ${failCount} failed`);
}

main();