'use strict';

const assert = require('assert');

const {
    buildProposedChangeIndex,
    RESOLUTION_KIND,
    EVIDENCE_STATE,
    prioritizeAndCap
} = require('./mergeAiSummary.changeIndex');
const {
    splitAiResponse,
    parseNarrativeAppendix,
    processProposedAiVisualizationResponse,
    DELIMITER_START,
    DELIMITER_END,
    MAX_NARRATIVE_FIELD_CHARS
} = require('./mergeAiSummary.changeVisualization.parse');
const {
    generateMergeAiSummary,
    buildMergeAiPrompt,
    ANALYSIS_TARGET,
    MAX_PROMPT_CHARS
} = require('./mergeAiSummary.service');
const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');
const {
    clearAllSessions: clearApexSessions,
    createSessionRecord: createApexSession
} = require('../apexMerge/mergeSession.store');
const {
    setResolveOrgIdentityForTests: setApexOrg,
    resetResolveOrgIdentityForTests: resetApexOrg
} = require('../apexMerge/apexMergeAuth.util');
const {
    setResolveOrgIdentityForTests: setLwcOrg,
    resetResolveOrgIdentityForTests: resetLwcOrg
} = require('../lwcMerge/lwcMergeAuth.util');

function authBody() {
    return {
        comparisonId: 'cmp-1',
        deploymentPlanId: 'plan-1',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DTESTORG'
    };
}

async function run(name, fn) {
    try {
        await fn();
        console.log(`ok - ${name}`);
    } catch (error) {
        console.error(`fail - ${name}`);
        throw error;
    }
}

(async () => {
    setApexOrg(async () => '00DTESTORG');
    setLwcOrg(async () => '00DTESTORG');

    await run('Apex CLASS index records USER_SELECTED ACCEPT_SOURCE', () => {
        const session = {
            classes: [
                {
                    metadataName: 'Demo',
                    filePath: 'classes/Demo.cls',
                    mergeMode: 'METHOD',
                    conflictState: 'RESOLVED',
                    methodMerge: {
                        methods: [
                            {
                                methodKey: 'getGreeting()',
                                scopedMethodKey: 'Demo#getGreeting()',
                                status: 'RESOLVED'
                            }
                        ],
                        methodResolutions: [
                            {
                                methodKey: 'getGreeting()',
                                scopedMethodKey: 'Demo#getGreeting()',
                                strategy: 'ACCEPT_SOURCE'
                            }
                        ],
                        declarationResolutions: [],
                        nestedClassResolutions: []
                    }
                }
            ]
        };
        const request = { scope: 'CLASS', metadataName: 'Demo' };
        const finalPayload = {
            classes: [
                {
                    metadataName: 'Demo',
                    proposed: { cls: 'class Demo {}', clsExcerptMode: 'COMPLETE' },
                    sourceGitExcerpts: [{ excerpt: 'src', excerptMode: 'COMPLETE' }],
                    destinationGitExcerpts: [{ excerpt: 'dst', excerptMode: 'COMPLETE' }]
                }
            ]
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'APEX',
            session,
            request,
            finalPayload,
            scopeUnits: session.classes
        });

        assert.strictEqual(index.items.length, 1);
        assert.strictEqual(index.items[0].changeId, 'Demo:method:Demo#getGreeting()');
        assert.strictEqual(index.items[0].resolution.kind, RESOLUTION_KIND.USER_SELECTED);
        assert.strictEqual(index.items[0].resolution.selectedSide, 'SOURCE');
        assert.strictEqual(index.items[0].resolution.strategy, 'ACCEPT_SOURCE');
    });

    await run('Apex overloaded method identity uses scopedMethodKey', () => {
        const session = {
            classes: [
                {
                    metadataName: 'Outer',
                    filePath: 'classes/Outer.cls',
                    mergeMode: 'METHOD',
                    methodMerge: {
                        methods: [
                            {
                                methodKey: 'run()',
                                scopedMethodKey: 'Outer.Inner#run()',
                                declaringClassQualifiedName: 'Outer.Inner',
                                status: 'RESOLVED'
                            }
                        ],
                        methodResolutions: [
                            {
                                methodKey: 'run()',
                                scopedMethodKey: 'Outer.Inner#run()',
                                strategy: 'ACCEPT_TARGET'
                            }
                        ]
                    }
                }
            ]
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'APEX',
            session,
            request: { scope: 'CLASS', metadataName: 'Outer' },
            finalPayload: { classes: [{ metadataName: 'Outer', proposed: { cls: 'x' } }] },
            scopeUnits: session.classes
        });

        assert.strictEqual(index.items[0].changeId, 'Outer:method:Outer.Inner#run()');
        assert.strictEqual(index.items[0].resolution.selectedSide, 'DESTINATION');
    });

    await run('Apex automatic resolved method is not USER_SELECTED', () => {
        const session = {
            classes: [
                {
                    metadataName: 'Auto',
                    filePath: 'classes/Auto.cls',
                    mergeMode: 'METHOD',
                    methodMerge: {
                        methods: [
                            {
                                methodKey: 'go()',
                                scopedMethodKey: 'Auto#go()',
                                status: 'RESOLVED',
                                resolution: 'ACCEPT_SOURCE'
                            }
                        ],
                        methodResolutions: []
                    }
                }
            ]
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'APEX',
            session,
            request: { scope: 'CLASS', metadataName: 'Auto' },
            finalPayload: { classes: [{ metadataName: 'Auto' }] },
            scopeUnits: session.classes
        });

        assert.strictEqual(index.items[0].resolution.kind, RESOLUTION_KIND.AUTOMATIC);
    });

    await run('Apex FULL class produces class card without method fabrication', () => {
        const session = {
            classes: [
                {
                    metadataName: 'FullOnly',
                    filePath: 'classes/FullOnly.cls',
                    mergeMode: 'FULL',
                    conflictState: 'RESOLVED',
                    artifacts: {
                        cls: { content: 'public class FullOnly {}', conflict: false },
                        metaXml: { content: '<ApexClass/>', conflict: false }
                    },
                    threeWay: {
                        cls: { source: 'a', destination: 'b' }
                    }
                }
            ]
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'APEX',
            session,
            request: { scope: 'CLASS', metadataName: 'FullOnly' },
            finalPayload: {
                classes: [{ metadataName: 'FullOnly', proposed: { cls: 'public class FullOnly {}' } }]
            },
            scopeUnits: session.classes
        });

        assert.strictEqual(index.items.length, 1);
        assert.strictEqual(index.items[0].entityType, 'APEX_CLASS');
        assert.strictEqual(index.items[0].changeId, 'FullOnly:class');
        assert.ok(!index.items.some((entry) => entry.entityType === 'APEX_METHOD'));
    });

    await run('LWC FILE UNKNOWN when resolutionStrategy missing', () => {
        const bundle = {
            bundleIdentity: 'demo',
            metadataName: 'demo',
            preview: {
                files: [
                    {
                        relativePath: 'lwc/demo/demo.js',
                        fileType: 'JS',
                        changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        proposedAction: 'MODIFY'
                    }
                ]
            }
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'LWC',
            session: { bundles: [bundle] },
            request: {
                scope: 'FILE',
                bundleIdentity: 'demo',
                relativePath: 'lwc/demo/demo.js'
            },
            finalPayload: {
                fileAnalysis: {
                    source: { availability: 'PRESENT', excerpt: 's', excerptMode: 'COMPLETE' },
                    destination: { availability: 'PRESENT', excerpt: 'd', excerptMode: 'COMPLETE' },
                    proposed: { availability: 'PRESENT', excerpt: 'p', excerptMode: 'COMPLETE' }
                }
            }
        });

        assert.strictEqual(index.items.length, 1);
        assert.strictEqual(index.items[0].entityType, 'LWC_FILE');
        assert.strictEqual(index.items[0].changeId, 'demo:file:lwc/demo/demo.js');
        assert.strictEqual(index.items[0].resolution.kind, RESOLUTION_KIND.UNKNOWN);
        assert.strictEqual(index.items[0].resolution.selectedSide, null);
        assert.strictEqual(index.items[0].resolution.strategy, null);
        assert.deepStrictEqual(index.coverage, {
            totalEligibleItems: 1,
            includedItems: 1,
            omittedItems: 0
        });
    });

    await run('LWC unchanged file without strategy is not included', () => {
        const bundle = {
            bundleIdentity: 'demo',
            metadataName: 'demo',
            preview: {
                files: [
                    {
                        relativePath: 'lwc/demo/demo.css',
                        fileType: 'CSS',
                        changeClassification: CHANGE_CLASSIFICATION.UNCHANGED,
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        proposedAction: 'NO_CHANGE'
                    },
                    {
                        relativePath: 'lwc/demo/demo.js',
                        fileType: 'JS',
                        changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        proposedAction: 'MODIFY'
                    }
                ]
            }
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'LWC',
            session: { bundles: [bundle] },
            request: {
                scope: 'BUNDLE',
                bundleIdentity: 'demo'
            },
            finalPayload: {
                changedFileContexts: [
                    {
                        bundleIdentity: 'demo',
                        relativePath: 'lwc/demo/demo.js',
                        proposed: { availability: 'PRESENT', excerpt: 'p' }
                    }
                ]
            }
        });

        assert.strictEqual(index.items.length, 1);
        assert.strictEqual(index.items[0].relativePath, 'lwc/demo/demo.js');
        assert.ok(!index.items.some((entry) => entry.relativePath.includes('demo.css')));
    });

    await run('LWC FILE USER_SELECTED for SOURCE_BYTES', () => {
        const bundle = {
            bundleIdentity: 'demo',
            metadataName: 'demo',
            preview: {
                files: [
                    {
                        relativePath: 'lwc/demo/demo.html',
                        fileType: 'HTML',
                        changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        resolutionStrategy: 'SOURCE_BYTES',
                        proposedAction: 'MODIFY'
                    }
                ]
            }
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'LWC',
            session: { bundles: [bundle] },
            request: {
                scope: 'FILE',
                bundleIdentity: 'demo',
                relativePath: 'lwc/demo/demo.html'
            },
            finalPayload: {
                fileAnalysis: {
                    resolutionStrategy: 'SOURCE_BYTES',
                    source: { availability: 'PRESENT', excerpt: 's' },
                    destination: { availability: 'PRESENT', excerpt: 'd' },
                    proposed: { availability: 'PRESENT', excerpt: 'p' }
                }
            }
        });

        assert.strictEqual(index.items[0].resolution.kind, RESOLUTION_KIND.USER_SELECTED);
        assert.strictEqual(index.items[0].resolution.selectedSide, 'SOURCE');
    });

    await run('LWC JAVASCRIPT_METHOD_MERGE uses COMBINED file strategy', () => {
        const bundle = {
            bundleIdentity: 'demo',
            metadataName: 'demo',
            preview: {
                files: [
                    {
                        relativePath: 'lwc/demo/demo.js',
                        changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        resolutionStrategy: 'JAVASCRIPT_METHOD_MERGE',
                        proposedAction: 'MODIFY',
                        methodMergePreview: {
                            fullyResolved: true,
                            declarations: [
                                {
                                    declarationId: 'd1',
                                    name: 'handleClick',
                                    status: 'RESOLVED',
                                    selectedSide: 'SOURCE'
                                }
                            ]
                        }
                    }
                ]
            }
        };

        const index = buildProposedChangeIndex({
            mergeKind: 'LWC',
            session: { bundles: [bundle] },
            request: {
                scope: 'FILE',
                bundleIdentity: 'demo',
                relativePath: 'lwc/demo/demo.js'
            },
            finalPayload: {
                fileAnalysis: {
                    source: { availability: 'PRESENT', excerpt: 's' },
                    destination: { availability: 'PRESENT', excerpt: 'd' },
                    proposed: { availability: 'PRESENT', excerpt: 'p' }
                }
            }
        });

        const declaration = index.items.find((entry) =>
            entry.changeId.includes(':declaration:')
        );
        assert.ok(declaration);
        assert.strictEqual(declaration.resolution.kind, RESOLUTION_KIND.USER_SELECTED);
        assert.ok(!index.items.some((entry) => entry.entityType === 'LWC_FILE'));
    });

    await run('parse valid appendix and strip from summaryText', () => {
        const report = 'Executive Summary:\nHello world';
        const appendix = {
            narratives: [
                {
                    changeId: 'Demo:method:Demo#run()',
                    sourceBehavior: 'Source run',
                    destinationBehavior: 'Dest run',
                    mergedBehavior: 'Merged run',
                    businessImpact: 'Impact'
                }
            ]
        };
        const raw = `${report}\n\n${DELIMITER_START}\n${JSON.stringify(appendix)}\n${DELIMITER_END}`;
        const items = [
            {
                changeId: 'Demo:method:Demo#run()',
                entityType: 'APEX_METHOD',
                entityLabel: 'run()',
                groupId: 'Demo',
                groupLabel: 'Demo',
                relativePath: null,
                resolution: { kind: 'USER_SELECTED', selectedSide: 'SOURCE', strategy: 'ACCEPT_SOURCE' },
                evidence: {
                    source: EVIDENCE_STATE.AVAILABLE,
                    destination: EVIDENCE_STATE.AVAILABLE,
                    proposed: EVIDENCE_STATE.AVAILABLE
                }
            }
        ];
        Object.defineProperty(items, '_coverage', {
            value: { totalEligibleItems: 1, includedItems: 1, omittedItems: 0 }
        });

        const result = processProposedAiVisualizationResponse(raw, items);

        assert.strictEqual(result.summaryText, report);
        assert.ok(!result.summaryText.includes(DELIMITER_START));
        assert.strictEqual(result.changeVisualization.narrativeStatus, 'COMPLETE');
        assert.strictEqual(
            result.changeVisualization.items[0].narrative.mergedBehavior,
            'Merged run'
        );
    });

    await run('malformed appendix preserves valid report', () => {
        const report = 'Executive Summary:\nStill valid';
        const raw = `${report}\n\n${DELIMITER_START}\n{not-json\n${DELIMITER_END}`;
        const items = [
            {
                changeId: 'x:file:a',
                evidence: { source: 'AVAILABLE', destination: 'AVAILABLE', proposed: 'AVAILABLE' }
            }
        ];
        Object.defineProperty(items, '_coverage', {
            value: { totalEligibleItems: 1, includedItems: 1, omittedItems: 0 }
        });

        const result = processProposedAiVisualizationResponse(raw, items);

        assert.strictEqual(result.summaryText, report);
        assert.strictEqual(result.changeVisualization.narrativeStatus, 'SKIPPED');
    });

    await run('reject unknown and duplicate changeIds', () => {
        const allowed = new Set(['a']);
        const parsed = parseNarrativeAppendix(
            JSON.stringify({
                narratives: [
                    { changeId: 'a', mergedBehavior: 'ok' },
                    { changeId: 'b', mergedBehavior: 'bad' },
                    { changeId: 'a', mergedBehavior: 'dup' }
                ]
            }),
            allowed
        );

        assert.strictEqual(parsed.narrativesById.size, 1);
        assert.strictEqual(parsed.rejectedUnknownIds, 1);
        assert.strictEqual(parsed.rejectedDuplicates, 1);
    });

    await run('excessive narrative length rejected to null', () => {
        const allowed = new Set(['a']);
        const long = 'z'.repeat(MAX_NARRATIVE_FIELD_CHARS + 10);
        const parsed = parseNarrativeAppendix(
            JSON.stringify({
                narratives: [{ changeId: 'a', businessImpact: long }]
            }),
            allowed
        );

        assert.strictEqual(parsed.narrativesById.get('a').businessImpact, null);
    });

    await run('prose-only response unchanged', () => {
        const text = 'Executive Summary:\nNo appendix here';
        const split = splitAiResponse(text);
        assert.strictEqual(split.summaryText, text);
        assert.strictEqual(split.appendixPresent, false);
    });

    await run('item cap coverage counts omitted items', () => {
        const items = Array.from({ length: 20 }, (_, index) => ({
            changeId: `id-${index}`,
            _priority: index
        }));
        const capped = prioritizeAndCap(items, 16);
        assert.strictEqual(capped.included.length, 16);
        assert.strictEqual(capped.omitted, 4);
        assert.strictEqual(capped.totalEligible, 20);
    });

    await run('PROPOSED generateMergeAiSummary attaches changeVisualization', async () => {
        clearApexSessions();
        let aiCalls = 0;

        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            gitPins: { sourceHeadSha: 'a'.repeat(40), destinationHeadSha: 'b'.repeat(40) },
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
                                scopedMethodKey: 'Foo#run',
                                status: 'RESOLVED'
                            }
                        ],
                        methodResolutions: [{ methodKey: 'run', strategy: 'ACCEPT_SOURCE' }],
                        conflictCount: 0,
                        resolved: true,
                        compositionReady: true
                    },
                    artifacts: {
                        cls: { content: 'public class Foo { void run(){} }', conflict: false },
                        metaXml: { content: '<ApexClass/>', conflict: false }
                    }
                }
            ]
        });

        const appendix = {
            narratives: [
                {
                    changeId: 'Foo:method:Foo#run',
                    sourceBehavior: 'Src',
                    destinationBehavior: 'Dst',
                    mergedBehavior: 'Mrg',
                    businessImpact: 'Imp'
                }
            ]
        };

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
                generateText: async () => {
                    aiCalls += 1;
                    return {
                        text: `Executive Summary:\nProposed summary\n\n${DELIMITER_START}\n${JSON.stringify(
                            appendix
                        )}\n${DELIMITER_END}`,
                        provider: 'gemini'
                    };
                },
                readApexPublishedFileBytes: async () => null
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(aiCalls, 1);
        assert.strictEqual(result.mergeAiSummary.analysisTarget, 'PROPOSED');
        assert.ok(result.mergeAiSummary.contentFingerprint);
        assert.ok(result.mergeAiSummary.changeVisualization);
        assert.ok(!result.mergeAiSummary.summaryText.includes(DELIMITER_START));
        assert.ok(result.mergeAiSummary.summaryText.includes('Executive Summary:'));
        assert.strictEqual(result.mergeAiSummary.changeVisualization.items.length, 1);
        assert.strictEqual(
            result.mergeAiSummary.changeVisualization.items[0].resolution.kind,
            'USER_SELECTED'
        );
        assert.strictEqual(result.mergeAiSummary.changeVisualization.items[0].resolution.strategy, 'ACCEPT_SOURCE');
    });

    await run('PUBLISH summary has no changeVisualization', async () => {
        clearApexSessions();

        const session = createApexSession({
            ...authBody(),
            ownerVerifiedOrgId: '00DTESTORG',
            publish: {
                publishState: 'PUBLISHED',
                publishedCommitSha: 'c'.repeat(40),
                publishedClasses: [{ metadataName: 'Foo', filePath: 'classes/Foo.cls' }]
            },
            classes: [
                {
                    metadataName: 'Foo',
                    filePath: 'classes/Foo.cls',
                    metaXmlPath: 'classes/Foo.cls-meta.xml',
                    mergeMode: 'FULL',
                    conflictState: 'RESOLVED',
                    artifacts: {
                        cls: { content: 'public class Foo {}', conflict: false },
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
                metadataName: 'Foo',
                sessionId: session.mergeSessionId,
                commitSha: 'c'.repeat(40)
            },
            {
                generateText: async () => ({
                    text: 'Executive Summary:\nPublished',
                    provider: 'openai'
                }),
                readApexPublishedFileBytes: async () =>
                    Buffer.from('public class Foo {}')
            }
        );

        assert.strictEqual(result.success, true);
        assert.strictEqual(result.mergeAiSummary.analysisTarget, 'PUBLISH');
        assert.strictEqual(result.mergeAiSummary.changeVisualization, undefined);

        const publishPrompt = buildMergeAiPrompt({
            analysisTarget: 'PUBLISH',
            mergeKind: 'APEX',
            scope: 'CLASS',
            units: []
        });
        assert.ok(publishPrompt.includes('What Changed After The Merge:'));
        assert.ok(!publishPrompt.includes(DELIMITER_START));
    });

    await run('PROPOSED prompt includes visualization when budget allows', () => {
        const prompt = buildMergeAiPrompt({
            analysisTarget: ANALYSIS_TARGET.PROPOSED,
            mergeKind: 'APEX',
            scope: 'CLASS',
            classes: [{ metadataName: 'Tiny', proposed: { cls: '{}' } }],
            changeVisualizationIndex: [
                {
                    changeId: 'Tiny:method:Tiny#run',
                    entityLabel: 'run',
                    entityType: 'APEX_METHOD',
                    evidence: { source: 'AVAILABLE', destination: 'AVAILABLE', proposed: 'AVAILABLE' }
                }
            ]
        });

        assert.ok(prompt.includes('changeVisualizationIndex'));
        assert.ok(prompt.includes(DELIMITER_START));
        assert.ok(prompt.length <= MAX_PROMPT_CHARS);
    });

    resetApexOrg();
    resetLwcOrg();

    console.log('mergeAiSummary.changeVisualization.test.js: all tests passed');
})().catch((error) => {
    console.error(error);
    process.exit(1);
});