'use strict';

const path = require('path');
const os = require('os');
const {
    registerDisposableRepositoryWriteAuthorization,
    resetDisposableRepositoryWriteAuthorization,
    isPathInsideRoot,
    resolveEffectivePushDestinationPath
} = require('./lwcMergePublishAuth.util');

function bindDisposablePublishFixture(fixtureRoot) {
    const resolvedRoot = path.resolve(fixtureRoot);
    const tmpRoot = path.resolve(os.tmpdir());

    if (!isPathInsideRoot(tmpRoot, resolvedRoot)) {
        throw new Error(
            'Disposable publish authorization requires a fixture root under the OS temp directory.'
        );
    }

    registerDisposableRepositoryWriteAuthorization({
        fixtureRoot: resolvedRoot
    });
}

function clearDisposablePublishFixture() {
    resetDisposableRepositoryWriteAuthorization();
}

function resolveOriginRemotePath(repoPath) {
    return resolveEffectivePushDestinationPath(repoPath);
}

module.exports = {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture,
    isPathInsideRoot,
    resolveOriginRemotePath
};