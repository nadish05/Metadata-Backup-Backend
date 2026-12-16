'use strict';

const assert = require('assert');
const path = require('path');

const MODULE_PATHS = [
    '../apexMerge/apexMergeGitShell.util.js',
    '../lwcMerge/lwcMergeGitSubprocess.util.js',
    '../lwcMerge/lwcMergePublishAuth.util.js',
    '../apexMerge/apexMergeGit.service.js',
    '../apexMerge/apexMergeGitMutationCoordination.util.js',
    '../lwcMerge/lwcMergeGitMutationCoordination.util.js'
].map((relativePath) => path.join(__dirname, relativePath));

function clearModuleCaches() {
    for (const absolutePath of MODULE_PATHS) {
        delete require.cache[absolutePath];
    }
}

function loadInOrder(basenameOrder) {
    clearModuleCaches();

    const byBasename = Object.fromEntries(
        MODULE_PATHS.map((absolutePath) => [path.basename(absolutePath), absolutePath])
    );

    return basenameOrder.map((basename) => require(byBasename[basename]));
}

function expectExports(modulesByName) {
    assert.strictEqual(typeof modulesByName['apexMergeGitShell.util.js'].shellQuote, 'function');
    assert.strictEqual(
        typeof modulesByName['lwcMergePublishAuth.util.js'].isDisposableGitAuthorizationActive,
        'function'
    );
    assert.strictEqual(
        typeof modulesByName['lwcMergePublishAuth.util.js'].getDisposableAuthorizationSnapshot,
        'function'
    );
    assert.strictEqual(typeof modulesByName['apexMergeGit.service.js'].shellQuote, 'function');
    assert.strictEqual(
        typeof modulesByName['apexMergeGit.service.js'].withApexMergeRepository,
        'function'
    );
    assert.strictEqual(
        typeof modulesByName['apexMergeGitMutationCoordination.util.js']
            .withApexGitMutationCoordination,
        'function'
    );
}

let pass = 0;
let fail = 0;

function run(name, fn) {
    try {
        fn();
        pass += 1;
        console.log(`PASS: ${name}`);
    } catch (error) {
        fail += 1;
        console.error(`FAIL: ${name}`);
        console.error(error);
        process.exitCode = 1;
    }
}

run('exports initialize when Apex Git loads before publish auth', () => {
    const loaded = loadInOrder([
        'apexMergeGitShell.util.js',
        'lwcMergeGitSubprocess.util.js',
        'apexMergeGit.service.js',
        'lwcMergePublishAuth.util.js',
        'lwcMergeGitMutationCoordination.util.js',
        'apexMergeGitMutationCoordination.util.js'
    ]);
    const modulesByName = Object.fromEntries(
        [
            'apexMergeGitShell.util.js',
            'lwcMergeGitSubprocess.util.js',
            'apexMergeGit.service.js',
            'lwcMergePublishAuth.util.js',
            'lwcMergeGitMutationCoordination.util.js',
            'apexMergeGitMutationCoordination.util.js'
        ].map((basename, index) => [basename, loaded[index]])
    );
    expectExports(modulesByName);
});

run('exports initialize when publish auth loads before Apex Git', () => {
    const loaded = loadInOrder([
        'apexMergeGitShell.util.js',
        'lwcMergeGitSubprocess.util.js',
        'lwcMergePublishAuth.util.js',
        'apexMergeGit.service.js',
        'lwcMergeGitMutationCoordination.util.js',
        'apexMergeGitMutationCoordination.util.js'
    ]);
    const modulesByName = Object.fromEntries(
        [
            'apexMergeGitShell.util.js',
            'lwcMergeGitSubprocess.util.js',
            'lwcMergePublishAuth.util.js',
            'apexMergeGit.service.js',
            'lwcMergeGitMutationCoordination.util.js',
            'apexMergeGitMutationCoordination.util.js'
        ].map((basename, index) => [basename, loaded[index]])
    );
    expectExports(modulesByName);
});

console.log(`Apex Git module init tests: ${pass} passed, ${fail} failed`);