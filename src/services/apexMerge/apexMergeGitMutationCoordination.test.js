'use strict';

const assert = require('assert');

const {
    acquireGitMutationCoordination,
    releaseGitMutationCoordination
} = require('../lwcMerge/lwcMergeGitMutationCoordination.util');
const { buildCanonicalRepositoryCoordinationKey } = require('../lwcMerge/lwcMergePublishAuth.util');
const { withApexGitMutationCoordination } = require('./apexMergeGitMutationCoordination.util');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');

let pass = 0;
let fail = 0;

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

function baseSession(id) {
    return {
        mergeSessionId: id,
        repoUrl: 'https://github.com/example-org/test-repo.git',
        sourceBranch: 'feature/source',
        destinationBranch: 'main'
    };
}

async function main() {
    await run('apex mutation waits behind LWC coordination holder on same key', async () => {
        const lwcSession = baseSession('lwc_session_1');
        const apexSession = baseSession('apex_session_1');
        const key = buildCanonicalRepositoryCoordinationKey(lwcSession, lwcSession.sourceBranch);

        acquireGitMutationCoordination(key, lwcSession.mergeSessionId);

        try {
            await assert.rejects(
                () =>
                    withApexGitMutationCoordination(apexSession, async () => 'should not run'),
                (error) =>
                    error instanceof ApexMergeError &&
                    error.code === MERGE_ERROR.ORDERING_CONFLICT
            );
        } finally {
            releaseGitMutationCoordination(key, lwcSession.mergeSessionId);
        }
    });

    await run('same apex session can re-enter coordination', async () => {
        const apexSession = baseSession('apex_session_2');
        const key = buildCanonicalRepositoryCoordinationKey(apexSession, apexSession.sourceBranch);

        const first = await withApexGitMutationCoordination(apexSession, async () => 1);
        const second = await withApexGitMutationCoordination(apexSession, async () => 2);

        assert.strictEqual(first, 1);
        assert.strictEqual(second, 2);
    });

    console.log(`Apex Git mutation coordination tests: ${pass} passed, ${fail} failed`);
}

main();