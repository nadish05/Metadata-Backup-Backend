'use strict';

const assert = require('assert');
const {
    computeSessionReadiness,
    approvalFingerprint
} = require('./lwcMergeResolution.service');
const { RESOLUTION_STATUS } = require('./lwcMergeFile.service');
const { DECLARATION_STATUS } = require('./lwcMergeJavaScriptMethod.service');

let passCount = 0;
let failCount = 0;

function runTest(name, fn) {
    try {
        fn();
        passCount += 1;
        console.log(`PASS: ${name}`);
    } catch (error) {
        failCount += 1;
        console.error(`FAIL: ${name}`);
        console.error(error);
        process.exitCode = 1;
    }
}

runTest('readiness detects unresolved and approval requirements', () => {
    const bundles = [
        {
            bundleIdentity: 'bundle::dir',
            inventory: {
                files: [
                    {
                        relativePath: 'dir/a.js'
                    }
                ]
            },
            preview: {
                files: [
                    {
                        relativePath: 'dir/a.js',
                        resolutionStatus: RESOLUTION_STATUS.UNRESOLVED_CONFLICT,
                        requiresScopeApproval: true
                    }
                ],
                summary: {}
            },
            scopeApprovals: [],
            deletionApprovals: []
        }
    ];

    const { readyToSeal, requirements } = computeSessionReadiness(bundles, 'preview-1');

    assert.strictEqual(readyToSeal, false);
    assert.strictEqual(requirements.unresolvedFiles, 1);
    assert.strictEqual(requirements.missingScopeApprovals, 1);
});

runTest('resolved declaration deletions still require approval', () => {
    const bundles = [
        {
            bundleIdentity: 'bundle::dir',
            inventory: {
                files: [{ relativePath: 'dir/customerDashboard.js' }]
            },
            preview: {
                files: [
                    {
                        relativePath: 'dir/customerDashboard.js',
                        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                        requiresScopeApproval: false,
                        result: { sha256: 'composed-sha' },
                        methodMergePreview: {
                            declarations: [
                                {
                                    declarationId:
                                        'class:CustomerDashboard:instance:method:loadCustomers',
                                    status: DECLARATION_STATUS.RESOLVED,
                                    included: false,
                                    requiresDeletionApproval: true,
                                    kind: 'METHOD'
                                }
                            ]
                        }
                    }
                ],
                summary: {}
            },
            scopeApprovals: [],
            deletionApprovals: []
        }
    ];

    const { readyToSeal, requirements } = computeSessionReadiness(bundles, 'preview-1');

    assert.strictEqual(readyToSeal, false);
    assert.strictEqual(requirements.missingDeletionApprovals, 1);
});

runTest('approval fingerprint changes when artifact hash changes', () => {
    const first = approvalFingerprint('bundle', 'dir/a.js', 3, 'aaa');
    const second = approvalFingerprint('bundle', 'dir/a.js', 3, 'bbb');

    assert.notStrictEqual(first, second);
});

console.log(`\nLWC resolution tests: ${passCount} passed, ${failCount} failed`);