'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile, execFileSync } = require('child_process');

const execFileAsync = util.promisify(execFile);

const {
    APPROVED_LWC_MERGE_REPOSITORY_URL,
    getApprovedLwcMergeRepositoryCanonical,
    assertLwcRepositoryWriteAuthorized,
    assertLwcPushDestinationAuthorized,
    assertApprovedRepositoryUrlForProductionAccess,
    canonicalizeGitHubRepositoryUrl,
    buildAuthorizedSourceBranchPushCommand,
    executeAuthorizedSourceBranchPush,
    resetDisposableRepositoryWriteAuthorization
} = require('./lwcMergePublishAuth.util');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('./lwcMergePublishTestHarness');
const { LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

let passCount = 0;
let failCount = 0;
const REGISTERED_TEST_COUNT = 33;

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

async function git(cwd, args) {
    await execFileAsync('git', ['-C', cwd, ...args], {
        maxBuffer: 10 * 1024 * 1024
    });
}

function gitSync(cwd, args) {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

const REF_SNAPSHOT_FORMAT = '%(refname) %(objectname)';

/**
 * Deterministic ref snapshot for disposable bare repos. Unlike show-ref, an empty
 * valid repository returns an empty snapshot without a nonzero exit status.
 */
function snapshotRepositoryRefs(repoPath) {
    if (!repoPath) {
        throw new Error('Repository path is required for reference snapshot.');
    }

    if (!fs.existsSync(repoPath)) {
        throw new Error(
            `Repository path does not exist for reference snapshot: ${repoPath}`
        );
    }

    const output = execFileSync(
        'git',
        [
            '-C',
            repoPath,
            'for-each-ref',
            '--sort=refname',
            '--format',
            REF_SNAPSHOT_FORMAT
        ],
        { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }
    );

    return String(output || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
}

function expectPublishNotAuthorized(fn) {
    let thrown = null;

    try {
        fn();
    } catch (error) {
        thrown = error;
    }

    assert(thrown, 'Expected PUBLISH_NOT_AUTHORIZED error');
    assert.strictEqual(thrown.code, LWC_MERGE_ERROR.PUBLISH_NOT_AUTHORIZED);
}

async function createBareAndCloneFixture(label = 'auth') {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), `lwc-auth-fixture-${label}-`)
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 10 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 10 * 1024 * 1024
    });
    await git(clonePath, ['config', 'user.email', 'auth-test@local']);
    await git(clonePath, ['config', 'user.name', 'LWC Auth Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);

    return { fixtureRoot, barePath, clonePath };
}

async function cleanupFixture(fixtureRoot) {
    clearDisposablePublishFixture();
    await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
}

async function main() {
    resetDisposableRepositoryWriteAuthorization();

    await runTest(
        'registered clone and bare remote authorize repository and push destination',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('ok');
            try {
                bindDisposablePublishFixture(fixtureRoot);
                assertLwcRepositoryWriteAuthorized({ repoPath: clonePath });
                const bare = assertLwcPushDestinationAuthorized(clonePath);
                assert.strictEqual(
                    fs.realpathSync.native(bare),
                    fs.realpathSync.native(barePath)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest('unregistered repository is rejected', async () => {
        const { fixtureRoot, clonePath } = await createBareAndCloneFixture(
            'unreg'
        );
        try {
            expectPublishNotAuthorized(() =>
                assertLwcRepositoryWriteAuthorized({ repoPath: clonePath })
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest('repository outside fixture root is rejected', async () => {
        const { fixtureRoot, clonePath } = await createBareAndCloneFixture(
            'outside-repo'
        );
        const outsider = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-auth-outsider-clone-')
        );
        try {
            bindDisposablePublishFixture(fixtureRoot);
            expectPublishNotAuthorized(() =>
                assertLwcRepositoryWriteAuthorized({ repoPath: outsider })
            );
        } finally {
            await cleanupFixture(fixtureRoot);
            await fs.promises.rm(outsider, { recursive: true, force: true });
        }
    });

    await runTest('fetch origin outside fixture root is rejected', async () => {
        const { fixtureRoot, clonePath } = await createBareAndCloneFixture(
            'origin-out'
        );
        const outsideBare = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-auth-outside-bare-')
        );
        await execFileAsync('git', ['init', '--bare', outsideBare], {
            maxBuffer: 10 * 1024 * 1024
        });
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, [
                'remote',
                'set-url',
                'origin',
                outsideBare
            ]);
            expectPublishNotAuthorized(() =>
                assertLwcRepositoryWriteAuthorized({ repoPath: clonePath })
            );
        } finally {
            await cleanupFixture(fixtureRoot);
            await fs.promises.rm(outsideBare, { recursive: true, force: true });
        }
    });

    await runTest('effective pushurl outside fixture root is rejected', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('push-out');
        const outsideBare = await fs.promises.mkdtemp(
            path.join(os.tmpdir(), 'lwc-auth-pushurl-out-')
        );
        await execFileAsync('git', ['init', '--bare', outsideBare], {
            maxBuffer: 10 * 1024 * 1024
        });
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, [
                'config',
                'remote.origin.pushurl',
                outsideBare
            ]);
            await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
            assert.strictEqual(snapshotRepositoryRefs(outsideBare), '');
        } finally {
            await cleanupFixture(fixtureRoot);
            await fs.promises.rm(outsideBare, { recursive: true, force: true });
        }
    });

    await runTest('network pushurl is rejected without network access', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('net');
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, [
                'config',
                'remote.origin.pushurl',
                'https://example.invalid/lwc-auth-test.git'
            ]);
            await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest('multiple push URLs are rejected', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('multi');
        const secondBare = path.join(fixtureRoot, 'second.git');
        await execFileAsync('git', ['init', '--bare', secondBare], {
            maxBuffer: 10 * 1024 * 1024
        });
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
            await git(clonePath, [
                'config',
                '--add',
                'remote.origin.pushurl',
                barePath
            ]);
            await git(clonePath, [
                'config',
                '--add',
                'remote.origin.pushurl',
                secondBare
            ]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest('local URL rewrite redirect is rejected', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('rewrite');
        const redirectBare = path.join(fixtureRoot, 'redirect.git');
        await execFileAsync('git', ['init', '--bare', redirectBare], {
            maxBuffer: 10 * 1024 * 1024
        });
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
            await git(clonePath, [
                'config',
                `url.${redirectBare}.insteadOf`,
                barePath
            ]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest(
        'configuration change after registration is detected before push',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('cfg');
            const altBare = path.join(fixtureRoot, 'alt.git');
            await execFileAsync('git', ['init', '--bare', altBare], {
                maxBuffer: 10 * 1024 * 1024
            });
            try {
                bindDisposablePublishFixture(fixtureRoot);
                assertLwcPushDestinationAuthorized(clonePath);
                await git(clonePath, [
                    'config',
                    'remote.origin.pushurl',
                    altBare
                ]);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest('revoked fixture registration is rejected before push', async () => {
        const { fixtureRoot, clonePath } = await createBareAndCloneFixture(
            'revoke'
        );
        try {
            bindDisposablePublishFixture(fixtureRoot);
            assertLwcPushDestinationAuthorized(clonePath);
            clearDisposablePublishFixture();
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest('non-bare remote is rejected', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('nonbare');
        const nonBareWorktree = path.join(fixtureRoot, 'non-bare-worktree');
        await execFileAsync('git', ['clone', barePath, nonBareWorktree], {
            maxBuffer: 10 * 1024 * 1024
        });
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, [
                'config',
                'remote.origin.pushurl',
                nonBareWorktree
            ]);
            await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest(
        'symlink or junction escaping authorized fixture is rejected where supported',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('symlink');
            const outsideBare = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-auth-symlink-target-')
            );
            await execFileAsync('git', ['init', '--bare', outsideBare], {
            maxBuffer: 10 * 1024 * 1024
        });
            const linkPath = path.join(fixtureRoot, 'escape-link');

            try {
                await fs.promises.symlink(outsideBare, linkPath, 'junction');
            } catch (error) {
                console.log(
                    `SKIP (documented): symlink/junction test unavailable (${error.message})`
                );
                await cleanupFixture(fixtureRoot);
                await fs.promises.rm(outsideBare, {
                    recursive: true,
                    force: true
                });
                return;
            }

            try {
                bindDisposablePublishFixture(fixtureRoot);
                await git(clonePath, [
                    'remote',
                    'set-url',
                    'origin',
                    linkPath
                ]);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
                await fs.promises.rm(outsideBare, {
                    recursive: true,
                    force: true
                });
            }
        }
    );

    await runTest('publication push uses verified authorized destination', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('pub-push');
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, ['checkout', '-b', 'source']);
            await fs.promises.writeFile(
                path.join(clonePath, 'publish.txt'),
                'authorized-push'
            );
            await git(clonePath, ['add', 'publish.txt']);
            await git(clonePath, ['commit', '-m', 'auth publication push']);

            const command = buildAuthorizedSourceBranchPushCommand(
                clonePath,
                'source'
            );
            const resolvedBare = fs.realpathSync.native(barePath);
            assert(
                command.includes(resolvedBare) ||
                    command.includes(resolvedBare.replace(/\\/g, '/')),
                'Push command must bind to registered bare remote path'
            );

            await executeAuthorizedSourceBranchPush(clonePath, 'source');
            const bareHead = gitSync(barePath, [
                'rev-parse',
                'refs/heads/source'
            ]).trim();
            assert.strictEqual(bareHead.length, 40);
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest('revert push uses verified authorized destination', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('rev-push');
        try {
            bindDisposablePublishFixture(fixtureRoot);
            await git(clonePath, ['checkout', '-b', 'source']);
            await fs.promises.writeFile(
                path.join(clonePath, 'revert.txt'),
                'v1'
            );
            await git(clonePath, ['add', 'revert.txt']);
            await git(clonePath, ['commit', '-m', 'v1']);
            const first = gitSync(clonePath, ['rev-parse', 'HEAD']).trim();
            await executeAuthorizedSourceBranchPush(clonePath, 'source');

            await fs.promises.writeFile(
                path.join(clonePath, 'revert.txt'),
                'v2'
            );
            await git(clonePath, ['commit', '-am', 'v2']);
            await git(clonePath, ['reset', '--hard', first]);

            const command = buildAuthorizedSourceBranchPushCommand(
                clonePath,
                'source'
            );
            const resolvedBareRevert = fs.realpathSync.native(barePath);
            assert(
                command.includes(resolvedBareRevert) ||
                    command.includes(resolvedBareRevert.replace(/\\/g, '/')),
                'Revert push command must bind to registered bare remote path'
            );
            await executeAuthorizedSourceBranchPush(clonePath, 'source');

            const bareHead = gitSync(barePath, [
                'rev-parse',
                'refs/heads/source'
            ]).trim();
            assert.strictEqual(bareHead, first);
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest(
        'isolated global configuration URL rewrite is rejected',
        async () => {
            const { fixtureRoot, clonePath } =
                await createBareAndCloneFixture('global-rewrite');
            const isolatedConfigPath = path.join(
                fixtureRoot,
                '.disposable-git-global.config'
            );

            try {
                bindDisposablePublishFixture(fixtureRoot);
                await fs.promises.appendFile(
                    isolatedConfigPath,
                    `[url "https://example.invalid/redirect.git"]\n\tinsteadOf = ${path
                        .join(fixtureRoot, 'remote.git')
                        .replace(/\\/g, '/')}\n`
                );
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest('included local configuration URL rewrite is rejected', async () => {
        const { fixtureRoot, barePath, clonePath } =
            await createBareAndCloneFixture('include-rewrite');
        const includePath = path.join(fixtureRoot, 'rewrite.config');

        try {
            bindDisposablePublishFixture(fixtureRoot);
            await fs.promises.writeFile(
                includePath,
                `[url "https://example.invalid/include.git"]\n\tinsteadOf = ${barePath.replace(
                    /\\/g,
                    '/'
                )}\n`
            );
            await git(clonePath, [
                'config',
                '--local',
                'include.path',
                includePath
            ]);
            expectPublishNotAuthorized(() =>
                assertLwcPushDestinationAuthorized(clonePath)
            );
        } finally {
            await cleanupFixture(fixtureRoot);
        }
    });

    await runTest(
        'process-level GIT_CONFIG overrides do not redirect authorized push',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('proc-config');
            const rogueBare = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-auth-rogue-bare-')
            );

            await execFileAsync('git', ['init', '--bare', rogueBare], {
                maxBuffer: 10 * 1024 * 1024
            });
            const rogueRefsBefore = snapshotRepositoryRefs(rogueBare);

            const previousConfigCount = process.env.GIT_CONFIG_COUNT;
            const previousConfigKey = process.env.GIT_CONFIG_KEY_0;
            const previousConfigValue = process.env.GIT_CONFIG_VALUE_0;

            try {
                bindDisposablePublishFixture(fixtureRoot);
                assertLwcPushDestinationAuthorized(clonePath);
                await git(clonePath, ['checkout', '-b', 'source']);
                await fs.promises.writeFile(
                    path.join(clonePath, 'proc.txt'),
                    'proc'
                );
                await git(clonePath, ['add', 'proc.txt']);
                await git(clonePath, ['commit', '-m', 'proc']);

                process.env.GIT_CONFIG_COUNT = '1';
                process.env.GIT_CONFIG_KEY_0 = `url.${rogueBare}.insteadOf`;
                process.env.GIT_CONFIG_VALUE_0 = barePath;

                await executeAuthorizedSourceBranchPush(clonePath, 'source');

                assert.strictEqual(
                    snapshotRepositoryRefs(rogueBare),
                    rogueRefsBefore
                );
                const bareHead = gitSync(barePath, [
                    'rev-parse',
                    'refs/heads/source'
                ]).trim();
                assert.strictEqual(bareHead.length, 40);
            } finally {
                if (previousConfigCount === undefined) {
                    delete process.env.GIT_CONFIG_COUNT;
                } else {
                    process.env.GIT_CONFIG_COUNT = previousConfigCount;
                }
                if (previousConfigKey === undefined) {
                    delete process.env.GIT_CONFIG_KEY_0;
                } else {
                    process.env.GIT_CONFIG_KEY_0 = previousConfigKey;
                }
                if (previousConfigValue === undefined) {
                    delete process.env.GIT_CONFIG_VALUE_0;
                } else {
                    process.env.GIT_CONFIG_VALUE_0 = previousConfigValue;
                }
                await cleanupFixture(fixtureRoot);
                await fs.promises.rm(rogueBare, {
                    recursive: true,
                    force: true
                });
            }
        }
    );

    await runTest(
        'missing local remote.origin.url fails closed before authorization',
        async () => {
            const { fixtureRoot, clonePath } =
                await createBareAndCloneFixture('missing-url');
            try {
                bindDisposablePublishFixture(fixtureRoot);
                await git(clonePath, ['remote', 'remove', 'origin']);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest(
        'local fetch and push destinations must match registered bare remote',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('fetch-push-drift');
            const altBare = path.join(fixtureRoot, 'alt-bare.git');

            await execFileAsync('git', ['init', '--bare', altBare], {
                maxBuffer: 10 * 1024 * 1024
            });
            const altBareRefsBefore = snapshotRepositoryRefs(altBare);

            try {
                bindDisposablePublishFixture(fixtureRoot);
                await git(clonePath, ['remote', 'set-url', 'origin', barePath]);
                await git(clonePath, [
                    'config',
                    'remote.origin.pushurl',
                    altBare
                ]);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
                assert.strictEqual(
                    snapshotRepositoryRefs(altBare),
                    altBareRefsBefore
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest(
        'different repository inside the same fixture cannot inherit authorization',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('same-fixture');
            const secondClone = path.join(fixtureRoot, 'clone-two');

            await execFileAsync('git', ['clone', barePath, secondClone], {
                maxBuffer: 10 * 1024 * 1024
            });

            try {
                bindDisposablePublishFixture(fixtureRoot);
                assertLwcPushDestinationAuthorized(clonePath);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(secondClone)
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest(
        'registered origin remote URL cannot be redefined after registration',
        async () => {
            const { fixtureRoot, barePath, clonePath } =
                await createBareAndCloneFixture('origin-redef');
            const altBare = path.join(fixtureRoot, 'redef.git');

            await execFileAsync('git', ['init', '--bare', altBare], {
                maxBuffer: 10 * 1024 * 1024
            });
            const replacementBareRefsBefore = snapshotRepositoryRefs(altBare);

            try {
                bindDisposablePublishFixture(fixtureRoot);
                assertLwcPushDestinationAuthorized(clonePath);
                await git(clonePath, ['remote', 'set-url', 'origin', altBare]);
                expectPublishNotAuthorized(() =>
                    assertLwcPushDestinationAuthorized(clonePath)
                );
                assert.strictEqual(
                    snapshotRepositoryRefs(altBare),
                    replacementBareRefsBefore
                );
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    await runTest(
        'authorized local push works with bare remote paths containing spaces',
        async () => {
            const fixtureRoot = await fs.promises.mkdtemp(
                path.join(os.tmpdir(), 'lwc-auth-space-fixture-')
            );
            const barePath = path.join(fixtureRoot, 'remote with spaces.git');
            const clonePath = path.join(fixtureRoot, 'clone');

            await execFileAsync('git', ['init', '--bare', barePath], {
                maxBuffer: 10 * 1024 * 1024
            });
            await execFileAsync('git', ['clone', barePath, clonePath], {
                maxBuffer: 10 * 1024 * 1024
            });
            await git(clonePath, ['config', 'user.email', 'space@test']);
            await git(clonePath, ['config', 'user.name', 'Space Test']);

            try {
                bindDisposablePublishFixture(fixtureRoot);
                await git(clonePath, ['checkout', '-b', 'source']);
                await fs.promises.writeFile(
                    path.join(clonePath, 'space.txt'),
                    'space-path'
                );
                await git(clonePath, ['add', 'space.txt']);
                await git(clonePath, ['commit', '-m', 'space path push']);
                await executeAuthorizedSourceBranchPush(clonePath, 'source');
                const bareHead = gitSync(barePath, [
                    'rev-parse',
                    'refs/heads/source'
                ]).trim();
                assert.strictEqual(bareHead.length, 40);
            } finally {
                await cleanupFixture(fixtureRoot);
            }
        }
    );

    function withDummyGithubToken(fn) {
        const previous = process.env.GITHUB_TOKEN;
        const hadToken = Object.prototype.hasOwnProperty.call(
            process.env,
            'GITHUB_TOKEN'
        );

        process.env.GITHUB_TOKEN = 'auth_test_dummy_not_a_real_token';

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

    function approvedProductionSession(overrides = {}) {
        return {
            repoUrl: APPROVED_LWC_MERGE_REPOSITORY_URL,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            ...overrides
        };
    }

    await runTest(
        'production: approved canonical repository is accepted',
        () => {
            assert.doesNotThrow(() =>
                assertApprovedRepositoryUrlForProductionAccess(
                    APPROVED_LWC_MERGE_REPOSITORY_URL
                )
            );
            assert.strictEqual(
                canonicalizeGitHubRepositoryUrl(APPROVED_LWC_MERGE_REPOSITORY_URL),
                getApprovedLwcMergeRepositoryCanonical()
            );
        }
    );

    await runTest('production: HTTPS URL with .git suffix normalizes', () => {
        const canonical = canonicalizeGitHubRepositoryUrl(
            `${APPROVED_LWC_MERGE_REPOSITORY_URL}`
        );
        assert.strictEqual(canonical, getApprovedLwcMergeRepositoryCanonical());
    });

    await runTest('production: git@github.com SSH form normalizes', () => {
        const canonical = canonicalizeGitHubRepositoryUrl(
            'git@github.com:nadish05/New-salesforce-Backup.git'
        );
        assert.strictEqual(canonical, getApprovedLwcMergeRepositoryCanonical());
    });

    await runTest('production: different owner repository is rejected', () => {
        expectPublishNotAuthorized(() =>
            assertApprovedRepositoryUrlForProductionAccess(
                'https://github.com/other-owner/some-repo.git'
            )
        );
    });

    await runTest('production: different repository same owner is rejected', () => {
        expectPublishNotAuthorized(() =>
            assertApprovedRepositoryUrlForProductionAccess(
                'https://github.com/nadish05/Other-Repo.git'
            )
        );
    });

    await runTest('production: non-GitHub host is rejected', () => {
        expectPublishNotAuthorized(() =>
            assertApprovedRepositoryUrlForProductionAccess(
                'https://gitlab.com/nadish05/New-salesforce-Backup.git'
            )
        );
    });

    await runTest('production: malformed repository URL is rejected', () => {
        expectPublishNotAuthorized(() =>
            assertApprovedRepositoryUrlForProductionAccess('not-a-url')
        );
    });

    await runTest('production: missing GITHUB_TOKEN rejects write admission', () => {
        const hadToken = Object.prototype.hasOwnProperty.call(
            process.env,
            'GITHUB_TOKEN'
        );
        const previous = process.env.GITHUB_TOKEN;

        delete process.env.GITHUB_TOKEN;

        try {
            expectPublishNotAuthorized(() =>
                assertLwcRepositoryWriteAuthorized({
                    session: approvedProductionSession()
                })
            );
        } finally {
            if (hadToken) {
                process.env.GITHUB_TOKEN = previous;
            }
        }
    });

    await runTest('production: dynamic source branch is permitted', () => {
        withDummyGithubToken(() => {
            assert.doesNotThrow(() =>
                assertLwcRepositoryWriteAuthorized({
                    session: approvedProductionSession({
                        sourceBranch: 'user/dynamic-feature-branch'
                    })
                })
            );
        });
    });

    await runTest('production: missing source branch is rejected', () => {
        withDummyGithubToken(() => {
            expectPublishNotAuthorized(() =>
                assertLwcRepositoryWriteAuthorized({
                    session: approvedProductionSession({ sourceBranch: '' })
                })
            );
        });
    });

    await runTest(
        'production: approved repository write admission succeeds with token',
        () => {
            withDummyGithubToken(() => {
                assert.doesNotThrow(() =>
                    assertLwcRepositoryWriteAuthorized({
                        session: approvedProductionSession()
                    })
                );
            });
        }
    );

    console.log(
        `\nAuth tests complete: ${passCount}/${REGISTERED_TEST_COUNT} passed, ${failCount} failed`
    );

    if (passCount !== REGISTERED_TEST_COUNT) {
        process.exitCode = 1;
    }
}

main();