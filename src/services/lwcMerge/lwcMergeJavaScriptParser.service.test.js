'use strict';

const assert = require('assert');

let parserAvailable = true;

try {
    require.resolve('@babel/parser');
} catch (error) {
    parserAvailable = false;
}

const {
    parseJavaScriptModule,
    analyzeLwcJavaScript,
    LwcMergeJavaScriptError,
    JS_PARSE_ERROR,
    PARSER_PLUGINS
} = parserAvailable
    ? require('./lwcMergeJavaScriptParser.service')
    : {};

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

const LWC_FIXTURE = `import { LightningElement, api, wire, track } from 'lwc';
import getCustomers from '@salesforce/apex/CustomerController.getCustomers';

export default class CustomerDashboard extends LightningElement {
    @api recordId;
    @track customers = [];
    total = 0;

    @wire(getCustomers, { recordId: '$recordId' })
    wiredCustomers({ data, error }) {
        if (data) {
            this.customers = data;
        }
    }

  async loadCustomers() {
        return this.customers;
    }

    get formattedTotal() {
        return \`$\${this.total}\`;
    }

    set formattedTotal(value) {
        this.total = Number(value);
    }

    handleRefresh = () => {
        return 'refresh';
    };

  // Unicode marker \u00A9 comment
    calculateTotal() {
        return this.total;
    }
}
`;

async function main() {
    if (!parserAvailable) {
        console.error(
            'SKIP: @babel/parser is not installed. Run: npm install --save-prod --save-exact @babel/parser@7.29.15'
        );
        process.exitCode = 1;
        return;
    }

    await runTest('parser plugins stay minimal for LWC fixtures', async () => {
        assert.ok(PARSER_PLUGINS.includes('decorators-legacy'));
        assert.ok(PARSER_PLUGINS.includes('classProperties'));
        assert.ok(!PARSER_PLUGINS.includes('topLevelAwait'));
    });

    await runTest('parse representative LWC javascript with decorators and class fields', async () => {
        const ast = parseJavaScriptModule(LWC_FIXTURE, 'customerDashboard.js');

        assert.strictEqual(ast.program.sourceType, 'module');
        assert.ok(ast.program.body.length >= 2);
    });

    await runTest('analyze extracts imports methods properties and source ranges', async () => {
        const analysis = analyzeLwcJavaScript({
            content: LWC_FIXTURE,
            filePath: 'customerDashboard.js',
            metadataName: 'customerDashboard'
        });

        assert.strictEqual(analysis.metadataName, 'CustomerDashboard');
        const byId = new Map(
            analysis.declarations.map((item) => [item.declarationId, item])
        );

        assert.ok(
            analysis.declarations.some((item) =>
                item.declarationId.startsWith('module:import:lwc:')
            )
        );
        assert.ok(
            byId.has(
                'class:CustomerDashboard:instance:method:calculateTotal'
            )
        );
        assert.ok(
            byId.has(
                'class:CustomerDashboard:instance:arrow:handleRefresh'
            )
        );

        const calculateTotal = byId.get(
            'class:CustomerDashboard:instance:method:calculateTotal'
        );
        assert.ok(calculateTotal.text.includes('calculateTotal'));
        assert.ok(calculateTotal.start < calculateTotal.end);
        assert.ok(calculateTotal.text.includes('// Unicode marker'));
        assert.ok(calculateTotal.text.includes('\u00A9'));

        const handleRefresh = byId.get(
            'class:CustomerDashboard:instance:arrow:handleRefresh'
        );
        const loadCustomers = byId.get(
            'class:CustomerDashboard:instance:method:loadCustomers'
        );
        assert.ok(!handleRefresh.text.includes('// Unicode marker'));
        assert.ok(
            loadCustomers.end <= calculateTotal.start ||
                !calculateTotal.text.includes('async loadCustomers')
        );
    });

    await runTest('leading comments on first import include license header text', async () => {
        const licensed = `/** @license Apache-2.0 */\n${LWC_FIXTURE}`;
        const analysis = analyzeLwcJavaScript({
            content: licensed,
            filePath: 'customerDashboard.js',
            metadataName: 'customerDashboard'
        });

        const firstImport = analysis.declarations.find(
            (item) => item.kind === 'IMPORT'
        );

        assert.ok(firstImport.text.includes('@license Apache-2.0'));
    });

    await runTest('invalid javascript is rejected with error recovery disabled', async () => {
        assert.throws(
            () => parseJavaScriptModule('export default class { broken', 'broken.js'),
            (error) =>
                error instanceof LwcMergeJavaScriptError &&
                error.code === JS_PARSE_ERROR.PARSE_FAILED
        );
    });

    await runTest('class body gaps materialize as stable source gap declarations', async () => {
        const content = `import { LightningElement } from 'lwc';

export default class CustomerDashboard extends LightningElement {
    first() {}

    // gap-owner
    second() {}
}
`;
        const analysis = analyzeLwcJavaScript({
            content,
            filePath: 'customerDashboard.js',
            metadataName: 'customerDashboard'
        });

        const gap = analysis.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:gap:before:class:CustomerDashboard:instance:method:second'
        );
        const second = analysis.declarations.find(
            (item) =>
                item.declarationId ===
                'class:CustomerDashboard:instance:method:second'
        );

        assert.ok(gap);
        assert.strictEqual(gap.kind, 'SOURCE_GAP');
        assert.ok(gap.text.includes('\n'));
        assert.ok(second.text.includes('// gap-owner'));
        assert.ok(!gap.text.includes('// gap-owner'));
    });

    await runTest('apex parser dependency remains available alongside javascript parser', async () => {
        const { ApexParserFactory } = require('@apexdevtools/apex-parser');

        assert.ok(typeof ApexParserFactory === 'function');
    });
}

main()
    .then(() => {
        console.log(
            `lwcMergeJavaScriptParser.service.test.js: ${passCount} passed, ${failCount} failed`
        );
    })
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });