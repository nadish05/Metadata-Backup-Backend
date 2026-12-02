'use strict';

const assert = require('assert');

let parserAvailable = true;

try {
    require.resolve('@babel/parser');
} catch (error) {
    parserAvailable = false;
}

const {
    buildLwcJavaScriptMethodPreview,
    applyJavaScriptDeclarationResolutions,
    DECLARATION_STATUS,
    METHOD_RESOLUTION_STRATEGY,
    LwcMergeJavaScriptMethodError,
    JS_METHOD_ERROR
} = parserAvailable ? require('./lwcMergeJavaScriptMethod.service') : {};
const { mergeLwcFile, RESOLUTION_STATUS, RESOLUTION_STRATEGY, CONFLICT_KIND } =
    require('./lwcMergeFile.service');
const { CHANGE_CLASSIFICATION, classifyContentKind, sha256Buffer } = require(
    './lwcMergeInventory.service'
);

let passCount = 0;
let failCount = 0;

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

const BASE_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    calculateTotal() {
        return 0;
    }

    loadCustomers() {
        return [];
    }
}
`;

const SOURCE_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    calculateTotal() {
        return this.total * 2;
    }

    loadCustomers() {
        return [];
    }

    handleRefresh() {
        return true;
    }
}
`;

const DEST_JS = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    calculateTotal() {
        return this.total * 3;
    }

    loadCustomers(force) {
        return force ? [] : null;
    }
}
`;

function loadedFromText(text) {
    const buffer = Buffer.from(text, 'utf8');

    return {
        exists: true,
        buffer,
        mode: '100644',
        contentKind: classifyContentKind(buffer),
        sha256: sha256Buffer(buffer),
        blobId: sha256Buffer(buffer).slice(0, 40),
        byteLength: buffer.length
    };
}

async function main() {
    if (!parserAvailable) {
        console.error(
            'SKIP: @babel/parser is not installed. Run: npm install --save-prod --save-exact @babel/parser@7.29.15'
        );
        process.exitCode = 1;
        return;
    }

    await runTest('auto merges non-conflicting methods and keeps declaration conflicts', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        assert.strictEqual(preview.fullyResolved, false);
        assert.ok(preview.unresolvedDeclarationCount >= 1);

        const conflict = preview.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:calculateTotal'
        );
        assert.strictEqual(conflict.status, DECLARATION_STATUS.CONFLICT);

        const loadCustomers = preview.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:loadCustomers'
        );
        assert.strictEqual(
            loadCustomers.status,
            DECLARATION_STATUS.AUTO_RESOLVED
        );
        assert.ok(loadCustomers.selectedText.includes('force'));
    });

    await runTest('accept source resolves conflict and re-parses composed output', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, [
            {
                declarationId:
                    'class:CustomerDashboard:instance:method:calculateTotal',
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            }
        ]);

        assert.strictEqual(resolved.fullyResolved, true);
        assert.ok(resolved.composedContent.includes('this.total * 2'));
        assert.ok(resolved.composedContent.includes('handleRefresh'));
        assert.ok(resolved.composedContent.includes('loadCustomers(force)'));
        assert.strictEqual(
            resolved.composedSha256,
            sha256Buffer(Buffer.from(resolved.composedContent, 'utf8'))
        );
        assert.ok(resolved.structuralVerification.verified);
    });

    await runTest('mergeLwcFile auto-resolves main javascript when declarations fully merge', async () => {
        const base = loadedFromText(BASE_JS);
        const source = loadedFromText(
            BASE_JS.replace(
                'loadCustomers() {',
                'handleRefresh() {}\n\n    loadCustomers() {'
            )
        );
        const dest = loadedFromText(
            BASE_JS.replace(
                'loadCustomers() {',
                'loadCustomers(force) {\n'
            ).replace('return [];', 'return force ? [] : null;')
        );

        const result = await mergeLwcFile({
            fileInventory: {
                relativePath:
                    'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                selectedForDeployment: true,
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            },
            baseLoaded: base,
            sourceLoaded: source,
            destinationLoaded: dest,
            metadataName: 'customerDashboard'
        });

        assert.strictEqual(
            result.publicResult.resolutionStatus,
            RESOLUTION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(
            result.publicResult.resolutionStrategy,
            RESOLUTION_STRATEGY.JAVASCRIPT_METHOD_MERGE
        );
        assert.strictEqual(result.publicResult.requiresMethodMerge, false);
        assert.ok(result.proposedBytes.toString('utf8').includes('handleRefresh'));
        assert.ok(result.proposedBytes.toString('utf8').includes('force'));
    });

    await runTest('accept destination resolves conflict and exposes exact result bytes', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, [
            {
                declarationId:
                    'class:CustomerDashboard:instance:method:calculateTotal',
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_DESTINATION
            }
        ]);

        assert.strictEqual(resolved.fullyResolved, true);
        assert.ok(resolved.composedContent.includes('this.total * 3'));
        assert.strictEqual(
            resolved.composedByteLength,
            Buffer.byteLength(resolved.composedContent, 'utf8')
        );
        assert.strictEqual(
            resolved.composedSha256,
            sha256Buffer(Buffer.from(resolved.composedContent, 'utf8'))
        );
    });

    await runTest('mixed conflict choices preserve independent declarations', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, [
            {
                declarationId:
                    'class:CustomerDashboard:instance:method:calculateTotal',
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            }
        ]);

        const loadCustomers = resolved.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:loadCustomers'
        );

        assert.strictEqual(
            loadCustomers.status,
            DECLARATION_STATUS.AUTO_RESOLVED
        );
        assert.ok(resolved.composedContent.includes('loadCustomers(force)'));
        assert.ok(resolved.composedContent.includes('handleRefresh'));
    });

    await runTest('incomplete conflict choices keep preview unresolved', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, []);

        assert.strictEqual(resolved.fullyResolved, false);
        assert.strictEqual(resolved.composedContent, null);
        assert.ok(resolved.unresolvedDeclarationCount >= 1);
    });

    await runTest('source-only method additions auto-resolve without conflict', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const handleRefresh = preview.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:handleRefresh'
        );

        assert.strictEqual(
            handleRefresh.status,
            DECLARATION_STATUS.AUTO_RESOLVED
        );
        assert.strictEqual(handleRefresh.selectedSide, 'SOURCE');
    });

    await runTest('composed output preserves inter-member gap trivia literally', async () => {
        const base = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    one() {}
    two() {}
}
`;
        const source = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    one() {}

    // keep-gap
    two() { return 1; }
}
`;
        const dest = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    one() {}

    // keep-gap
    two() { return 2; }
}
`;
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: base,
            sourceContent: source,
            destinationContent: dest,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const resolved = applyJavaScriptDeclarationResolutions(preview, [
            {
                declarationId:
                    'class:CustomerDashboard:instance:method:two',
                strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
            }
        ]);

        assert.strictEqual(resolved.fullyResolved, true);
        assert.ok(resolved.composedContent.includes('// keep-gap'));
    });

    await runTest('unilateral declaration deletion requires explicit approval', async () => {
        const base = BASE_JS;
        const source = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    calculateTotal() {
        return 0;
    }
}
`;
        const dest = BASE_JS;

        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: base,
            sourceContent: source,
            destinationContent: dest,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        const loadCustomers = preview.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:loadCustomers'
        );

        assert.strictEqual(
            loadCustomers.status,
            DECLARATION_STATUS.DELETION_PENDING
        );
        assert.strictEqual(preview.fullyResolved, false);
    });

    await runTest('duplicate and invalid resolution requests are rejected', async () => {
        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: BASE_JS,
            sourceContent: SOURCE_JS,
            destinationContent: DEST_JS,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        assert.throws(
            () =>
                applyJavaScriptDeclarationResolutions(preview, [
                    {
                        declarationId:
                            'class:CustomerDashboard:instance:method:calculateTotal',
                        strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
                    },
                    {
                        declarationId:
                            'class:CustomerDashboard:instance:method:calculateTotal',
                        strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_DESTINATION
                    }
                ]),
            (error) =>
                error instanceof LwcMergeJavaScriptMethodError &&
                error.code === JS_METHOD_ERROR.DUPLICATE_RESOLUTION
        );

        assert.throws(
            () =>
                applyJavaScriptDeclarationResolutions(preview, [
                    {
                        declarationId:
                            'class:CustomerDashboard:instance:method:handleRefresh',
                        strategy: METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
                    }
                ]),
            (error) =>
                error instanceof LwcMergeJavaScriptMethodError &&
                error.code === JS_METHOD_ERROR.INVALID_RESOLUTION
        );
    });

    await runTest('crlf fixtures prefer exact source bytes when composed text matches', async () => {
        const crlfBase =
            'import { LightningElement } from \'lwc\';\r\n\r\n' +
            'export default class CustomerDashboard extends LightningElement {\r\n' +
            '    one() {}\r\n' +
            '}\r\n';
        const crlfSource = crlfBase.replace('one() {}', 'one() { return 1; }');

        const preview = buildLwcJavaScriptMethodPreview({
            baseContent: crlfBase,
            sourceContent: crlfSource,
            destinationContent: crlfBase,
            metadataName: 'customerDashboard',
            relativePath: 'customerDashboard.js'
        });

        assert.strictEqual(preview.fullyResolved, true);
        assert.ok(preview.composedContent.includes('\r\n'));
        assert.strictEqual(
            preview.composedSha256,
            sha256Buffer(Buffer.from(preview.composedContent, 'utf8'))
        );
    });

    await runTest('unresolved main javascript does not expose proposed file bytes', async () => {
        const result = await mergeLwcFile({
            fileInventory: {
                relativePath:
                    'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                selectedForDeployment: true,
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            },
            baseLoaded: loadedFromText(BASE_JS),
            sourceLoaded: loadedFromText(SOURCE_JS),
            destinationLoaded: loadedFromText(DEST_JS),
            metadataName: 'customerDashboard'
        });

        assert.strictEqual(result.proposedBytes, null);
    });

    await runTest('mergeLwcFile keeps method merge required for declaration conflicts', async () => {
        const result = await mergeLwcFile({
            fileInventory: {
                relativePath:
                    'force-app/main/default/lwc/customerDashboard/customerDashboard.js',
                bundleRelativePath: 'customerDashboard.js',
                fileType: 'javascript',
                selectedForDeployment: true,
                changeClassification:
                    CHANGE_CLASSIFICATION.BOTH_MODIFIED_DIFFERENTLY
            },
            baseLoaded: loadedFromText(BASE_JS),
            sourceLoaded: loadedFromText(SOURCE_JS),
            destinationLoaded: loadedFromText(DEST_JS),
            metadataName: 'customerDashboard'
        });

        assert.strictEqual(
            result.publicResult.resolutionStatus,
            RESOLUTION_STATUS.METHOD_MERGE_REQUIRED
        );
        assert.strictEqual(result.publicResult.requiresMethodMerge, true);
        assert.strictEqual(
            result.publicResult.conflict.kind,
            CONFLICT_KIND.METHOD_MERGE_REQUIRED
        );
        assert.ok(result.publicResult.methodMergePreview);
    });

    await runTest('ordering conflict detector reports member reorder divergences', async () => {
        const { detectRelativeOrderingConflicts } = require('./lwcMergeJavaScriptMethod.service');

        const toAnalysis = (ids) => ({
            declarations: ids.map((declarationId, start) => ({
                declarationId,
                start
            }))
        });

        const conflicts = detectRelativeOrderingConflicts(
            toAnalysis(['decl:a', 'decl:b', 'decl:c']),
            toAnalysis(['decl:c', 'decl:a', 'decl:b'])
        );

        assert.ok(conflicts.length >= 1);
    });
}

main()
    .then(() => {
        console.log(
            `lwcMergeJavaScriptMethod.service.test.js: ${passCount} passed, ${failCount} failed`
        );
    })
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });