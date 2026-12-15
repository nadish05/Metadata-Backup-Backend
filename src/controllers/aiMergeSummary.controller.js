'use strict';

const { ApexMergeError } = require('../services/apexMerge/apexMerge.errors');
const { LwcMergeSessionError } = require('../services/lwcMerge/lwcMergeSession.errors');
const {
    MERGE_AI_SUMMARY_ERROR,
    MergeAiSummaryError
} = require('../services/merge/mergeAiSummary.errors');
const {
    generateMergeAiSummary
} = require('../services/merge/mergeAiSummary.service');

function mapMergeInboundError(error) {
    if (error instanceof MergeAiSummaryError) {
        return {
            httpStatus: error.httpStatus || 400,
            body: {
                success: false,
                mergeAiSummary: {
                    generated: false,
                    errorCode: error.code,
                    message: error.message,
                    details: error.details || null
                }
            }
        };
    }

    if (error instanceof ApexMergeError || error instanceof LwcMergeSessionError) {
        return {
            httpStatus: 400,
            body: {
                success: false,
                mergeAiSummary: {
                    generated: false,
                    errorCode: MERGE_AI_SUMMARY_ERROR.UNAUTHORIZED,
                    message: error.message
                }
            }
        };
    }

    return {
        httpStatus: 500,
        body: {
            success: false,
            mergeAiSummary: {
                generated: false,
                errorCode: MERGE_AI_SUMMARY_ERROR.AI_UNAVAILABLE,
                message: 'AI merge summary request failed.'
            }
        }
    };
}

async function postMergeAiSummary(req, res) {
    try {
        const result = await generateMergeAiSummary(req.body || {});

        if (result.success === false) {
            const code = result.mergeAiSummary?.errorCode;
            const status =
                code === MERGE_AI_SUMMARY_ERROR.AI_RATE_LIMITED
                    ? 429
                    : code === MERGE_AI_SUMMARY_ERROR.AI_TIMEOUT ||
                        code === MERGE_AI_SUMMARY_ERROR.CONTEXT_PREP_TIMEOUT
                      ? 504
                      : code === MERGE_AI_SUMMARY_ERROR.PUBLICATION_OBSOLETE ||
                          code === MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE ||
                          code === MERGE_AI_SUMMARY_ERROR.REVISION_MISMATCH ||
                          code === MERGE_AI_SUMMARY_ERROR.COMMIT_MISMATCH
                        ? 409
                        : code === MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE ||
                            code === MERGE_AI_SUMMARY_ERROR.CONTEXT_UNAVAILABLE
                          ? 422
                          : 503;

            return res.status(status).json(result);
        }

        return res.json(result);
    } catch (error) {
        console.error('MERGE AI SUMMARY ERROR');
        console.error(error?.message || error);
        const mapped = mapMergeInboundError(error);
        return res.status(mapped.httpStatus).json(mapped.body);
    }
}

module.exports = {
    postMergeAiSummary
};