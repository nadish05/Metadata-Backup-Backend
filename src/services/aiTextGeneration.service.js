/**
 * Shared GPT / Gemini text generation used by Comparison AI Summary,
 * Metadata Difference Explanation, and the Deployment AI Resolution Layer.
 *
 * Single client entry point — do not instantiate parallel AI clients elsewhere.
 */

const { GoogleGenAI } = require('@google/genai');
const OpenAI = require('openai');

async function generateWithGeminiRetry(prompt, options = {}) {
    const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
    const model = options.model || 'gemini-2.5-flash';
    const ai = options.client || new GoogleGenAI({ apiKey });

    for (let i = 0; i < 3; i++) {
        try {
            const response = await ai.models.generateContent({
                model,
                contents: prompt
            });

            return typeof response?.text === 'string'
                ? response.text
                : typeof response?.text === 'function'
                  ? response.text()
                  : String(response?.text || '');
        } catch (error) {
            console.error(`Attempt ${i + 1} failed`, error.message);

            const status =
                error?.status ||
                error?.statusCode ||
                error?.response?.status ||
                null;

            const looksLikeRateLimit =
                status === 429 ||
                String(error?.message || '').includes('429') ||
                /rate limit/i.test(String(error?.message || ''));

            if (looksLikeRateLimit && options.classifyGeminiRateLimit429 === true) {
                const rateError = new Error('Gemini provider rate limited.');
                rateError.code = 'AI_RATE_LIMITED';
                throw rateError;
            }

            if (looksLikeRateLimit) {
                throw error;
            }

            if (error.message?.includes('503') && i < 2) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
                continue;
            }

            throw error;
        }
    }

    return '';
}

async function generateWithOpenAI(prompt, options = {}) {
    const apiKey = options.apiKey || process.env.OPENAI_API_KEY;
    const model = options.model || 'gpt-4o-mini';
    const openai = options.client || new OpenAI({ apiKey });

    const request = openai.chat.completions.create({
        model,
        messages: [
            {
                role: 'user',
                content: prompt
            }
        ]
    });

    const response = options.timeoutMs
        ? await withGenerationTimeout(options.timeoutMs, request)
        : await request;

    return response?.choices?.[0]?.message?.content || '';
}

async function withGenerationTimeout(timeoutMs, promise) {
    const ms = Number(timeoutMs);

    if (!Number.isFinite(ms) || ms <= 0) {
        return promise;
    }

    let timer = null;

    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = new Error(`AI generation timed out after ${ms}ms.`);
                    error.code = 'AI_TIMEOUT';
                    reject(error);
                }, ms);
            })
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

/**
 * Generate plain text from the shared OpenAI / Gemini clients.
 *
 * @param {string} prompt
 * @param {{ provider?: string, model?: string, apiKey?: string, client?: object }} [options]
 * @returns {Promise<{ text: string, provider: string }>}
 */
async function generateAiText(prompt, options = {}) {
    const execute = async () => {
        const provider = String(options.provider || options.model || 'gemini')
            .trim()
            .toLowerCase();

        if (
            provider === 'openai' ||
            provider === 'gpt' ||
            provider === 'gpt-4o-mini'
        ) {
            const text = await generateWithOpenAI(prompt, options);
            return { text, provider: 'openai', model: options.model || 'gpt-4o-mini' };
        }

        const model = options.model || 'gemini-2.5-flash';
        const text = await generateWithGeminiRetry(prompt, { ...options, model });
        return { text, provider: 'gemini', model };
    };

    if (options.timeoutMs) {
        return withGenerationTimeout(options.timeoutMs, execute());
    }

    return execute();
}

module.exports = {
    generateAiText,
    generateWithOpenAI,
    generateWithGeminiRetry
};
