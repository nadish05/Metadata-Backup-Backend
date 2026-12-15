'use strict';

const assert = require('assert');
const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');
const { computeLwcFileStatistics } = require('./mergeAiSummary.lwcFacts');

function file(overrides) {
    return {
        changeClassification: CHANGE_CLASSIFICATION.UNCHANGED,
        resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
        proposedAction: 'NO_CHANGE',
        ...overrides
    };
}

let pass = 0;
let fail = 0;

async function run(name, fn) {
    try {
        await fn();
        pass += 1;
        console.log(`PASS: ${name}`);
    } catch (error) {
        fail += 1;
        console.error(`FAIL: ${name}`);
        console.error(error);
        process.exitCode = 1;
    }
}

async function main() {
    await run('unchanged files are not resolved conflicts', async () => {
        const stats = computeLwcFileStatistics([
            file({ relativePath: 'a.js' }),
            file({ relativePath: 'b.js' })
        ]);
        assert.strictEqual(stats.unchangedFileCount, 2);
        assert.strictEqual(stats.resolvedConflictCount, 0);
        assert.strictEqual(stats.unresolvedConflictCount, 0);
    });

    await run('UNRESOLVED_CONFLICT is not counted as resolved', async () => {
        const stats = computeLwcFileStatistics([
            file({
                changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                resolutionStatus: RESOLUTION_STATUS.UNRESOLVED_CONFLICT
            })
        ]);
        assert.strictEqual(stats.unresolvedConflictCount, 1);
        assert.strictEqual(stats.resolvedConflictCount, 0);
    });

    await run('true conflict evidence counts when resolved', async () => {
        const stats = computeLwcFileStatistics([
            file({
                changeClassification: CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY,
                resolutionStatus: RESOLUTION_STATUS.AUTO_RESOLVED,
                proposedAction: 'MODIFY'
            })
        ]);
        assert.strictEqual(stats.resolvedConflictCount, 1);
        assert.strictEqual(stats.autoResolvedFileCount, 0);
    });

    console.log(`merge AI summary lwcFacts tests: ${pass} passed, ${fail} failed`);
}

main();