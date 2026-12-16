'use strict';

const path = require('path');
const { spawn } = require('child_process');

const { shellQuote } = require('../apexMerge/apexMergeGitShell.util');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');

const GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS = 120_000;
const GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS = 300_000;
const GIT_SUBPROCESS_MAX_BUFFER_BYTES = 50 * 1024 * 1024;

function sanitizeGitSubprocessCause(stderr, message) {
    return String(stderr || message || '')
        .slice(0, 500)
        .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@');
}

function runGitArgv(repoPath, argv, options = {}) {
    const cwd = path.resolve(repoPath);
    const env = options.env || process.env;
    const timeoutMs = options.timeoutMs ?? GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS;
    const maxBuffer = options.maxBuffer ?? GIT_SUBPROCESS_MAX_BUFFER_BYTES;
    const operation = options.operation || 'git';

    return new Promise((resolve, reject) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timeoutHandle = null;

        const settle = (fn) => {
            if (settled) {
                return;
            }

            settled = true;

            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
            }

            fn();
        };

        const child = spawn('git', ['-C', cwd, ...argv], {
            env,
            windowsHide: true
        });

        timeoutHandle = setTimeout(() => {
            child.kill();
            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git subprocess timed out during LWC publish.',
                        {
                            operation,
                            cause: 'timeout',
                            timeoutMs
                        }
                    )
                )
            );
        }, timeoutMs);

        const absorb = (chunk, isStdout) => {
            const text = chunk.toString();
            const bytes = Buffer.byteLength(text, 'utf8');

            if (isStdout) {
                stdoutBytes += bytes;

                if (stdoutBytes > maxBuffer) {
                    child.kill();
                    settle(() =>
                        reject(
                            new LwcMergeSessionError(
                                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                                'Git subprocess stdout exceeded allowed size.',
                                { operation, cause: 'buffer_limit' }
                            )
                        )
                    );

                    return;
                }

                stdout += text;
                return;
            }

            stderrBytes += bytes;

            if (stderrBytes > maxBuffer) {
                child.kill();
                settle(() =>
                    reject(
                        new LwcMergeSessionError(
                            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                            'Git subprocess stderr exceeded allowed size.',
                            { operation, cause: 'buffer_limit' }
                        )
                    )
                );

                return;
            }

            stderr += text;
        };

        child.stdout.on('data', (chunk) => absorb(chunk, true));
        child.stderr.on('data', (chunk) => absorb(chunk, false));

        child.on('error', (error) => {
            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git subprocess failed to start during LWC publish.',
                        {
                            operation,
                            cause: sanitizeGitSubprocessCause(null, error.message)
                        }
                    )
                )
            );
        });

        child.on('close', (code) => {
            if (code === 0) {
                settle(() => resolve(stdout));
                return;
            }

            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git command failed during LWC publish.',
                        {
                            operation,
                            exitCode: code,
                            cause: sanitizeGitSubprocessCause(stderr)
                        }
                    )
                )
            );
        });
    });
}

function runGitShellInRepo(repoPath, command, options = {}) {
    const normalizedCommand = String(command || '').trim().startsWith('git ')
        ? String(command).trim().slice(4)
        : String(command || '').trim();

    const cwd = path.resolve(repoPath);
    const env = options.env || process.env;
    const timeoutMs = options.timeoutMs ?? GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS;
    const maxBuffer = options.maxBuffer ?? GIT_SUBPROCESS_MAX_BUFFER_BYTES;
    const operation = options.operation || 'git';

    const shellLine = `git -C ${shellQuote(cwd)} ${normalizedCommand}`;

    return new Promise((resolve, reject) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timeoutHandle = null;

        const settle = (fn) => {
            if (settled) {
                return;
            }

            settled = true;

            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
            }

            fn();
        };

        const child = spawn(shellLine, {
            shell: true,
            env,
            windowsHide: true
        });

        timeoutHandle = setTimeout(() => {
            child.kill();
            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git subprocess timed out during LWC publish.',
                        {
                            operation,
                            cause: 'timeout',
                            timeoutMs
                        }
                    )
                )
            );
        }, timeoutMs);

        const absorb = (chunk, isStdout) => {
            const text = chunk.toString();
            const bytes = Buffer.byteLength(text, 'utf8');

            if (isStdout) {
                stdoutBytes += bytes;

                if (stdoutBytes > maxBuffer) {
                    child.kill();
                    settle(() =>
                        reject(
                            new LwcMergeSessionError(
                                LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                                'Git subprocess stdout exceeded allowed size.',
                                { operation, cause: 'buffer_limit' }
                            )
                        )
                    );
                    return;
                }

                stdout += text;
                return;
            }

            stderrBytes += bytes;

            if (stderrBytes > maxBuffer) {
                child.kill();
                settle(() =>
                    reject(
                        new LwcMergeSessionError(
                            LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                            'Git subprocess stderr exceeded allowed size.',
                            { operation, cause: 'buffer_limit' }
                        )
                    )
                );
                return;
            }

            stderr += text;
        };

        child.stdout.on('data', (chunk) => absorb(chunk, true));
        child.stderr.on('data', (chunk) => absorb(chunk, false));

        child.on('error', (error) => {
            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git subprocess failed to start during LWC publish.',
                        {
                            operation,
                            cause: sanitizeGitSubprocessCause(null, error.message)
                        }
                    )
                )
            );
        });

        child.on('close', (code) => {
            if (code === 0) {
                settle(() => resolve(stdout));
                return;
            }

            settle(() =>
                reject(
                    new LwcMergeSessionError(
                        LWC_MERGE_ERROR.PUBLISH_GIT_ERROR,
                        'Git command failed during LWC publish.',
                        {
                            operation,
                            exitCode: code,
                            cause: sanitizeGitSubprocessCause(stderr)
                        }
                    )
                )
            );
        });
    });
}

module.exports = {
    GIT_SUBPROCESS_DEFAULT_TIMEOUT_MS,
    GIT_SUBPROCESS_PUSH_FETCH_TIMEOUT_MS,
    GIT_SUBPROCESS_MAX_BUFFER_BYTES,
    runGitArgv,
    runGitShellInRepo,
    sanitizeGitSubprocessCause
};