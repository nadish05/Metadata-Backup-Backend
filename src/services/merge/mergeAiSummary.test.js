'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
    generateMergeAiSummary,
    normalizeRequest,
    buildMergeAiPrompt,
    MERGE_KIND,
    ANALYSIS_TARGET,
    SUMMARY_SCOPE,
    applyPromptBudget,
    MAX_OVERALL_UNITS,
    MAX_PROMPT_CHARS,
    MAX_CLASS_EXCERPT_CHARS,
    MAX_PROMPT_SHRINK_PASSES
} = require('./mergeAiSummary.service');
const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');
const { updateSession: updateLwcSession } = require('../lwcMerge/lwcMergeSession.store');
const { MERGE_AI_SUMMARY_ERROR, MergeAiSummaryError } = require('./mergeAiSummary.errors');
const {
    clearAllSessions: clearApexSessions,
    createSessionRecord: createApexSession,
    updateSession: updateApexSession
} = require('../apexMerge/mergeSession.store');
const {
    clearAllSessions: clearLwcSessions,
    createSessionRecord: createLwcSession,
    sealSession,
    purgeSession: purgeLwcSession
} = require('../lwcMerge/lwcMergeSession.store');
const { purgeSession: purgeApexSession } = require('../apexMerge/mergeSession.store');
const { PUBLISH_STATE } = require('../apexMerge/apexMergePublish.service');
const { LWC_PUBLISH_STATE, LWC_REVERT_STATE } = require('../lwcMerge/lwcMergePublish.state');
const {
    setResolveOrgIdentityForTests: setApexOrg,
    resetResolveOrgIdentityForTests: resetApexOrg
} = require('../apexMerge/apexMergeAuth.util');
const {
    setResolveOrgIdentityForTests: setLwcOrg,
    resetResolveOrgIdentityForTests: resetLwcOrg
} = require('../lwcMerge/lwcMergeAuth.util');
const {
    registerDisposableRepositoryWriteAuthorization,
    resetDisposableRepositoryWriteAuthorization
} = require('../lwcMerge/lwcMergePublishAuth.util');
const {
    setLwcMergeRepositoryAccessForTests,
    resetLwcMergeRepositoryAccessForTests
} = require('../lwcMerge/lwcMergeSessionGit.util');
const { generateWithGeminiRetry, generateAiText } = require('../aiTextGeneration.service');

let pass = 0;
let fail = 0;
let aiCalls = 0;

function run(name, fn) {
    return Promise.resolve()
        .then(() => fn())
        .then(() => {
            pass += 1;
            console.log(`PASS: ${name}`);
        })
        .catch((error) => {
            fail += 1;
            console.error(`FAIL: ${name}`);
            console.error(error);
            process.exitCode = 1;
        });
}

function authBody(overrides = {}) {
    return {
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DTESTORG',
        ...overrides
    };
}

function mockGenerateText(text = 'Executive Summary:\nExample') {
    return async () => {
        aiCalls += 1;
        return { text, provider: 'gemini', model: 'gemini-2.5-flash' };
    };
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeApexPublishedEntries(names) {
    return names.map((metadataName) => ({
        metadataName,
        filePath: `force-app/main/default/classes/${metadataName}.cls`
    }));
}

function makeApexClassUnits(names, conflictCount = 1, options = {}) {
    return names.map((metadataName) => ({
        metadataName,
        filePath: `force-app/main/default/classes/${metadataName}.cls`,
        metaXmlPath: `force-app/main/default/classes/${metadataName}.cls-meta.xml`,
        mergeMode: 'METHOD',
        conflictState: 'RESOLVED',
        methodMerge: {
            methods: [{ methodKey: 'run', status: 'RESOLVED', chosenFrom: 'SOURCE' }],
            methodResolutions: options.methodResolutions ?? [
                { methodKey: 'run', side: 'SOURCE' }
            ],
            conflictCount,
            resolved: options.resolved !== undefined ? options.resolved : true,
            compositionReady:
                options.compositionReady !== undefined ? options.compositionReady : true
        },
        artifacts: {
            cls: {
                content:
                    options.clsContent ||
                    `public class ${metadataName} { /* session artifact */ }`,
                conflict: false
            },
            metaXml: { content: '<ApexClass/>', conflict: false }
        }
    }));
}

function makeLwcBundles(count) {
    const bundles = [];

    for (let i = 0; i < count; i += 1) {
        const name = `bundle${i}`;
        const rel = `force-app/main/default/lwc/${name}/${name}.js`;
        bundles.push({
            bundleIdentity: name,
            metadataName: name,
            bundleDirectory: `force-app/main/default/lwc/${name}`,
            preview: {
                files: [
                    {
                        relativePath: rel,
                        fileType: 'JS',
                        changeClassification: 'MODIFIED',
                        resolutionStatus: 'RESOLVED_CONFLICT'
                    }
                ],
                summary: {}
            }
        });
    }

    return bundles;
}

function inventoryForBundles(bundles) {
    return bundles.map((bundle) => {
        const rel = bundle.preview.files[0].relativePath;
        return {
            relativePath: rel,
            proposedAction: 'MODIFY',
            deleted: false,
            prePublishExists: true,
            postPublishSha256: 'abc'
        };
    });
}

function initLwcPublishedRepo(content = 'export default class Demo {}\n') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-ai-lwc-'));
    execFileSync('git', ['init', '-b', 'Gym'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
    const bundleDir = path.join(dir, 'force-app', 'main', 'default', 'lwc', 'demo');
    fs.mkdirSync(bundleDir, { recursive: true });
    const rel = 'force-app/main/default/lwc/demo/demo.js';
    fs.writeFileSync(path.join(bundleDir, 'demo.js'), content);
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'pub'], { cwd: dir });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    return { dir, sha, rel };
}

async function main() {
    setApexOrg(async () => '00DTESTORG');
    setLwcOrg(async () => '00DTESTORG');

    await run('rejects invalid provider before AI', async () => {
        aiCalls = 0;

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'OVERALL',
                        sessionId: 'missing',
                        provider: 'claude'
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.UNSUPPORTED_PROVIDER
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('APEX CLASS summary uses mocked AI', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'a'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            repoUrl: 'https://github.com/example/approved.git',
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: [
                    {
                        metadataName: 'Foo',
                        filePath: 'force-app/main/default/classes/Foo.cls'
                    }
                ]
            },
            classes: [
                {
                    metadataName: 'Foo',
                    filePath: 'force-app/main/default/classes/Foo.cls',
                    metaXmlPath: 'force-app/main/default/classes/Foo.cls-meta.xml',
                    mergeMode: 'METHOD',
                    conflictState: 'RESOLVED',
                    methodMerge: {
                        methods: [
                            {
                                methodKey: 'run',
                                status: 'RESOLVED',
                                chosenFrom: 'SOURCE'
                            }
                        ],
                        methodResolutions: [{ methodKey: 'run', side: 'SOURCE' }],
                        conflictCount: 0
                    },
                    artifacts: {
                        cls: { content: 'public class Foo { void run(){} }', conflict: false },
                        metaXml: { content: '<ApexClass/>', conflict: false }
                    }
                }
            ]
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                sessionId: session.mergeSessionId,
                metadataName: 'Foo',
                commitSha: commit,
                provider: 'openai'
            },
            {
                generateText: mockGenerateText('Executive Summary:\nApex class'),
                readApexPublishedFileBytes: async () =>
                    Buffer.from('public class Foo { void run(){} }')
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.generated, true);
        assert.strictEqual(result.mergeAiSummary.scope, 'CLASS');
        assert.strictEqual(aiCalls, 1);
    });

    await run('LWC BUNDLE summary reads published Git bytes', async () => {
        clearLwcSessions();
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
        aiCalls = 0;

        const fixture = initLwcPublishedRepo();
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            repoUrl: 'https://github.com/example/approved.git',
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    preview: {
                        files: [
                            {
                                relativePath: fixture.rel,
                                fileType: 'JS',
                                changeClassification: 'MODIFIED',
                                resolutionStatus: 'RESOLVED'
                            }
                        ],
                        summary: { modifiedFileCount: 1 }
                    }
                }
            ],
            publication: {
                publicationId: 'pub-1',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: fixture.sha,
                observedRemoteHeadSha: fixture.sha,
                reconciliation: { currentPathsVerified: true },
                pathInventory: [
                    {
                        relativePath: fixture.rel,
                        proposedAction: 'MODIFY',
                        deleted: false,
                        prePublishExists: true,
                        postPublishSha256: 'abc'
                    }
                ]
            }
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'BUNDLE',
                sessionId: session.lwcMergeSessionId,
                bundleIdentity: 'demo',
                commitSha: fixture.sha,
                provider: 'gemini'
            },
            { generateText: mockGenerateText('Executive Summary:\nLWC bundle') }
        );

        assert.strictEqual(result.success, true);
        assert.ok(result.mergeAiSummary.summaryText.includes('Executive Summary'));
        assert.strictEqual(aiCalls, 1);

        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('LWC NO_CHANGES publication allowed', async () => {
        clearLwcSessions();
        aiCalls = 0;
        const sha = 'b'.repeat(40);

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    preview: { files: [], summary: {} }
                }
            ],
            publication: {
                publicationId: 'pub-2',
                publishState: LWC_PUBLISH_STATE.NO_CHANGES,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                observedRemoteHeadSha: sha,
                reconciliation: { currentPathsVerified: true },
                pathInventory: []
            }
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'OVERALL',
                sessionId: session.lwcMergeSessionId,
                commitSha: sha
            },
            { generateText: mockGenerateText() }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.facts.noChangesRequired, true);
    });

    await run('unpublished session rejected before AI', async () => {
        clearLwcSessions();
        aiCalls = 0;

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            bundles: [],
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISH_OUTCOME_UNKNOWN
            }
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'OVERALL',
                        sessionId: session.lwcMergeSessionId
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PUBLICATION_UNAVAILABLE
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('commit mismatch maps to COMMIT_MISMATCH', async () => {
        clearLwcSessions();
        aiCalls = 0;
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: 'c'.repeat(40),
                reconciliation: { currentPathsVerified: true },
                pathInventory: [{ relativePath: 'x', deleted: false }]
            }
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'OVERALL',
                        sessionId: session.lwcMergeSessionId,
                        commitSha: 'd'.repeat(40)
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.COMMIT_MISMATCH
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('Gemini 429 maps to AI_RATE_LIMITED response', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'e'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: []
            },
            classes: []
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: async () => {
                    aiCalls += 1;
                    const error = new Error('429 rate limit');
                    error.code = 'AI_RATE_LIMITED';
                    throw error;
                }
            }
        );

        assert.strictEqual(result.success, false);
        assert.strictEqual(
            result.mergeAiSummary.errorCode,
            MERGE_AI_SUMMARY_ERROR.AI_RATE_LIMITED
        );
    });

    await run('APEX OVERALL summary', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'f'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: []
            },
            classes: [
                {
                    metadataName: 'Bar',
                    filePath: 'force-app/main/default/classes/Bar.cls',
                    mergeMode: 'FULL',
                    conflictState: 'NONE',
                    artifacts: {
                        cls: { content: 'public class Bar {}', conflict: false },
                        metaXml: { content: '<ApexClass/>', conflict: false }
                    }
                }
            ]
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            { generateText: mockGenerateText() }
        );

        assert.strictEqual(result.mergeAiSummary.scope, 'OVERALL');
        assert.strictEqual(aiCalls, 1);
    });

    await run('cross-org access rejected before AI', async () => {
        clearLwcSessions();
        aiCalls = 0;
        const sha = '1'.repeat(40);
        const session = createLwcSession({
            ...authBody({ comparisonId: 'cmp-1', deploymentPlanId: 'plan-1' }),
            ownerVerifiedOrgId: '00DOTHERORG',
            publication: {
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: sha,
                reconciliation: { currentPathsVerified: true },
                pathInventory: []
            }
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody({ orgId: '00DTESTORG' }),
                        mergeKind: 'LWC',
                        scope: 'OVERALL',
                        sessionId: session.lwcMergeSessionId,
                        commitSha: sha
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.UNAUTHORIZED
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('normalizeRequest rejects CLASS on LWC', () => {
        assert.throws(
            () =>
                normalizeRequest({
                    mergeKind: 'LWC',
                    scope: 'CLASS',
                    sessionId: 'x',
                    metadataName: 'Foo'
                }),
            (error) => error instanceof MergeAiSummaryError
        );
    });

    await run('LWC OVERALL PUBLISHED uses published Git context', async () => {
        clearLwcSessions();
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
        aiCalls = 0;

        const fixture = initLwcPublishedRepo('const GIT_ONLY = true;\n');
        registerDisposableRepositoryWriteAuthorization({ fixtureRoot: fixture.dir });
        setLwcMergeRepositoryAccessForTests({ mode: 'direct', repoPath: fixture.dir });

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    preview: {
                        files: [
                            {
                                relativePath: fixture.rel,
                                fileType: 'JS',
                                changeClassification: 'MODIFIED',
                                resolutionStatus: 'RESOLVED'
                            }
                        ],
                        summary: { modifiedFileCount: 1 }
                    }
                }
            ],
            publication: {
                publicationId: 'pub-overall',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: fixture.sha,
                observedRemoteHeadSha: fixture.sha,
                reconciliation: { currentPathsVerified: true },
                pathInventory: [
                    {
                        relativePath: fixture.rel,
                        proposedAction: 'MODIFY',
                        deleted: false,
                        prePublishExists: true,
                        postPublishSha256: 'abc',
                        changeStatus: 'modified'
                    }
                ]
            }
        });

        let capturedPrompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'OVERALL',
                sessionId: session.lwcMergeSessionId,
                commitSha: fixture.sha
            },
            {
                generateText: async (prompt) => {
                    aiCalls += 1;
                    capturedPrompt = prompt;
                    return { text: 'Executive Summary:\nOverall', provider: 'gemini' };
                }
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.scope, 'OVERALL');
        assert.ok(capturedPrompt.includes('GIT_ONLY'));
        assert.strictEqual(aiCalls, 1);

        fs.rmSync(fixture.dir, { recursive: true, force: true });
        resetLwcMergeRepositoryAccessForTests();
        resetDisposableRepositoryWriteAuthorization();
    });

    await run('cross-plan access rejected before AI', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '2'.repeat(40);
        const session = createApexSession({
            ...authBody({ deploymentPlanId: 'plan-session' }),
            ownerVerifiedOrgId: '00DTESTORG',
            deploymentPlanId: 'plan-session',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: []
            },
            classes: []
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody({ deploymentPlanId: 'plan-other' }),
                        mergeKind: 'APEX',
                        scope: 'OVERALL',
                        sessionId: session.mergeSessionId,
                        commitSha: commit
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.UNAUTHORIZED
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('multiple Apex publish operations count published classes', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '3'.repeat(40);
        const published = makeApexPublishedEntries(['Alpha', 'Beta']);
        const classes = [
            ...makeApexClassUnits(['Alpha', 'Beta']),
            ...makeApexClassUnits(['UnpublishedOnly'])
        ];

        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: published
            },
            publishOperations: [
                { operationType: 'PUBLISH', state: 'CONFIRMED', operationId: 'op-1' },
                { operationType: 'PUBLISH', state: 'CONFIRMED', operationId: 'op-2' }
            ],
            classes
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: mockGenerateText(),
                readApexPublishedFileBytes: async () => Buffer.from('public class X {}')
            }
        );

        assert.strictEqual(result.mergeAiSummary.facts.classCount, 2);
        assert.strictEqual(result.mergeAiSummary.facts.publishedClassCount, 2);
        assert.strictEqual(aiCalls, 1);
    });

    await run('AI prompt prefers published Git bytes over session artifacts', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '4'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(['Foo'])
            },
            classes: makeApexClassUnits(['Foo'])
        });

        let capturedPrompt = '';

        await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                metadataName: 'Foo',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: async (prompt) => {
                    aiCalls += 1;
                    capturedPrompt = prompt;
                    return { text: 'Executive Summary:\nGit wins', provider: 'gemini' };
                },
                readApexPublishedFileBytes: async () =>
                    Buffer.from('public class Foo { /* GIT_PUBLISHED_TRUTH */ }')
            }
        );

        assert.ok(capturedPrompt.includes('GIT_PUBLISHED_TRUTH'));
        assert.ok(!capturedPrompt.includes('session artifact'));
    });

    await run('publication replaced during AI returns PUBLICATION_OBSOLETE', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '5'.repeat(40);
        const replacement = '6'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(['Foo'])
            },
            classes: makeApexClassUnits(['Foo'])
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'OVERALL',
                        sessionId: session.mergeSessionId,
                        commitSha: commit
                    },
                    {
                        readApexPublishedFileBytes: async () =>
                            Buffer.from('public class Foo {}'),
                        generateText: async () => {
                            aiCalls += 1;
                            updateApexSession(session.mergeSessionId, {
                                publish: {
                                    publishState: PUBLISH_STATE.PUBLISHED,
                                    publishedCommitSha: replacement,
                                    publishedClasses: makeApexPublishedEntries(['Foo'])
                                }
                            });
                            return {
                                text: 'Executive Summary:\nLate',
                                provider: 'gemini'
                            };
                        }
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PUBLICATION_OBSOLETE
        );
        assert.strictEqual(aiCalls, 1);
    });

    await run('more than 40 Apex classes keep full authoritative counts', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '7'.repeat(40);
        const names = Array.from({ length: 45 }, (_, index) => `Cls${index}`);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(names)
            },
            classes: makeApexClassUnits(names, 0)
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: mockGenerateText(),
                readApexPublishedFileBytes: async () => Buffer.from('public class X {}')
            }
        );

        assert.strictEqual(result.mergeAiSummary.facts.classCount, 45);
        assert.strictEqual(result.mergeAiSummary.contextLimited, true);
        assert.deepStrictEqual(result.mergeAiSummary.contextCoverage, {
            totalUnits: 45,
            includedUnits: 40,
            omittedUnits: 5
        });
    });

    await run('more than 40 LWC bundles keep full authoritative counts', async () => {
        clearLwcSessions();
        aiCalls = 0;
        const sha = '8'.repeat(40);
        const bundles = makeLwcBundles(45);
        const inventory = inventoryForBundles(bundles).map((entry) => ({
            ...entry,
            changeStatus: 'modified'
        }));

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            bundles,
            publication: {
                publicationId: 'pub-bundles',
                publishState: LWC_PUBLISH_STATE.PUBLISHED,
                revertState: LWC_REVERT_STATE.NOT_REVERTED,
                publishedCommitSha: sha,
                observedRemoteHeadSha: sha,
                reconciliation: { currentPathsVerified: true },
                pathInventory: inventory
            }
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'OVERALL',
                sessionId: session.lwcMergeSessionId,
                commitSha: sha
            },
            {
                generateText: mockGenerateText(),
                readLwcPublishedFileBytes: async () => Buffer.from('export default class X {}\n')
            }
        );

        assert.strictEqual(result.mergeAiSummary.facts.bundleCount, 45);
        assert.deepStrictEqual(result.mergeAiSummary.contextCoverage, {
            totalUnits: 45,
            includedUnits: 40,
            omittedUnits: 5
        });
    });

    await run('prompt-budget reduction discloses contextLimited', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = '9'.repeat(40);
        const names = Array.from({ length: 12 }, (_, index) => `Big${index}`);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(names)
            },
            classes: names.map((metadataName) => ({
                metadataName,
                filePath: `force-app/main/default/classes/${metadataName}.cls`,
                metaXmlPath: `force-app/main/default/classes/${metadataName}.cls-meta.xml`,
                mergeMode: 'FULL',
                conflictState: 'RESOLVED',
                artifacts: {
                    cls: {
                        content: `public class ${metadataName} { /* digest */ }`,
                        conflict: false
                    },
                    metaXml: { content: '<ApexClass/>', conflict: false }
                }
            }))
        });

        const heavy = 'x'.repeat(5_000);
        // Original prompt with Git excerpts far exceeds 9_500 chars; after excerpt removal
        // the mandatory unit digest JSON is ~8.9k — budget must sit between those sizes.
        const maxPromptChars = 9_500;

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: mockGenerateText(),
                maxPromptChars,
                readApexPublishedFileBytes: async () => Buffer.from(heavy, 'utf8')
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.facts.classCount, 12);
        assert.strictEqual(result.mergeAiSummary.contextLimited, true);
        assert.ok(
            result.mergeAiSummary.contextLimitationReasons.includes(
                'PROMPT_SIZE_EXCERPTS_OMITTED'
            )
        );
        assert.deepStrictEqual(result.mergeAiSummary.contextCoverage, {
            totalUnits: 12,
            includedUnits: 12,
            omittedUnits: 0
        });
    });

    await run('context preparation timeout does not invoke AI', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'a'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(['Slow'])
            },
            classes: makeApexClassUnits(['Slow'], 0)
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                metadataName: 'Slow',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: mockGenerateText(),
                contextPrepTimeoutMs: 25,
                readApexPublishedFileBytes: async () => {
                    await delay(200);
                    return Buffer.from('public class Slow {}');
                }
            }
        );

        assert.strictEqual(result.success, false);
        assert.strictEqual(
            result.mergeAiSummary.errorCode,
            MERGE_AI_SUMMARY_ERROR.CONTEXT_PREP_TIMEOUT
        );
        assert.strictEqual(aiCalls, 0);
    });

    await run('AI execution timeout returns AI_TIMEOUT', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'b'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            repoUrl: 'https://github.com/example/approved.git',
            sourceBranch: 'Gym',
            destinationBranch: 'main',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: makeApexPublishedEntries(['Foo'])
            },
            classes: makeApexClassUnits(['Foo'], 0)
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                metadataName: 'Foo',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                readApexPublishedFileBytes: async () =>
                    Buffer.from('public class Foo { void run(){} }'),
                generateText: (prompt, options) => {
                    aiCalls += 1;
                    return generateAiText(prompt, {
                        ...options,
                        client: {
                            models: {
                                generateContent: () =>
                                    new Promise((resolve) => {
                                        setTimeout(
                                            () =>
                                                resolve({
                                                    text: 'Executive Summary:\nLate'
                                                }),
                                            500
                                        );
                                    })
                            }
                        }
                    });
                },
                aiTimeoutMs: 30,
                overallRequestTimeoutMs: 120_000
            }
        );

        assert.strictEqual(result.success, false);
        assert.strictEqual(result.mergeAiSummary.errorCode, MERGE_AI_SUMMARY_ERROR.AI_TIMEOUT);
        assert.strictEqual(aiCalls, 1);
        assert.strictEqual(result.mergeAiSummary.generated, false);
    });

    await run('merge summary Gemini 429 uses opt-in classification', async () => {
        clearApexSessions();
        aiCalls = 0;
        const commit = 'c'.repeat(40);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: PUBLISH_STATE.PUBLISHED,
                publishedCommitSha: commit,
                publishedClasses: []
            },
            classes: []
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                sessionId: session.mergeSessionId,
                commitSha: commit
            },
            {
                generateText: (prompt, options) =>
                    generateAiText(prompt, {
                        ...options,
                        client: {
                            models: {
                                generateContent: async () => {
                                    const error = new Error('429 rate limit');
                                    error.status = 429;
                                    throw error;
                                }
                            }
                        }
                    })
            }
        );

        assert.strictEqual(result.success, false);
        assert.strictEqual(
            result.mergeAiSummary.errorCode,
            MERGE_AI_SUMMARY_ERROR.AI_RATE_LIMITED
        );
    });

    await run('LWC PROPOSED FILE summary uses source destination proposed context', async () => {
        clearLwcSessions();
        aiCalls = 0;
        const rel = 'force-app/main/default/lwc/demo/demo.js';

        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 12,
            previewIdentity: 'preview-1',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    inventory: {
                        files: [
                            {
                                relativePath: rel,
                                base: { exists: true, sha256: 'a', blobId: 'b1' },
                                source: { exists: true, sha256: 'b', blobId: 'b2' },
                                destination: { exists: true, sha256: 'c', blobId: 'b3' }
                            }
                        ]
                    },
                    proposedByteStore: new Map([
                        [rel, Buffer.from('export default class Demo { run(){} }')]
                    ]),
                    preview: {
                        files: [
                            {
                                relativePath: rel,
                                fileType: 'JS',
                                changeClassification:
                                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: {
                                    sha256: require('crypto')
                                        .createHash('sha256')
                                        .update('export default class Demo { run(){} }')
                                        .digest('hex')
                                }
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        let capturedPrompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'FILE',
                target: 'PROPOSED',
                sessionId: session.lwcMergeSessionId,
                bundleIdentity: 'demo',
                relativePath: rel,
                expectedRevision: 12
            },
            {
                generateText: async (prompt) => {
                    aiCalls += 1;
                    capturedPrompt = prompt;
                    return {
                        text: 'Executive Summary:\nProposed file',
                        provider: 'gemini',
                        model: 'gemini-2.5-flash'
                    };
                },
                loadLwcFilePreview: async (_session, _bundle, _path, file) => ({
                    file,
                    fileContent: {
                        bundleIdentity: 'demo',
                        relativePath: rel,
                        fileType: 'JS',
                        changeClassification: file.changeClassification,
                        resolutionStatus: file.resolutionStatus,
                        source: { availability: 'PRESENT', excerpt: 'source code' },
                        destination: { availability: 'PRESENT', excerpt: 'dest code' },
                        proposed: {
                            availability: 'PRESENT',
                            excerpt: 'export default class Demo { run(){} }'
                        }
                    }
                })
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.analysisTarget, 'PROPOSED');
        assert.strictEqual(result.mergeAiSummary.contentRevision, 12);
        assert.ok(capturedPrompt.includes('source code'));
        assert.ok(capturedPrompt.includes('dest code'));
        assert.strictEqual(result.mergeAiSummary.facts.resolvedConflictCount, 1);
        assert.strictEqual(result.mergeAiSummary.facts.unchangedFileCount, 0);
        assert.strictEqual(aiCalls, 1);
    });

    await run('LWC PROPOSED revision mismatch rejected', async () => {
        clearLwcSessions();
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 3,
            bundles: []
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'OVERALL',
                        target: 'PROPOSED',
                        sessionId: session.lwcMergeSessionId,
                        expectedRevision: 2
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.REVISION_MISMATCH
        );
    });

    await run('Apex PROPOSED CLASS uses composed artifacts', async () => {
        clearApexSessions();
        aiCalls = 0;
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            gitPins: {
                sourceHeadSha: 's'.repeat(40),
                destinationHeadSha: 'd'.repeat(40)
            },
            classes: [
                {
                    metadataName: 'Foo',
                    filePath: 'force-app/main/default/classes/Foo.cls',
                    metaXmlPath: 'force-app/main/default/classes/Foo.cls-meta.xml',
                    mergeMode: 'METHOD',
                    conflictState: 'RESOLVED',
                    methodMerge: {
                        methods: [{ methodKey: 'run', status: 'RESOLVED' }],
                        methodResolutions: [{ methodKey: 'run', side: 'SOURCE' }],
                        conflictCount: 0,
                        resolved: true,
                        compositionReady: true
                    },
                    artifacts: {
                        cls: {
                            content: 'public class Foo { void run(){} }',
                            conflict: false
                        },
                        metaXml: { content: '<ApexClass/>', conflict: false }
                    }
                }
            ]
        });

        let capturedPrompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                target: 'PROPOSED',
                metadataName: 'Foo',
                sessionId: session.mergeSessionId
            },
            {
                generateText: async (prompt) => {
                    aiCalls += 1;
                    capturedPrompt = prompt;
                    return { text: 'Executive Summary:\nApex proposed', provider: 'gemini' };
                },
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.analysisTarget, 'PROPOSED');
        assert.ok(result.mergeAiSummary.contentFingerprint);
        assert.ok(capturedPrompt.includes('void run()'));
        assert.strictEqual(result.mergeAiSummary.publishedCommitSha, undefined);
    });

    await run('LWC PROPOSED obsolete when revision changes during AI', async () => {
        clearLwcSessions();
        const rel = 'force-app/main/default/lwc/demo/demo.js';
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 5,
            previewIdentity: 'p1',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    inventory: { files: [{ relativePath: rel }] },
                    proposedByteStore: new Map([[rel, Buffer.from('x')]]),
                    preview: {
                        files: [
                            {
                                relativePath: rel,
                                fileType: 'JS',
                                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: { sha256: 'a'.repeat(64) }
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'FILE',
                        target: 'PROPOSED',
                        sessionId: session.lwcMergeSessionId,
                        bundleIdentity: 'demo',
                        relativePath: rel,
                        expectedRevision: 5
                    },
                    {
                        generateText: async () => {
                            updateLwcSession(session.lwcMergeSessionId, { revision: 6 });
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        loadLwcFilePreview: async (_s, _b, _p, file) => ({
                            file,
                            fileContent: {
                                relativePath: rel,
                                proposed: { availability: 'PRESENT', excerpt: 'x' }
                            }
                        })
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE
        );
    });

    await run('PROPOSED Apex OVERALL coverage reports omitted classes', async () => {
        clearApexSessions();
        const classTotal = MAX_OVERALL_UNITS + 15;
        const names = Array.from({ length: classTotal }, (_, i) => `Class${i}`);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(names, 0, { compositionReady: true, resolved: true })
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                target: 'PROPOSED',
                sessionId: session.mergeSessionId
            },
            {
                generateText: mockGenerateText('Executive Summary:\nCap test'),
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.totalUnits, classTotal);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.includedUnits, MAX_OVERALL_UNITS);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.omittedUnits, 15);
        assert.strictEqual(result.mergeAiSummary.contextLimited, true);
        assert.ok(
            result.mergeAiSummary.contextLimitationReasons.includes('UNIT_CONTEXT_CAPPED')
        );
    });

    await run('LWC PROPOSED OVERALL unchanged metadata from every bundle', async () => {
        clearLwcSessions();
        const relA = 'force-app/main/default/lwc/alpha/alpha.html';
        const relB = 'force-app/main/default/lwc/beta/beta.html';
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 4,
            previewIdentity: 'pv-overall-unchanged',
            bundles: [
                {
                    bundleIdentity: 'alpha',
                    metadataName: 'alpha',
                    bundleDirectory: 'force-app/main/default/lwc/alpha',
                    inventory: { files: [{ relativePath: relA }] },
                    preview: {
                        files: [
                            {
                                relativePath: relA,
                                fileType: 'HTML',
                                changeClassification: CHANGE_CLASSIFICATION.UNCHANGED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED
                            }
                        ],
                        summary: {}
                    }
                },
                {
                    bundleIdentity: 'beta',
                    metadataName: 'beta',
                    bundleDirectory: 'force-app/main/default/lwc/beta',
                    inventory: { files: [{ relativePath: relB }] },
                    preview: {
                        files: [
                            {
                                relativePath: relB,
                                fileType: 'HTML',
                                changeClassification: CHANGE_CLASSIFICATION.UNCHANGED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        let capturedPrompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'OVERALL',
                target: 'PROPOSED',
                sessionId: session.lwcMergeSessionId,
                expectedRevision: 4
            },
            {
                generateText: async (prompt) => {
                    capturedPrompt = prompt;
                    return {
                        text: 'Executive Summary:\nOverall unchanged',
                        provider: 'gemini'
                    };
                }
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.includedUnits, 2);
        assert.ok(capturedPrompt.includes('"bundleIdentity": "alpha"'));
        assert.ok(capturedPrompt.includes('"bundleIdentity": "beta"'));
        assert.ok(capturedPrompt.includes(relA));
        assert.ok(capturedPrompt.includes(relB));
    });

    await run('LWC PROPOSED OVERALL rejects unresolved file in later bundle', async () => {
        clearLwcSessions();
        const relOk = 'force-app/main/default/lwc/one/one.js';
        const relBad = 'force-app/main/default/lwc/two/two.js';
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 7,
            bundles: [
                {
                    bundleIdentity: 'one',
                    metadataName: 'one',
                    bundleDirectory: 'force-app/main/default/lwc/one',
                    inventory: { files: [{ relativePath: relOk }] },
                    proposedByteStore: new Map([[relOk, Buffer.from('ok')]]),
                    preview: {
                        files: [
                            {
                                relativePath: relOk,
                                fileType: 'JS',
                                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: { sha256: 'a'.repeat(64) }
                            }
                        ],
                        summary: {}
                    }
                },
                {
                    bundleIdentity: 'two',
                    metadataName: 'two',
                    bundleDirectory: 'force-app/main/default/lwc/two',
                    inventory: { files: [{ relativePath: relBad }] },
                    preview: {
                        files: [
                            {
                                relativePath: relBad,
                                fileType: 'JS',
                                changeClassification:
                                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                                resolutionStatus: RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                                proposedAction: 'MODIFY'
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'OVERALL',
                        target: 'PROPOSED',
                        sessionId: session.lwcMergeSessionId,
                        expectedRevision: 7
                    },
                    { generateText: mockGenerateText() }
                ),
            (error) =>
                error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE &&
                error.details?.relativePath === relBad
        );
    });

    await run('Apex PROPOSED CLASS obsolete when artifacts change during AI', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['StaleClass'])
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'CLASS',
                        target: 'PROPOSED',
                        metadataName: 'StaleClass',
                        sessionId: session.mergeSessionId
                    },
                    {
                        generateText: async () => {
                            const current = require('../apexMerge/mergeSession.store').getSession(
                                session.mergeSessionId
                            );
                            const nextClasses = current.classes.map((unit) =>
                                unit.metadataName === 'StaleClass'
                                    ? {
                                          ...unit,
                                          artifacts: {
                                              ...unit.artifacts,
                                              cls: {
                                                  ...unit.artifacts.cls,
                                                  content:
                                                      'public class StaleClass { void changed(){} }'
                                              }
                                          }
                                      }
                                    : unit
                            );
                            updateApexSession(session.mergeSessionId, { classes: nextClasses });
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        readApexPublishedFileBytes: async () => null
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE
        );
    });

    await run('Apex PROPOSED OVERALL succeeds when content unchanged during AI', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['A', 'B'])
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'OVERALL',
                target: 'PROPOSED',
                sessionId: session.mergeSessionId
            },
            {
                generateText: mockGenerateText('Executive Summary:\nOverall ok'),
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.totalUnits, 2);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.includedUnits, 2);
    });

    await run('Apex PROPOSED obsolete when method resolutions change during AI', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['MethodClass'])
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'CLASS',
                        target: 'PROPOSED',
                        metadataName: 'MethodClass',
                        sessionId: session.mergeSessionId
                    },
                    {
                        generateText: async () => {
                            const current = require('../apexMerge/mergeSession.store').getSession(
                                session.mergeSessionId
                            );
                            const nextClasses = current.classes.map((unit) => ({
                                ...unit,
                                methodMerge: {
                                    ...unit.methodMerge,
                                    methodResolutions: [{ methodKey: 'run', side: 'DESTINATION' }]
                                }
                            }));
                            updateApexSession(session.mergeSessionId, { classes: nextClasses });
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        readApexPublishedFileBytes: async () => null
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE
        );
    });

    await run('Apex PROPOSED obsolete when manifest integrity digest changes during AI', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            manifest: { integrityDigest: 'digest-before' },
            classes: makeApexClassUnits(['ManifestClass'])
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'CLASS',
                        target: 'PROPOSED',
                        metadataName: 'ManifestClass',
                        sessionId: session.mergeSessionId
                    },
                    {
                        generateText: async () => {
                            updateApexSession(session.mergeSessionId, {
                                manifest: { integrityDigest: 'digest-after' }
                            });
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        readApexPublishedFileBytes: async () => null
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE
        );
    });

    await run('Apex PROPOSED succeeds after legitimate artifact change on new request', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['RenewClass'])
        });

        await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                target: 'PROPOSED',
                metadataName: 'RenewClass',
                sessionId: session.mergeSessionId
            },
            {
                generateText: mockGenerateText('Executive Summary:\nFirst'),
                readApexPublishedFileBytes: async () => null
            }
        );

        updateApexSession(session.mergeSessionId, {
            classes: makeApexClassUnits(['RenewClass'], 0, {
                clsContent: 'public class RenewClass { void updated(){} }'
            })
        });

        const second = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                target: 'PROPOSED',
                metadataName: 'RenewClass',
                sessionId: session.mergeSessionId
            },
            {
                generateText: mockGenerateText('Executive Summary:\nSecond'),
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(second.success, true);
        assert.ok(second.mergeAiSummary.contentFingerprint);
    });

    await run('Apex PROPOSED SESSION_UNAVAILABLE when session removed during AI', async () => {
        clearApexSessions();
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['GoneClass'])
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'APEX',
                        scope: 'CLASS',
                        target: 'PROPOSED',
                        metadataName: 'GoneClass',
                        sessionId: session.mergeSessionId
                    },
                    {
                        generateText: async () => {
                            purgeApexSession(session.mergeSessionId);
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        readApexPublishedFileBytes: async () => null
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.SESSION_UNAVAILABLE
        );
    });

    await run('LWC PROPOSED obsolete when previewIdentity changes during AI', async () => {
        clearLwcSessions();
        const rel = 'force-app/main/default/lwc/demo/demo.js';
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 9,
            previewIdentity: 'identity-a',
            bundles: [
                {
                    bundleIdentity: 'demo',
                    metadataName: 'demo',
                    bundleDirectory: 'force-app/main/default/lwc/demo',
                    inventory: { files: [{ relativePath: rel }] },
                    proposedByteStore: new Map([[rel, Buffer.from('x')]]),
                    preview: {
                        files: [
                            {
                                relativePath: rel,
                                fileType: 'JS',
                                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: { sha256: 'b'.repeat(64) }
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        await assert.rejects(
            () =>
                generateMergeAiSummary(
                    {
                        ...authBody(),
                        mergeKind: 'LWC',
                        scope: 'FILE',
                        target: 'PROPOSED',
                        sessionId: session.lwcMergeSessionId,
                        bundleIdentity: 'demo',
                        relativePath: rel,
                        expectedRevision: 9
                    },
                    {
                        generateText: async () => {
                            updateLwcSession(session.lwcMergeSessionId, {
                                previewIdentity: 'identity-b'
                            });
                            return { text: 'Executive Summary:\nLate', provider: 'gemini' };
                        },
                        loadLwcFilePreview: async (_s, _b, _p, file) => ({
                            file,
                            fileContent: {
                                bundleIdentity: 'demo',
                                relativePath: rel,
                                proposed: { availability: 'PRESENT', excerpt: 'x' }
                            }
                        })
                    }
                ),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE
        );
    });

    await run('LWC PROPOSED BUNDLE includes only selected bundle contexts', async () => {
        clearLwcSessions();
        const relA = 'force-app/main/default/lwc/pick/pick.js';
        const relB = 'force-app/main/default/lwc/other/other.js';
        const session = createLwcSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            revision: 2,
            previewIdentity: 'bundle-scope',
            bundles: [
                {
                    bundleIdentity: 'pick',
                    metadataName: 'pick',
                    bundleDirectory: 'force-app/main/default/lwc/pick',
                    inventory: { files: [{ relativePath: relA }] },
                    proposedByteStore: new Map([[relA, Buffer.from('pick')]]),
                    preview: {
                        files: [
                            {
                                relativePath: relA,
                                fileType: 'JS',
                                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: { sha256: 'c'.repeat(64) }
                            }
                        ],
                        summary: {}
                    }
                },
                {
                    bundleIdentity: 'other',
                    metadataName: 'other',
                    bundleDirectory: 'force-app/main/default/lwc/other',
                    inventory: { files: [{ relativePath: relB }] },
                    proposedByteStore: new Map([[relB, Buffer.from('other')]]),
                    preview: {
                        files: [
                            {
                                relativePath: relB,
                                fileType: 'JS',
                                changeClassification: CHANGE_CLASSIFICATION.SOURCE_MODIFIED,
                                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                                proposedAction: 'MODIFY',
                                result: { sha256: 'd'.repeat(64) }
                            }
                        ],
                        summary: {}
                    }
                }
            ]
        });

        let prompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'LWC',
                scope: 'BUNDLE',
                target: 'PROPOSED',
                sessionId: session.lwcMergeSessionId,
                bundleIdentity: 'pick',
                expectedRevision: 2
            },
            {
                generateText: async (p) => {
                    prompt = p;
                    return { text: 'Executive Summary:\nBundle', provider: 'gemini' };
                },
                loadLwcFilePreview: async (_s, bundle, path, file) => ({
                    file,
                    fileContent: {
                        bundleIdentity: bundle.bundleIdentity,
                        relativePath: path,
                        fileType: 'JS',
                        source: { availability: 'PRESENT', excerpt: `src-${bundle.bundleIdentity}` },
                        destination: {
                            availability: 'PRESENT',
                            excerpt: `dst-${bundle.bundleIdentity}`
                        },
                        proposed: {
                            availability: 'PRESENT',
                            excerpt: `prop-${bundle.bundleIdentity}`
                        }
                    }
                })
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.contextCoverage.includedUnits, 1);
        assert.ok(prompt.includes(relA));
        assert.ok(!prompt.includes(relB));
    });

    await run('Apex PROPOSED CLASS change-focused excerpt retains tail changes', async () => {
        clearApexSessions();
        const prefix = Array.from({ length: 180 }, (_, index) => `    // keep-${index}`).join('\n');
        const proposedBody = `public class TailClass {\n${prefix}\n    Integer tailValue() { return 99; }\n}`;
        const sourceBody = `public class TailClass {\n${prefix}\n    Integer tailValue() { return 1; }\n}`;
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            gitPins: {
                sourceHeadSha: 's'.repeat(40),
                destinationHeadSha: 'd'.repeat(40)
            },
            classes: makeApexClassUnits(['TailClass'], 0, {
                clsContent: proposedBody
            })
        });

        let capturedPrompt = '';

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                target: 'PROPOSED',
                metadataName: 'TailClass',
                sessionId: session.mergeSessionId
            },
            {
                generateText: async (prompt) => {
                    capturedPrompt = prompt;
                    return { text: 'Executive Summary:\nTail', provider: 'gemini' };
                },
                readApexPublishedFileBytes: async (_session, _sha, filePath) => {
                    if (String(filePath).endsWith('.cls')) {
                        return Buffer.from(sourceBody, 'utf8');
                    }

                    return Buffer.from('<ApexClass/>', 'utf8');
                }
            }
        );

        assert.strictEqual(result.success, true);
        assert.ok(capturedPrompt.includes('tailValue'));
        assert.ok(capturedPrompt.includes('return 99'));
        assert.ok(
            result.mergeAiSummary.contextLimitationReasons.includes('CHANGE_FOCUSED_EXCERPTS') ||
                capturedPrompt.includes('CHANGE_FOCUSED')
        );
    });

    await run('Apex PROPOSED CLASS truncates large composed class excerpts', async () => {
        clearApexSessions();
        const hugeBody = 'x'.repeat(MAX_CLASS_EXCERPT_CHARS + 500);
        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            classes: makeApexClassUnits(['HugeClass'], 0, {
                clsContent: `public class HugeClass {\n${hugeBody}\n}`
            })
        });

        const result = await generateMergeAiSummary(
            {
                ...authBody(),
                mergeKind: 'APEX',
                scope: 'CLASS',
                target: 'PROPOSED',
                metadataName: 'HugeClass',
                sessionId: session.mergeSessionId
            },
            {
                generateText: mockGenerateText('Executive Summary:\nHuge'),
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.contextLimited, true);
        assert.ok(
            result.mergeAiSummary.contextLimitationReasons.includes('CODE_EXCERPT_TRUNCATED')
        );
    });

    await run('applyPromptBudget throws CONTEXT_UNAVAILABLE when payload cannot shrink', () => {
        const limits = {
            contextLimited: false,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 0
        };
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: 'CLASS',
            classes: [
                {
                    metadataName: 'Tiny',
                    proposed: { cls: 'public class Tiny {}', metaXml: '<ApexClass/>' }
                }
            ],
            irreducibleRecordedFactsPad: 'z'.repeat(MAX_PROMPT_CHARS + 8_000),
            contextNotes: limits
        };

        assert.throws(
            () => applyPromptBudget(payload, limits, 1, 4_000),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.CONTEXT_UNAVAILABLE
        );
    });

    await run('applyPromptBudget reduces oversized reducible Apex class payload', () => {
        const limits = {
            contextLimited: false,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 0
        };
        const oversized = 'z'.repeat(MAX_PROMPT_CHARS + 8_000);
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: 'CLASS',
            classes: [
                {
                    metadataName: 'TooBig',
                    proposed: { cls: oversized, metaXml: '' }
                }
            ],
            contextNotes: limits
        };

        const result = applyPromptBudget(payload, limits, 1, MAX_PROMPT_CHARS);

        assert.ok(result.prompt.length <= MAX_PROMPT_CHARS);
        assert.ok(result.prompt.includes('TooBig'));
        assert.ok(result.contextLimitationReasons.includes('PROMPT_SIZE_EXCERPTS_OMITTED'));
    });

    await run('applyPromptBudget shrink omits LWC source destination excerpts', () => {
        const limits = {
            contextLimited: false,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 0
        };
        const postShrinkFloorPrompt = buildMergeAiPrompt({
            analysisTarget: ANALYSIS_TARGET.PROPOSED,
            mergeKind: 'LWC',
            scope: 'BUNDLE',
            bundleIdentity: 'demo',
            changedFileContexts: [
                {
                    bundleIdentity: 'demo',
                    relativePath: 'x.js',
                    source: { availability: 'OMITTED_FOR_SIZE' },
                    destination: { availability: 'OMITTED_FOR_SIZE' },
                    proposed: { excerpt: 'final', availability: 'PRESENT' }
                }
            ],
            contextNotes: {
                contextLimited: true,
                truncatedSections: ['deterministic_prompt_budget_reduction'],
                gitReadFailures: 0,
                omittedUnits: 0
            }
        });
        const testBudget = postShrinkFloorPrompt.length + 128;
        const filler = 'a'.repeat(testBudget + 8_000);
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'LWC',
            scope: 'BUNDLE',
            bundleIdentity: 'demo',
            changedFileContexts: [
                {
                    bundleIdentity: 'demo',
                    relativePath: 'x.js',
                    source: { excerpt: filler, availability: 'PRESENT' },
                    destination: { excerpt: filler, availability: 'PRESENT' },
                    proposed: { excerpt: 'final', availability: 'PRESENT' }
                }
            ],
            contextNotes: limits
        };

        assert.ok(
            buildMergeAiPrompt(payload).length > testBudget,
            'fixture must exceed synthetic budget before reduction'
        );

        const { prompt, contextLimitationReasons, contextCoverage } = applyPromptBudget(
            payload,
            limits,
            1,
            testBudget
        );

        assert.ok(prompt.length <= testBudget);
        assert.ok(prompt.includes('final'));
        assert.ok(!prompt.includes(filler.slice(0, 40)));
        assert.ok(contextLimitationReasons.includes('PROMPT_SIZE_EXCERPTS_OMITTED'));
        assert.strictEqual(contextCoverage.includedUnits, 1);
    });

    await run('PROPOSED Apex OVERALL progressive shrink fits prompt budget', () => {
        const classes = Array.from({ length: 40 }, (_, index) => ({
            metadataName: `Class${index}`,
            mergeMode: 'METHOD',
            proposed: {
                cls: `public class Class${index} { ${'x'.repeat(1800)} }`,
                metaXml: '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"/>',
                clsExcerptMode: 'CHANGE_FOCUSED',
                comparisons: { cls: { sourceVsProposed: 'DIFFERENT' } }
            },
            methodMerge: {
                methods: Array.from({ length: 12 }, (_, m) => ({ methodKey: `m${m}` }))
            }
        }));
        const limits = {
            contextLimited: true,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 15
        };
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: 'OVERALL',
            classes,
            contextNotes: limits
        };

        const result = applyPromptBudget(payload, limits, 55, MAX_PROMPT_CHARS);

        assert.ok(result.prompt.length <= MAX_PROMPT_CHARS);
        assert.ok(result.contextLimitationReasons.includes('PROMPT_SIZE_EXCERPTS_OMITTED'));
        assert.ok(result.finalPayload.classes.every((entry) => entry.metadataName));
        assert.ok(
            result.finalPayload.classes.every(
                (entry) => entry.methodMerge?.methodCount === 12 && !entry.methodMerge?.methods
            )
        );
    });

    await run('applyPromptBudget continues after plateau pass until budget fits', () => {
        const limits = {
            contextLimited: false,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 0
        };
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: 'OVERALL',
            classes: Array.from({ length: 40 }, (_, index) => ({
                metadataName: `Plateau${index}`,
                proposed: {
                    cls: `${'y'.repeat(420)} // class ${index}`,
                    metaXml:
                        '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>60.0</apiVersion></ApexClass>',
                    comparisons: { cls: { sourceVsProposed: 'DIFFERENT' } }
                },
                methodMerge: {
                    methods: Array.from({ length: 8 }, (_, m) => ({ methodKey: `m${m}` }))
                }
            })),
            contextNotes: limits
        };

        const result = applyPromptBudget(payload, limits, 55, MAX_PROMPT_CHARS);

        assert.ok(result.prompt.length <= MAX_PROMPT_CHARS);
        assert.ok((limits.promptShrinkPass || 0) >= 3);
        assert.ok((limits.promptShrinkPass || 0) <= MAX_PROMPT_SHRINK_PASSES);
    });

    await run('applyPromptBudget shrink pass count stays within max passes', () => {
        const limits = {
            contextLimited: false,
            truncatedSections: [],
            gitReadFailures: 0,
            omittedUnits: 0
        };
        const payload = {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: 'CLASS',
            classes: [
                {
                    metadataName: 'Tiny',
                    proposed: {
                        cls: 'public class Tiny {}',
                        metaXml: '<ApexClass/>',
                        comparisons: { cls: { sourceVsProposed: 'DIFFERENT' } }
                    }
                }
            ],
            irreducibleRecordedFactsPad: 'z'.repeat(MAX_PROMPT_CHARS + 8_000),
            contextNotes: limits
        };

        assert.throws(
            () => applyPromptBudget(payload, limits, 1, 4_000),
            (error) => error.code === MERGE_AI_SUMMARY_ERROR.CONTEXT_UNAVAILABLE
        );
        assert.ok((limits.promptShrinkPass || 0) <= MAX_PROMPT_SHRINK_PASSES);
    });

    await run('PROPOSED buildMergeAiPrompt guides plain-language functional explanations', () => {
        const prompt = buildMergeAiPrompt({
            analysisTarget: ANALYSIS_TARGET.PROPOSED,
            mergeKind: 'APEX',
            scope: 'OVERALL',
            classes: []
        });

        assert.ok(prompt.includes('Actual Code Changes:'));
        assert.ok(prompt.includes('Functional Impact:'));
        assert.ok(prompt.includes('comparison baseline explicitly'));
        assert.ok(prompt.includes('This is advisory analysis only:'));
        assert.ok(prompt.includes('before publishing to Git'));
        assert.ok(prompt.includes('Do not paste or reproduce entire classes'));
        assert.ok(prompt.includes('facts.resolvedConflictCount counts inventory items still marked CONFLICT'));
        assert.ok(
            prompt.includes('Do not reply that verification suggestions were not provided in recorded facts')
        );
        assert.ok(prompt.includes('ACCEPT_SOURCE'));
        assert.ok(prompt.includes('DESTINATION_BYTES'));
    });

    await run('PROPOSED buildMergeAiPrompt covers all PROPOSED scopes', () => {
        const scopes = [
            {
                mergeKind: 'APEX',
                scope: 'OVERALL',
                payload: { classes: [] }
            },
            {
                mergeKind: 'APEX',
                scope: 'CLASS',
                payload: { classes: [] }
            },
            {
                mergeKind: 'LWC',
                scope: 'OVERALL',
                payload: { bundles: [] }
            },
            {
                mergeKind: 'LWC',
                scope: 'BUNDLE',
                payload: { bundleIdentity: 'demo' }
            },
            {
                mergeKind: 'LWC',
                scope: 'FILE',
                payload: { fileAnalysis: {} }
            }
        ];

        for (const entry of scopes) {
            const prompt = buildMergeAiPrompt({
                analysisTarget: ANALYSIS_TARGET.PROPOSED,
                ...entry
            });
            assert.ok(
                prompt.includes('Executive Summary:'),
                `missing headings for ${entry.mergeKind} ${entry.scope}`
            );
            assert.ok(
                prompt.includes('Verification Suggestions:'),
                `missing verification section for ${entry.mergeKind} ${entry.scope}`
            );
            assert.ok(
                entry.scope === 'OVERALL'
                    ? prompt.includes('consolidate the most important changes')
                    : prompt.includes('scoped summary'),
                `scope focus missing for ${entry.mergeKind} ${entry.scope}`
            );
        }
    });

    await run('PUBLISH buildMergeAiPrompt leaves legacy publish instructions unchanged', () => {
        const prompt = buildMergeAiPrompt({
            analysisTarget: ANALYSIS_TARGET.PUBLISH,
            mergeKind: 'APEX',
            scope: 'OVERALL',
            classes: []
        });

        assert.ok(prompt.includes('What Changed After The Merge:'));
        assert.ok(!prompt.includes('before publishing to Git'));
        assert.ok(!prompt.includes('facts.resolvedConflictCount counts inventory items'));
        assert.ok(!prompt.includes('Conflict Resolution Applied:'));
    });

    await run('normalizeRequest accepts PROPOSED FILE', () => {
        const request = normalizeRequest({
            mergeKind: 'LWC',
            scope: 'FILE',
            target: 'PROPOSED',
            sessionId: 'x',
            bundleIdentity: 'demo',
            relativePath: 'force-app/main/default/lwc/demo/demo.js',
            expectedRevision: 1
        });
        assert.strictEqual(request.analysisTarget, ANALYSIS_TARGET.PROPOSED);
        assert.strictEqual(request.scope, SUMMARY_SCOPE.FILE);
    });

    await run('Gemini 503 retry remains bounded', async () => {
        let attempts = 0;
        const original = console.error;
        console.error = () => {};

        try {
            await assert.rejects(
                () =>
                    generateWithGeminiRetry('prompt', {
                        client: {
                            models: {
                                generateContent: async () => {
                                    attempts += 1;
                                    throw new Error('503 Service Unavailable');
                                }
                            }
                        }
                    }),
                /503/
            );
            assert.strictEqual(attempts, 3);
        } finally {
            console.error = original;
        }
    });

    resetApexOrg();
    resetLwcOrg();
    console.log(`merge AI summary tests: ${pass} passed, ${fail} failed`);
}

main();