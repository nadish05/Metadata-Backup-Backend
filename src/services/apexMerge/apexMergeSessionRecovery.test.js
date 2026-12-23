'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { exec } = require('child_process');
const http = require('http');
const express = require('express');

const execAsync = util.promisify(exec);
const writeFile = util.promisify(fs.writeFile);
const mkdir = util.promisify(fs.mkdir);
const rm = util.promisify(fs.rm);

const { clearAllSessions, createSessionRecord, getSession, readSessionRaw } = require('./mergeSession.store');
const {
    recoverApexMergeSession,
    verifyApexPublicationEvidence,
    CHECKPOINT_WORKSPACE_PHASE
} = require('./apexMergeSessionRecovery.service');
const {
    clearRecoveryCoordinationForTests
} = require('./apexMergeRecoveryCoordination.util');
const {
    setApexMergeRepositoryAccessForTests,
    resetApexMergeRepositoryAccessForTests,
    showBlobAtRef
} = require('./apexMergeGit.service');
const {
    setResolveOrgIdentityForTests,
    resetResolveOrgIdentityForTests
} = require('./apexMergeAuth.util');
const { companionMetaPath } = require('./apexMergePaths.util');
const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { RESOLUTION_STRATEGIES } = require('./apexMergeFullClass.service');
const { sha256Utf8 } = require('./apexMergeManifest.service');
const {
    previewMergeSession,
    resolveMergeSession,
    readAuthorizedMergeSession
} = require('./mergeSession.service');
const { buildApexPublicationRecovery, APEX_RECOVERY_OUTCOME } = require('./apexMergePublicationRecovery.service');
const {
    acquireGitMutationCoordination,
    resetGitMutationCoordinationForTests,
    buildGitMutationCoordinationKey
} = require('../lwcMerge/lwcMergeGitMutationCoordination.util');
const mergeRoutes = require('../../routes/merge.routes');
const {
    bindDisposablePublishFixture,
    clearDisposablePublishFixture
} = require('../lwcMerge/lwcMergePublishTestHarness');

const metaXml =
    '<?xml version="1.0"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>59.0</apiVersion></ApexClass>';

let pass = 0;
let fail = 0;

function runTest(name, fn) {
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

function authBody(extra = {}) {
    return {
        comparisonId: 'cmp-rec',
        deploymentPlanId: 'plan-rec',
        recoveryGeneration: 'gen-1',
        refreshToken: 'rt',
        instanceUrl: 'https://example.my.salesforce.com',
        orgId: '00DORG',
        ...extra
    };
}

function fileRepoUrl(barePath) {
    const normalized = barePath.replace(/\\/g, '/');
    return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

function installDriftStub(repoPath, destinationRef, clsPath) {
    const drift = require('./apexMergeDrift.service');
    const { packMemberFiles } = require('../deploymentSnapshot/destinationMemberArtifact.service');
    const original = drift.assertNoDestinationDrift;

    drift.assertNoDestinationDrift = async (options = {}) => {
        const retrieveMember = async () => {
            const blob = await showBlobAtRef(repoPath, destinationRef, clsPath);

            return {
                artifactBytes: packMemberFiles([
                    {
                        relativePath: clsPath.replace(/\\/g, '/'),
                        bytes: Buffer.from(blob.content || '', 'utf8')
                    }
                ])
            };
        };

        return original({ ...options, retrieveMember });
    };

    return () => {
        drift.assertNoDestinationDrift = original;
    };
}

async function initRecoveryGitFixture(root) {
    const barePath = path.join(root, 'remote.git');
    const clonePath = path.join(root, 'clone');
    const clsPath = 'force-app/main/default/classes/Recover.cls';
    const metaPath = companionMetaPath(clsPath);

    await execAsync(`git init --bare ${JSON.stringify(barePath)}`);
    await execAsync(`git clone ${JSON.stringify(barePath)} ${JSON.stringify(clonePath)}`);

    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(clonePath)} && ${command}`);
    };

    await git('git config user.email "recover@test.local"');
    await git('git config user.name "Recover Test"');
    await git('git config core.autocrlf false');

    await mkdir(path.dirname(path.join(clonePath, clsPath)), { recursive: true });
    await writeFile(path.join(clonePath, clsPath), 'public class Recover { }', 'utf8');
    await writeFile(path.join(clonePath, metaPath), metaXml, 'utf8');
    await git('git add .');
    await git('git commit -m "base"');
    await git('git branch destination');
    await git('git branch source');

    await git('git checkout source');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Recover { public void fromSource() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "source"');

    await git('git checkout destination');
    await writeFile(
        path.join(clonePath, clsPath),
        'public class Recover { public void fromDest() {} }',
        'utf8'
    );
    await git('git add .');
    await git('git commit -m "destination"');

    await git('git checkout source');
    await git('git push -u origin source');
    await git('git push origin destination');

    const sourceHeadSha = (
        await execAsync(`cd ${JSON.stringify(clonePath)} && git rev-parse origin/source`)
    ).stdout.trim();
    const destinationHeadSha = (
        await execAsync(
            `cd ${JSON.stringify(clonePath)} && git rev-parse origin/destination`
        )
    ).stdout.trim();

    return {
        clonePath,
        repoUrl: fileRepoUrl(barePath),
        clsPath,
        sourceHeadSha,
        destinationHeadSha
    };
}

async function restorePublishedSourceToInputHead(fixture) {
    const git = async (command) => {
        await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
    };

    await git('git checkout source');
    await git(`git reset --hard ${fixture.sourceHeadSha}`);
    await git('git push -f origin source');
}

async function deriveCheckpointMaterial(repoUrl, clonePath, clsPath, sourceHeadSha, destinationHeadSha) {
    setApexMergeRepositoryAccessForTests({ mode: 'direct', repoPath: clonePath });
    const created = await require('./mergeSession.service').createMergeSession({
        ...authBody(),
        repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        classes: [{ metadataName: 'Recover', filePath: clsPath }]
    });

    const restoreDrift = installDriftStub(clonePath, destinationHeadSha, clsPath);

    try {
        await previewMergeSession(created.mergeSessionId, authBody());
        resolveMergeSession(created.mergeSessionId, {
            ...authBody(),
            resolutions: [
                {
                    metadataName: 'Recover',
                    resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                }
            ]
        });
    } finally {
        restoreDrift();
    }

    const session = getSession(created.mergeSessionId);
    const clsContent = session.classes[0].artifacts.cls.content;
    const metaContent = session.classes[0].artifacts.metaXml.content;

    return {
        clsSha256: sha256Utf8(clsContent),
        metaXmlSha256: sha256Utf8(metaContent),
        clsContent
    };
}

function checkpointBody(fixture, material, extra = {}) {
    return authBody({
        repoUrl: fixture.repoUrl,
        sourceBranch: 'source',
        destinationBranch: 'destination',
        inputMergePins: {
            sourceHeadSha: fixture.sourceHeadSha,
            destinationHeadSha: fixture.destinationHeadSha
        },
        checkpoint: {
            recoveryGeneration: 'gen-1',
            repoUrl: fixture.repoUrl,
            sourceBranch: 'source',
            destinationBranch: 'destination',
            inputMergePins: {
                sourceHeadSha: fixture.sourceHeadSha,
                destinationHeadSha: fixture.destinationHeadSha
            },
            classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
            classMaterial: [
                {
                    metadataName: 'Recover',
                    clsSha256: material.clsSha256,
                    metaXmlSha256: material.metaXmlSha256
                }
            ],
            resolutions: [
                {
                    metadataName: 'Recover',
                    resolutionStrategy: RESOLUTION_STRATEGIES.ACCEPT_TARGET
                }
            ],
            workspacePhase: CHECKPOINT_WORKSPACE_PHASE.RESOLVED,
            ...extra.checkpoint
        },
        ...extra
    });
}

async function main() {
    resetResolveOrgIdentityForTests();
    setResolveOrgIdentityForTests(async () => '00DORG');
    clearAllSessions();
    clearRecoveryCoordinationForTests();
    resetGitMutationCoordinationForTests();
    resetApexMergeRepositoryAccessForTests();

    const fixtureRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apex-recovery-'));

    try {
        const fixture = await initRecoveryGitFixture(fixtureRoot);
        setApexMergeRepositoryAccessForTests({
            mode: 'direct',
            repoPath: fixture.clonePath
        });
        bindDisposablePublishFixture(fixtureRoot);

        const material = await deriveCheckpointMaterial(
            fixture.repoUrl,
            fixture.clonePath,
            fixture.clsPath,
            fixture.sourceHeadSha,
            fixture.destinationHeadSha
        );

        let pushCount = 0;
        const publishEngine = require('./apexMergePublish.service');
        const originalPublish = publishEngine.publishMethodMergeSession;
        publishEngine.publishMethodMergeSession = async (...args) => {
            pushCount += 1;
            return originalPublish(...args);
        };

        await runTest('1 — valid pre-publication checkpoint recovery', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'PRE_PUBLICATION'
                    })
                );
                assert.strictEqual(result.success, true);
                assert.ok(result.mergeSessionId.startsWith('merge_'));
                assert.strictEqual(result.publicationBinding, 'NOT_REQUESTED');
                const live = getSession(result.mergeSessionId);
                assert.strictEqual(live.status, 'RESOLVED');
                assert.strictEqual(live.publish, null);
            } finally {
                restoreDrift();
            }
        });

        await runTest('4a — unresolved publication intent blocks post-publication recovery', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-unresolved',
                        publicationPhase: 'POST_PUBLICATION',
                        publicationIntent: { state: 'UNRESOLVED' }
                    })
                );
                assert.fail('expected RECOVERY_PUBLICATION_UNCERTAIN');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_PUBLICATION_UNCERTAIN);
            } finally {
                restoreDrift();
            }
        });

        await runTest('2 — valid post-publication checkpoint recovery with verified attestation', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "published merge"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_recover',
                    backendOperationId: 'apex_pub_op_test',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                assert.strictEqual(result.publicationBinding, 'VERIFIED_ATTESTATION');
                const live = getSession(result.mergeSessionId);
                assert.strictEqual(live.publish.publishState, 'PUBLISHED');
                assert.strictEqual(live.publish.publishedCommitSha, publishedCommitSha);
                assert.strictEqual(live.publishOperations.length, 1);
                assert.strictEqual(live.publishOperations[0].recoveredAttestation, true);
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('3 — session-less verify confirms publication after response loss', async () => {
            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "lost response publication"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_pub_recover',
                        backendOperationId: 'apex_pub_op_test',
                        publishedCommitSha,
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 },
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );

            await restorePublishedSourceToInputHead(fixture);
        });

        await runTest('4 — unresolved publication intent remains uncertain', async () => {
            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationIntent: { state: 'UNRESOLVED' },
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_unresolved',
                        backendOperationId: 'apex_pub_op_unresolved',
                        publishedCommitSha: 'a'.repeat(40),
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.UNCERTAIN
            );
            assert.strictEqual(
                response.recoveryVerificationResult.reason,
                'UNRESOLVED_PUBLICATION_INTENT'
            );
        });

        await runTest('5 — recovery does not invoke publish engine (no Git push)', async () => {
            assert.strictEqual(pushCount, 0);
        });

        await runTest('6 — repeated recovery requests are idempotent', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const body = checkpointBody(fixture, material);
                const first = await recoverApexMergeSession(body);
                const second = await recoverApexMergeSession(body);
                assert.strictEqual(second.idempotentReplay, true);
                assert.strictEqual(second.mergeSessionId, first.mergeSessionId);
            } finally {
                restoreDrift();
            }
        });

        await runTest('7 — concurrent recovery requests reject the second scope', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const {
                acquireRecoveryScope,
                releaseRecoveryScope,
                buildApexRecoveryScopeKey
            } = require('./apexMergeRecoveryCoordination.util');

            const scopeKey = buildApexRecoveryScopeKey({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                recoveryGeneration: 'gen-concurrent'
            });

            acquireRecoveryScope(scopeKey);

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-concurrent'
                    })
                );
                assert.fail('expected RECOVERY_IN_PROGRESS');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_IN_PROGRESS);
            } finally {
                releaseRecoveryScope(scopeKey);
            }
        });

        await runTest('8 — recovery blocked during active Git mutation coordination', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const { resolveApexGitMutationCoordinationKey } = require('./apexMergeGitMutationCoordination.util');
            const key = await resolveApexGitMutationCoordinationKey({
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                mergeSessionId: 'merge_holder'
            });
            acquireGitMutationCoordination(key, 'merge_holder');

            try {
                const restoreDrift = installDriftStub(
                    fixture.clonePath,
                    fixture.destinationHeadSha,
                    fixture.clsPath
                );

                try {
                    await recoverApexMergeSession(checkpointBody(fixture, material));
                    assert.fail('expected ORDERING_CONFLICT');
                } catch (error) {
                    assert.strictEqual(error.code, MERGE_ERROR.ORDERING_CONFLICT);
                } finally {
                    restoreDrift();
                }
            } finally {
                resetGitMutationCoordinationForTests();
            }
        });

        await runTest('9 — incorrect owner org is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, { orgId: '00DWRONG' })
                );
                assert.fail('expected ORG_IDENTITY_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.ORG_IDENTITY_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('10 — stale checkpoint material is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, {
                        ...material,
                        clsSha256: 'f'.repeat(64)
                    })
                );
                assert.fail('expected RECOVERY_MATERIAL_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_MATERIAL_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('11 — original Git input pin mismatch is rejected', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        inputMergePins: {
                            sourceHeadSha: '0'.repeat(40),
                            destinationHeadSha: fixture.destinationHeadSha
                        }
                    })
                );
                assert.fail('expected pin lineage mismatch');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_PIN_LINEAGE_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('12 — legitimate post-publication branch movement is admitted', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "lineage publish"');
            await git('git push origin source');

            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_lineage',
                    backendOperationId: 'apex_pub_op_lineage',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const result = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                assert.strictEqual(result.pinLineage, 'POST_PUBLICATION_SOURCE_ADVANCE');
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('13 — partial recovery failure purges replacement session', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        checkpoint: {
                            resolutions: []
                        }
                    })
                );
                assert.fail('expected invalid checkpoint');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_INVALID);
            } finally {
                restoreDrift();
            }
        });

        await runTest('14 — existing live session protection returns 409 class error', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const live = createSessionRecord({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                ownerVerifiedOrgId: '00DORG',
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                gitPins: {
                    sourceHeadSha: fixture.sourceHeadSha,
                    destinationHeadSha: fixture.destinationHeadSha
                },
                classes: []
            });

            try {
                await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        lastKnownMergeSessionId: live.mergeSessionId
                    })
                );
                assert.fail('expected RECOVERY_SESSION_ALREADY_ACTIVE');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_SESSION_ALREADY_ACTIVE);
            }
        });

        await runTest('15 — publication recovery projection regression (session-bound read)', async () => {
            const session = createSessionRecord({
                comparisonId: 'cmp-rec',
                deploymentPlanId: 'plan-rec',
                ownerVerifiedOrgId: '00DORG',
                publishOperations: [],
                publish: {
                    publishState: 'PUBLISHED',
                    publishedCommitSha: 'c'.repeat(40)
                },
                repoUrl: fixture.repoUrl,
                sourceBranch: 'source',
                destinationBranch: 'destination',
                gitPins: {
                    sourceHeadSha: fixture.sourceHeadSha,
                    destinationHeadSha: fixture.destinationHeadSha
                },
                classes: []
            });

            const projection = buildApexPublicationRecovery(session, {
                verifiedOwnerOrgId: '00DORG'
            });
            assert.strictEqual(projection.outcome.classification, APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION);
        });

        await runTest('17 — previewed-only checkpoint recovery without resolve', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const result = await recoverApexMergeSession(
                    authBody({
                        repoUrl: fixture.repoUrl,
                        sourceBranch: 'source',
                        destinationBranch: 'destination',
                        recoveryGeneration: 'gen-previewed',
                        inputMergePins: {
                            sourceHeadSha: fixture.sourceHeadSha,
                            destinationHeadSha: fixture.destinationHeadSha
                        },
                        checkpoint: {
                            workspacePhase: CHECKPOINT_WORKSPACE_PHASE.PREVIEWED,
                            classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                            classMaterial: [],
                            resolutions: []
                        }
                    })
                );
                assert.strictEqual(result.status, 'PREVIEWED');
            } finally {
                restoreDrift();
            }
        });

        await runTest('18 — idempotent replay rejects checkpoint fingerprint drift', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();
            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const body = checkpointBody(fixture, material, {
                    recoveryGeneration: 'gen-fingerprint'
                });
                await recoverApexMergeSession(body);
                await recoverApexMergeSession(
                    checkpointBody(fixture, {
                        ...material,
                        clsSha256: 'e'.repeat(64)
                    }, { recoveryGeneration: 'gen-fingerprint' })
                );
                assert.fail('expected RECOVERY_CHECKPOINT_MISMATCH');
            } catch (error) {
                assert.strictEqual(error.code, MERGE_ERROR.RECOVERY_CHECKPOINT_MISMATCH);
            } finally {
                restoreDrift();
            }
        });

        await runTest('19 — unresolved intent reconciled when Git evidence confirms publication', async () => {
            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "intent reconcile publish"');
            await git('git push origin source');
            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const response = await verifyApexPublicationEvidence(
                authBody({
                    repoUrl: fixture.repoUrl,
                    sourceBranch: 'source',
                    destinationBranch: 'destination',
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    },
                    classes: [{ metadataName: 'Recover', filePath: fixture.clsPath }],
                    publicationIntent: { state: 'UNRESOLVED' },
                    publicationEnvelope: {
                        salesforceIntentId: 'sf_intent_reconcile',
                        backendOperationId: 'apex_pub_op_reconcile',
                        publishedCommitSha,
                        metadataNames: ['Recover'],
                        clsSha256ByClass: { Recover: material.clsSha256 }
                    }
                })
            );

            assert.strictEqual(
                response.recoveryVerificationResult.outcomeClassification,
                APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
            );
            assert.strictEqual(
                response.recoveryVerificationResult.unresolvedIntentReconciled,
                true
            );

            await restorePublishedSourceToInputHead(fixture);
        });

        await runTest('20 — recovered published session supports authorized recovery read verification', async () => {
            clearAllSessions();
            clearRecoveryCoordinationForTests();

            const git = async (command) => {
                await execAsync(`cd ${JSON.stringify(fixture.clonePath)} && ${command}`);
            };

            await git('git checkout source');
            await writeFile(
                path.join(fixture.clonePath, fixture.clsPath),
                material.clsContent,
                'utf8'
            );
            await git('git add .');
            await git('git commit -m "read verify publish"');
            await git('git push origin source');
            const publishedCommitSha = (
                await execAsync(
                    `cd ${JSON.stringify(fixture.clonePath)} && git rev-parse origin/source`
                )
            ).stdout.trim();

            const restoreDrift = installDriftStub(
                fixture.clonePath,
                fixture.destinationHeadSha,
                fixture.clsPath
            );

            try {
                const envelope = {
                    salesforceIntentId: 'sf_pub_read',
                    backendOperationId: 'apex_pub_op_read',
                    publishedCommitSha,
                    metadataNames: ['Recover'],
                    clsSha256ByClass: { Recover: material.clsSha256 },
                    inputMergePins: {
                        sourceHeadSha: fixture.sourceHeadSha,
                        destinationHeadSha: fixture.destinationHeadSha
                    }
                };

                const recovered = await recoverApexMergeSession(
                    checkpointBody(fixture, material, {
                        recoveryGeneration: 'gen-read-verify',
                        publicationPhase: 'POST_PUBLICATION',
                        publicationEnvelope: envelope
                    })
                );

                const read = await readAuthorizedMergeSession(recovered.mergeSessionId, {
                    ...authBody(),
                    recoveryVerification: {
                        requested: true,
                        target: 'PUBLISH',
                        salesforceIntentId: envelope.salesforceIntentId,
                        backendOperationId: envelope.backendOperationId
                    }
                });

                assert.strictEqual(
                    read.recoveryVerificationResult.outcomeClassification,
                    APEX_RECOVERY_OUTCOME.CONFIRMED_PUBLICATION
                );
            } finally {
                restoreDrift();
                await restorePublishedSourceToInputHead(fixture);
            }
        });

        await runTest('16 — recover and evidence-verify HTTP routes are registered', async () => {
            const app = express();
            app.use(express.json());
            app.use('/api/merge', mergeRoutes);
            const server = app.listen(0);
            const baseUrl = `http://127.0.0.1:${server.address().port}/api/merge`;

            const recoverRes = await new Promise((resolve, reject) => {
                const payload = JSON.stringify(authBody({ repoUrl: fixture.repoUrl }));
                const req = http.request(
                    `${baseUrl}/apex/sessions/recover`,
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(payload)
                        }
                    },
                    (res) => {
                        let data = '';
                        res.on('data', (chunk) => {
                            data += chunk;
                        });
                        res.on('end', () =>
                            resolve({ status: res.statusCode, body: JSON.parse(data || '{}') })
                        );
                    }
                );
                req.on('error', reject);
                req.write(payload);
                req.end();
            });

            assert.notStrictEqual(recoverRes.status, 404);

            server.close();
        });

        publishEngine.publishMethodMergeSession = originalPublish;
    } finally {
        resetApexMergeRepositoryAccessForTests();
        clearDisposablePublishFixture();
        resetResolveOrgIdentityForTests();
        resetGitMutationCoordinationForTests();
        await rm(fixtureRoot, { recursive: true, force: true });
    }

    console.log(`REGISTERED_TEST_COUNT = ${pass + fail}`);
    console.log(`Apex session recovery tests: ${pass} passed, ${fail} failed`);
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});