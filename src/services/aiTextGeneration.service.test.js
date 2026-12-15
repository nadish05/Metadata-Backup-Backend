'use strict';

const assert = require('assert');
const {
    generateWithGeminiRetry,
    generateAiText
} = require('./aiTextGeneration.service');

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

function rateLimitClient() {
    return {
        models: {
            generateContent: async () => {
                const error = new Error('429 Too Many Requests');
                error.status = 429;
                throw error;
            }
        }
    };
}

async function main() {
    await run('Gemini 429 without opt-in keeps original error', async () => {
        await assert.rejects(
            () =>
                generateWithGeminiRetry('prompt', {
                    client: rateLimitClient()
                }),
            (error) => error.code !== 'AI_RATE_LIMITED'
        );
    });

    await run('Gemini 429 with opt-in sets AI_RATE_LIMITED', async () => {
        await assert.rejects(
            () =>
                generateWithGeminiRetry('prompt', {
                    classifyGeminiRateLimit429: true,
                    client: rateLimitClient()
                }),
            (error) => error.code === 'AI_RATE_LIMITED'
        );
    });

    await run('generateAiText forwards opt-in classification', async () => {
        await assert.rejects(
            () =>
                generateAiText('prompt', {
                    classifyGeminiRateLimit429: true,
                    client: rateLimitClient()
                }),
            (error) => error.code === 'AI_RATE_LIMITED'
        );
    });

    await run('generateAiText without opt-in does not classify 429', async () => {
        await assert.rejects(
            () =>
                generateAiText('prompt', {
                    client: rateLimitClient()
                }),
            (error) => error.code !== 'AI_RATE_LIMITED'
        );
    });

    console.log(`aiTextGeneration tests: ${pass} passed, ${fail} failed`);
}

main();