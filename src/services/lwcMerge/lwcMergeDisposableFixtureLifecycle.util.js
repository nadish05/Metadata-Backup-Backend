'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isPathInsideRoot } = require('./lwcMergePublishAuth.util');

function assertOwnedDisposableFixtureRoot(fixtureRoot) {
    const resolvedRoot = path.resolve(String(fixtureRoot || '').trim());
    const tmpRoot = path.resolve(os.tmpdir());

    if (!resolvedRoot || !isPathInsideRoot(tmpRoot, resolvedRoot)) {
        throw new Error(
            'Disposable fixture cleanup rejected path outside OS temp directory.'
        );
    }

    if (resolvedRoot === tmpRoot || resolvedRoot === path.parse(resolvedRoot).root) {
        throw new Error(
            'Disposable fixture cleanup rejected overly broad directory target.'
        );
    }

    let canonicalRoot = resolvedRoot;

    try {
        canonicalRoot = fs.realpathSync.native(resolvedRoot);
    } catch {
        canonicalRoot = resolvedRoot;
    }

    if (!isPathInsideRoot(tmpRoot, canonicalRoot)) {
        throw new Error(
            'Disposable fixture cleanup rejected canonical path outside OS temp directory.'
        );
    }

    return canonicalRoot;
}

async function removeOwnedDisposableFixtureRoot(fixtureRoot) {
    const ownedRoot = assertOwnedDisposableFixtureRoot(fixtureRoot);

    try {
        await fs.promises.rm(ownedRoot, { recursive: true, force: true });
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return true;
        }

        throw error;
    }
}

module.exports = {
    assertOwnedDisposableFixtureRoot,
    removeOwnedDisposableFixtureRoot
};