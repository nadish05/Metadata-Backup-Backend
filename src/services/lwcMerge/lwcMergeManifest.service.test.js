'use strict';

const assert = require('assert');
const { computeManifestDigest, stableSerialize } = require('./lwcMergeManifest.service');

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

runTest('manifest digest is deterministic for key order', () => {
    const bodyA = {
        schemaVersion: 1,
        bundles: [{ metadataName: 'a', files: [] }],
        gitPins: { sourceHeadSha: 'a'.repeat(40) }
    };

    const bodyB = {
        gitPins: { sourceHeadSha: 'a'.repeat(40) },
        bundles: [{ files: [], metadataName: 'a' }],
        schemaVersion: 1
    };

    assert.strictEqual(
        computeManifestDigest(bodyA),
        computeManifestDigest(bodyB)
    );
    assert.ok(stableSerialize(bodyA).includes('schemaVersion'));
});

console.log(`\nLWC manifest tests: ${passCount} passed, ${failCount} failed`);