'use strict';

const MAX_SALESFORCE_INTENT_ID_LENGTH = 128;
const SALESFORCE_INTENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizeSalesforceIntentId(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }

    const trimmed = String(value).trim();

    if (!trimmed.length) {
        return null;
    }

    if (trimmed.length > MAX_SALESFORCE_INTENT_ID_LENGTH) {
        throw new Error('salesforceIntentId exceeds maximum length.');
    }

    if (!SALESFORCE_INTENT_ID_PATTERN.test(trimmed)) {
        throw new Error('salesforceIntentId format is invalid.');
    }

    return trimmed;
}

function extractOptionalSalesforceIntentId(body = {}, errorFactory) {
    if (body.salesforceIntentId === undefined || body.salesforceIntentId === null) {
        return null;
    }

    try {
        return normalizeSalesforceIntentId(body.salesforceIntentId);
    } catch (error) {
        if (typeof errorFactory === 'function') {
            throw errorFactory(error.message);
        }

        throw error;
    }
}

function registerSalesforceIntentAssociation(index = {}, intentId, backendOperationId) {
    if (!intentId || !backendOperationId) {
        return { ...index };
    }

    const existing = index[intentId];

    if (existing && existing !== backendOperationId) {
        return {
            conflict: true,
            existingBackendOperationId: existing,
            requestedBackendOperationId: backendOperationId
        };
    }

    return {
        conflict: false,
        index: {
            ...index,
            [intentId]: backendOperationId
        }
    };
}

module.exports = {
    MAX_SALESFORCE_INTENT_ID_LENGTH,
    SALESFORCE_INTENT_ID_PATTERN,
    normalizeSalesforceIntentId,
    extractOptionalSalesforceIntentId,
    registerSalesforceIntentAssociation
};