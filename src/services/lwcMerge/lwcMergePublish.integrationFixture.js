'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const mkdir = util.promisify(fs.mkdir);
const writeFile = util.promisify(fs.writeFile);
const rm = util.promisify(fs.rm);

const {
    stageBlobAtPath,
    runGit: lwcPublishRunGit
} = require('./lwcMergePublishGit.util');

async function git(repoPath, args) {
    await execFileAsync('git', ['-C', repoPath, ...args], {
        maxBuffer: 50 * 1024 * 1024
    });
}

async function revParse(repoPath, ref = 'HEAD') {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-parse', ref],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return stdout.trim();
}

async function revParseBareRef(barePath, branchName) {
    const branch = String(branchName || '').trim();

    if (!branch) {
        throw new Error('revParseBareRef requires a branch name.');
    }

    const { stdout } = await execFileAsync(
        'git',
        ['--git-dir', barePath, 'rev-parse', '--verify', `refs/heads/${branch}`],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return stdout.trim();
}

async function branchCommitCount(repoPath, branch) {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'rev-list', '--count', branch],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return Number(String(stdout).trim());
}

async function getRemoteUrl(repoPath, remoteName = 'origin') {
    const { stdout } = await execFileAsync(
        'git',
        ['-C', repoPath, 'remote', 'get-url', remoteName],
        { maxBuffer: 50 * 1024 * 1024 }
    );

    return String(stdout || '').trim();
}

function resolveCanonicalRepoPath(urlOrPath) {
    let value = String(urlOrPath || '').trim();

    if (!value) {
        return '';
    }

    if (/^file:\/\//i.test(value)) {
        value = decodeURIComponent(value.replace(/^file:\/\//i, ''));

        if (process.platform === 'win32' && value.startsWith('/')) {
            const driveMatch = value.match(/^\/([A-Za-z]:)(\/.*)?$/);

            if (driveMatch) {
                value = `${driveMatch[1]}${driveMatch[2] || ''}`;
            }
        }
    }

    return path.resolve(value.replace(/\//g, path.sep));
}

async function assertCloneOriginMatchesBare(clonePath, barePath) {
    const originUrl = await getRemoteUrl(clonePath, 'origin');
    const expected = resolveCanonicalRepoPath(barePath);
    const actual = resolveCanonicalRepoPath(originUrl);

    if (actual !== expected) {
        throw new Error(
            `Clone origin URL does not match bare remote (expected ${expected}, got ${actual}).`
        );
    }
}

async function commitAll(repoPath, message) {
    await writeFile(
        path.join(repoPath, '.publish-fixture-marker'),
        `${message}:${Date.now()}\n`,
        'utf8'
    );
    await git(repoPath, ['add', '-A']);
    await git(repoPath, ['commit', '-m', message]);
}

async function writeBundleFile(repoPath, bundleRoot, relativeName, content) {
    const relativePath = `${bundleRoot}/${relativeName}`;
    const absolute = path.join(repoPath, ...relativePath.split('/'));

    await mkdir(path.dirname(absolute), { recursive: true });

    if (Buffer.isBuffer(content)) {
        await writeFile(absolute, content);
    } else {
        await writeFile(absolute, content ?? '', 'utf8');
    }
}

function installBarePushRejectHook(barePath) {
    const hooksDir = path.join(barePath, 'hooks');

    if (!fs.existsSync(hooksDir)) {
        fs.mkdirSync(hooksDir, { recursive: true });
    }

    const hookBody = `#!/bin/sh
echo "rejected" 1>&2
exit 1
`;

    fs.writeFileSync(path.join(hooksDir, 'pre-receive'), hookBody, { mode: 0o755 });

    return {
        async remove() {
            const hookPath = path.join(hooksDir, 'pre-receive');

            if (fs.existsSync(hookPath)) {
                fs.unlinkSync(hookPath);
            }
        }
    };
}

function installBarePushAttemptRecorder(barePath) {
    const logPath = path.join(path.dirname(barePath), 'push-attempts.log');
    const hooksDir = path.join(barePath, 'hooks');

    if (!fs.existsSync(hooksDir)) {
        fs.mkdirSync(hooksDir, { recursive: true });
    }

    const hookBody = `#!/bin/sh
echo "push-attempt $(date -Iseconds)" >> ${logPath.replace(/\\/g, '/')}
`;

    fs.writeFileSync(path.join(hooksDir, 'pre-receive'), hookBody, { mode: 0o755 });
    fs.writeFileSync(logPath, '', 'utf8');

    return {
        logPath,
        async readAttemptCount() {
            try {
                const raw = await fs.promises.readFile(logPath, 'utf8');
                return raw
                    .split('\n')
                    .map((line) => line.trim())
                    .filter((line) => line.startsWith('push-attempt')).length;
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return 0;
                }

                throw error;
            }
        }
    };
}

const UNRELATED_CLS_PATH = 'force-app/main/default/classes/Unrelated.cls';

const DASH_ROOT = 'force-app/main/default/lwc/customerDashboard';
const DASH_COMPONENT = 'customerDashboard';

const ACCOUNT_ROOT = 'force-app/main/default/lwc/accountSummary';
const ACCOUNT_COMPONENT = 'accountSummary';

const REPORT_ROOT = 'force-app/main/default/lwc/reportSummary';
const REPORT_COMPONENT = 'reportSummary';

const ORDER_ROOT = 'force-app/main/default/lwc/orderManager';
const ORDER_COMPONENT = 'orderManager';

const WIDGET_ROOT = 'force-app/main/default/lwc/unrelatedWidget';
const WIDGET_COMPONENT = 'unrelatedWidget';

const HELPER_BASE = 'export const helper = "base";';
const HELPER_SOURCE = 'export const helper = "source-change";';
const HELPER_DESTINATION = 'export const helper = "destination-change";';

const FIXTURE_BIN_SOURCE_BYTES = Buffer.from([0x00, 0x01, 0x02, 0xff]);
const FIXTURE_BIN_DESTINATION_BYTES = Buffer.from([0x10, 0x20, 0x30, 0x40]);
const MODE_TARGET_BYTES = Buffer.from('export const modeTarget = 1;\n', 'utf8');
const ORDER_MODE_BYTES = Buffer.from('export const orderExec = 1;\n', 'utf8');
const DELETABLE_SOURCE = 'export const deletable = true;\n';
const BYTES_EMPTY = '';

const DASH_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    customers = [];

    loadCustomers() {
        return this.customers;
    }

    calculateTotal() {
        return 0;
    }
}`;

const ACCOUNT_JS = `import { LightningElement } from 'lwc';

export default class AccountSummary extends LightningElement {
    accountId;
}`;

const ORDER_JS = `import { LightningElement } from 'lwc';

export default class OrderManager extends LightningElement {
    orders = [];
}`;

const REPORT_JS = `import { LightningElement } from 'lwc';

export default class ReportSummary extends LightningElement {
    reportId;
}`;

async function seedNoChangesAccountSummaryRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-nochanges-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 50 * 1024 * 1024
    });

    await assertCloneOriginMatchesBare(clonePath, barePath);

    const pushRecorder = installBarePushAttemptRecorder(barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const accountBase = {
        'accountSummary.html': '<template><p>Account</p></template>',
        'accountSummary.css': '.account { padding: 1rem; }',
        'accountSummary.js': ACCOUNT_JS,
        'accountSummary.js-meta.xml': '<LightningComponentBundle/>',
        'bytes-empty.txt': BYTES_EMPTY,
        'fixture.bin': FIXTURE_BIN_SOURCE_BYTES,
        'legacy.js': 'export const legacy = true;'
    };

    for (const [name, content] of Object.entries(accountBase)) {
        await writeBundleFile(clonePath, ACCOUNT_ROOT, name, content);
    }

  const unrelatedClassAbsolute = path.join(clonePath, ...UNRELATED_CLS_PATH.split('/'));
    await mkdir(path.dirname(unrelatedClassAbsolute), { recursive: true });
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated {}', 'utf8');

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);
    await rm(path.join(clonePath, ...`${ACCOUNT_ROOT}/legacy.js`.split('/')), {
        force: true
    });
    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated { Integer x = 1; }', 'utf8');
    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        pushRecorder,
        bundleRoot: ACCOUNT_ROOT,
        component: ACCOUNT_COMPONENT,
        bundleIdentity: `${ACCOUNT_COMPONENT}::${ACCOUNT_ROOT}`,
        accountFile(relativeName) {
            return `${ACCOUNT_ROOT}/${relativeName}`;
        },
        async cleanup() {
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

async function seedDualUnchangedBundlesRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-dual-nochg-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 50 * 1024 * 1024
    });

    await assertCloneOriginMatchesBare(clonePath, barePath);
    const pushRecorder = installBarePushAttemptRecorder(barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const accountBase = {
        'accountSummary.html': '<template><p>Account</p></template>',
        'accountSummary.css': '.account { padding: 1rem; }',
        'accountSummary.js': ACCOUNT_JS,
        'accountSummary.js-meta.xml': '<LightningComponentBundle/>',
        'bytes-empty.txt': BYTES_EMPTY,
        'legacy.js': 'export const legacy = true;'
    };

    const reportBase = {
        'reportSummary.html': '<template><p>Report</p></template>',
        'reportSummary.css': '.report { margin: 0; }',
        'reportSummary.js': REPORT_JS,
        'reportSummary.js-meta.xml': '<LightningComponentBundle/>',
        'bytes-empty.txt': BYTES_EMPTY,
        'legacy.js': 'export const legacy = true;'
    };

    for (const [name, content] of Object.entries(accountBase)) {
        await writeBundleFile(clonePath, ACCOUNT_ROOT, name, content);
    }
    for (const [name, content] of Object.entries(reportBase)) {
        await writeBundleFile(clonePath, REPORT_ROOT, name, content);
    }

    const unrelatedClassAbsolute = path.join(clonePath, ...UNRELATED_CLS_PATH.split('/'));
    await mkdir(path.dirname(unrelatedClassAbsolute), { recursive: true });
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated {}', 'utf8');

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);
    await rm(path.join(clonePath, ...`${ACCOUNT_ROOT}/legacy.js`.split('/')), { force: true });
    await rm(path.join(clonePath, ...`${REPORT_ROOT}/legacy.js`.split('/')), { force: true });
    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated { Integer x = 1; }', 'utf8');
    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        pushRecorder,
        accountRoot: ACCOUNT_ROOT,
        accountComponent: ACCOUNT_COMPONENT,
        accountIdentity: `${ACCOUNT_COMPONENT}::${ACCOUNT_ROOT}`,
        reportRoot: REPORT_ROOT,
        reportComponent: REPORT_COMPONENT,
        reportIdentity: `${REPORT_COMPONENT}::${REPORT_ROOT}`,
        accountFile(relativeName) {
            return `${ACCOUNT_ROOT}/${relativeName}`;
        },
        reportFile(relativeName) {
            return `${REPORT_ROOT}/${relativeName}`;
        },
        async cleanup() {
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

async function seedMultiBundlePublishRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-multibundle-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 50 * 1024 * 1024
    });

    await assertCloneOriginMatchesBare(clonePath, barePath);
    const pushRecorder = installBarePushAttemptRecorder(barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const dashBase = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': DASH_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': HELPER_BASE,
        'unaffected-sibling.js': 'export const sibling = 1;\n',
        'legacy.js': 'export const legacy = true;',
        'deletable.js': DELETABLE_SOURCE,
        'modeTarget.js': MODE_TARGET_BYTES.toString('utf8'),
        'fixture.bin': FIXTURE_BIN_SOURCE_BYTES
    };

    for (const [name, content] of Object.entries(dashBase)) {
        await writeBundleFile(clonePath, DASH_ROOT, name, content);
    }

    const orderBase = {
        'orderManager.html': '<template><h1>Orders</h1></template>',
        'orderManager.js': ORDER_JS,
        'orderManager.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': HELPER_BASE,
        'fixture.bin': FIXTURE_BIN_SOURCE_BYTES,
        'nested/new.txt': 'new nested\n',
        'modeExec.js': ORDER_MODE_BYTES.toString('utf8')
    };

    for (const [name, content] of Object.entries(orderBase)) {
        await writeBundleFile(clonePath, ORDER_ROOT, name, content);
    }

    const accountBase = {
        'accountSummary.html': '<template><p>Account</p></template>',
        'accountSummary.css': '.account { padding: 1rem; }',
        'accountSummary.js': ACCOUNT_JS,
        'accountSummary.js-meta.xml': '<LightningComponentBundle/>',
        'legacy.js': 'export const legacy = true;',
        'bytes-empty.txt': BYTES_EMPTY
    };

    for (const [name, content] of Object.entries(accountBase)) {
        await writeBundleFile(clonePath, ACCOUNT_ROOT, name, content);
    }

    await writeBundleFile(
        clonePath,
        WIDGET_ROOT,
        'unrelatedWidget.js',
        'export default class UnrelatedWidget {}'
    );
    await writeBundleFile(
        clonePath,
        WIDGET_ROOT,
        'unrelatedWidget.js-meta.xml',
        '<LightningComponentBundle/>'
    );

    const unrelatedClassAbsolute = path.join(clonePath, ...UNRELATED_CLS_PATH.split('/'));
    await mkdir(path.dirname(unrelatedClassAbsolute), { recursive: true });
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated {}', 'utf8');

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);

    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.js',
        DASH_JS.replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.length;\n    }\n\n    handleRefresh() {\n        this.loadCustomers();\n    }'
        )
    );
    await writeBundleFile(clonePath, DASH_ROOT, 'customerDashboard.css', 'h1 { color: red; }\n');
    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.html',
        '<template><h1>Dashboard</h1><button>Refresh</button></template>'
    );
    await writeBundleFile(clonePath, DASH_ROOT, 'helper.js', HELPER_SOURCE);

    await rm(path.join(clonePath, ...`${DASH_ROOT}/legacy.js`.split('/')), { force: true });
    await stageBlobAtPath(
        clonePath,
        `${DASH_ROOT}/modeTarget.js`,
        MODE_TARGET_BYTES,
        '100755',
        lwcPublishRunGit
    );
    await rm(path.join(clonePath, ...`${DASH_ROOT}/deletable.js`.split('/')), { force: true });

    await writeBundleFile(
        clonePath,
        ORDER_ROOT,
        'orderManager.html',
        '<template><h1>Orders</h1><button>Save</button></template>'
    );
    await writeBundleFile(clonePath, ORDER_ROOT, 'helper.js', HELPER_SOURCE);
    await writeBundleFile(clonePath, ORDER_ROOT, 'fixture.bin', FIXTURE_BIN_SOURCE_BYTES);
    await writeBundleFile(clonePath, ORDER_ROOT, 'nested/new.txt', 'source nested\n');
    await stageBlobAtPath(
        clonePath,
        `${ORDER_ROOT}/modeExec.js`,
        ORDER_MODE_BYTES,
        '100755',
        lwcPublishRunGit
    );

    await rm(path.join(clonePath, ...`${ACCOUNT_ROOT}/legacy.js`.split('/')), { force: true });

    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);

    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.js',
        DASH_JS.replace(
            'loadCustomers() {\n        return this.customers;\n    }',
            'loadCustomers(force) {\n        return force ? [] : this.customers;\n    }'
        ).replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
        )
    );
    await writeBundleFile(clonePath, DASH_ROOT, 'customerDashboard.css', 'h1 { color: green; }\n');
    await writeBundleFile(clonePath, DASH_ROOT, 'helper.js', HELPER_DESTINATION);
    await writeBundleFile(clonePath, DASH_ROOT, 'fixture.bin', FIXTURE_BIN_DESTINATION_BYTES);
    await rm(path.join(clonePath, ...`${DASH_ROOT}/deletable.js`.split('/')), { force: true });

    await writeBundleFile(
        clonePath,
        ORDER_ROOT,
        'orderManager.html',
        '<template><h1>Orders</h1><span>Dest</span></template>'
    );
    await writeBundleFile(clonePath, ORDER_ROOT, 'helper.js', HELPER_DESTINATION);
    await writeBundleFile(clonePath, ORDER_ROOT, 'fixture.bin', FIXTURE_BIN_DESTINATION_BYTES);

    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        pushRecorder,
        dashRoot: DASH_ROOT,
        dashComponent: DASH_COMPONENT,
        dashIdentity: `${DASH_COMPONENT}::${DASH_ROOT}`,
        orderRoot: ORDER_ROOT,
        orderComponent: ORDER_COMPONENT,
        orderIdentity: `${ORDER_COMPONENT}::${ORDER_ROOT}`,
        accountRoot: ACCOUNT_ROOT,
        accountComponent: ACCOUNT_COMPONENT,
        accountIdentity: `${ACCOUNT_COMPONENT}::${ACCOUNT_ROOT}`,
        widgetRoot: WIDGET_ROOT,
        unrelatedCls: UNRELATED_CLS_PATH,
        dashFile(relativeName) {
            return `${DASH_ROOT}/${relativeName}`;
        },
        orderFile(relativeName) {
            return `${ORDER_ROOT}/${relativeName}`;
        },
        accountFile(relativeName) {
            return `${ACCOUNT_ROOT}/${relativeName}`;
        },
        widgetFile(relativeName) {
            return `${WIDGET_ROOT}/${relativeName}`;
        },
        async cleanup() {
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

async function gitCommitStagedPaths(repoPath, relativePaths, message) {
    if (!relativePaths.length) {
        throw new Error('gitCommitStagedPaths requires at least one path.');
    }

    await git(repoPath, ['add', ...relativePaths]);
    await git(repoPath, ['commit', '-m', message]);
}

async function checkoutSourceAtOrigin(repoPath) {
    await git(repoPath, ['fetch', 'origin']);
    await git(repoPath, ['checkout', 'source']);
    await git(repoPath, ['reset', '--hard', 'origin/source']);
}

async function seedCustomerDashboardPublishRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-dash-publish-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 50 * 1024 * 1024
    });

    await assertCloneOriginMatchesBare(clonePath, barePath);
    const pushRecorder = installBarePushAttemptRecorder(barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const dashBase = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': DASH_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'helper.js': HELPER_BASE,
        'unaffected-sibling.js': 'export const sibling = 1;\n',
        'legacy.js': 'export const legacy = true;',
        'deletable.js': DELETABLE_SOURCE,
        'modeTarget.js': MODE_TARGET_BYTES.toString('utf8'),
        'fixture.bin': FIXTURE_BIN_SOURCE_BYTES
    };

    for (const [name, content] of Object.entries(dashBase)) {
        await writeBundleFile(clonePath, DASH_ROOT, name, content);
    }

    const unrelatedClassAbsolute = path.join(clonePath, ...UNRELATED_CLS_PATH.split('/'));
    await mkdir(path.dirname(unrelatedClassAbsolute), { recursive: true });
    await writeFile(unrelatedClassAbsolute, 'public class Unrelated {}', 'utf8');

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);

    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.js',
        DASH_JS.replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.length;\n    }\n\n    handleRefresh() {\n        this.loadCustomers();\n    }'
        )
    );
    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.css',
        'h1 { color: red; }\n'
    );
    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.html',
        '<template><h1>Dashboard</h1><button>Refresh</button></template>'
    );
    await writeBundleFile(clonePath, DASH_ROOT, 'helper.js', HELPER_SOURCE);

    await rm(path.join(clonePath, ...`${DASH_ROOT}/legacy.js`.split('/')), { force: true });
    await stageBlobAtPath(
        clonePath,
        `${DASH_ROOT}/modeTarget.js`,
        MODE_TARGET_BYTES,
        '100755',
        lwcPublishRunGit
    );
    await rm(path.join(clonePath, ...`${DASH_ROOT}/deletable.js`.split('/')), { force: true });

    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);

    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.js',
        DASH_JS.replace(
            'loadCustomers() {\n        return this.customers;\n    }',
            'loadCustomers(force) {\n        return force ? [] : this.customers;\n    }'
        ).replace(
            'calculateTotal() {\n        return 0;\n    }',
            'calculateTotal() {\n        return this.customers.reduce((a, b) => a + b, 0);\n    }'
        )
    );
    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'customerDashboard.css',
        'h1 { color: green; }\n'
    );
    await writeBundleFile(clonePath, DASH_ROOT, 'helper.js', HELPER_DESTINATION);
    await writeBundleFile(
        clonePath,
        DASH_ROOT,
        'fixture.bin',
        FIXTURE_BIN_DESTINATION_BYTES
    );
    await rm(path.join(clonePath, ...`${DASH_ROOT}/deletable.js`.split('/')), { force: true });

    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        pushRecorder,
        dashRoot: DASH_ROOT,
        dashComponent: DASH_COMPONENT,
        dashIdentity: `${DASH_COMPONENT}::${DASH_ROOT}`,
        unrelatedCls: UNRELATED_CLS_PATH,
        dashFile(relativeName) {
            return `${DASH_ROOT}/${relativeName}`;
        },
        async cleanup() {
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

async function seedCustomerDashboardDeletableOnSourceRepo() {
    const fixtureRoot = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'lwc-dash-delete-')
    );
    const barePath = path.join(fixtureRoot, 'remote.git');
    const clonePath = path.join(fixtureRoot, 'clone');

    await execFileAsync('git', ['init', '--bare', barePath], {
        maxBuffer: 50 * 1024 * 1024
    });
    await execFileAsync('git', ['clone', barePath, clonePath], {
        maxBuffer: 50 * 1024 * 1024
    });

    await assertCloneOriginMatchesBare(clonePath, barePath);
    const pushRecorder = installBarePushAttemptRecorder(barePath);

    await git(clonePath, ['config', 'user.email', 'publish@test.local']);
    await git(clonePath, ['config', 'user.name', 'Publish Test']);
    await git(clonePath, ['config', 'core.autocrlf', 'false']);
    await git(clonePath, ['checkout', '-B', 'base']);

    const dashBase = {
        'customerDashboard.html': '<template><h1>Dashboard</h1></template>',
        'customerDashboard.css': 'h1 { color: blue; }',
        'customerDashboard.js': DASH_JS,
        'customerDashboard.js-meta.xml': '<LightningComponentBundle/>',
        'deletable.js': DELETABLE_SOURCE
    };

    for (const [name, content] of Object.entries(dashBase)) {
        await writeBundleFile(clonePath, DASH_ROOT, name, content);
    }

    await commitAll(clonePath, 'base');
    const baseSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'source', baseSha]);
    await commitAll(clonePath, 'source');
    const sourceSha = await revParse(clonePath);

    await git(clonePath, ['checkout', '-B', 'destination', baseSha]);
    await rm(path.join(clonePath, ...`${DASH_ROOT}/deletable.js`.split('/')), { force: true });
    await commitAll(clonePath, 'destination');
    const destinationSha = await revParse(clonePath);

    await git(clonePath, ['checkout', 'source']);
    await git(clonePath, ['push', '-u', 'origin', 'source']);
    await git(clonePath, ['push', 'origin', 'destination']);

    return {
        clonePath,
        barePath,
        fixtureRoot,
        sourceSha,
        destinationSha,
        pushRecorder,
        dashRoot: DASH_ROOT,
        dashComponent: DASH_COMPONENT,
        dashIdentity: `${DASH_COMPONENT}::${DASH_ROOT}`,
        unrelatedCls: UNRELATED_CLS_PATH,
        dashFile(relativeName) {
            return `${DASH_ROOT}/${relativeName}`;
        },
        async cleanup() {
            await rm(fixtureRoot, { recursive: true, force: true });
        }
    };
}

module.exports = {
    git,
    revParse,
    revParseBareRef,
    branchCommitCount,
    commitAll,
    writeBundleFile,
    gitCommitStagedPaths,
    checkoutSourceAtOrigin,
    installBarePushRejectHook,
    seedNoChangesAccountSummaryRepo,
    seedCustomerDashboardPublishRepo,
    seedCustomerDashboardDeletableOnSourceRepo,
    seedDualUnchangedBundlesRepo,
    seedMultiBundlePublishRepo,
    UNRELATED_CLS_PATH,
    FIXTURE_BIN_SOURCE_BYTES,
    MODE_TARGET_BYTES,
    ORDER_MODE_BYTES,
    DELETABLE_SOURCE
};