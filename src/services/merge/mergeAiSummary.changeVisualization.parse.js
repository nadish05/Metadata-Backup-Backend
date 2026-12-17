'use strict';

const DELIMITER_START = '<<<CHANGE_VISUALIZATION_JSON>>>';
const DELIMITER_END = '<<<END_CHANGE_VISUALIZATION_JSON>>>';
const MAX_NARRATIVE_FIELD_CHARS = 240;
const NARRATIVE_FIELDS = [
    'sourceBehavior',
    'destinationBehavior',
    'mergedBehavior',
    'businessImpact'
];

function stripUnsafeText(value) {
    if (value == null) {
        return null;
    }

    let text = String(value).replace(/\0/g, '').trim();

    if (!text) {
        return null;
    }

    text = text.replace(/<[^>]*>/g, '');
    text = text.replace(/\s+/g, ' ').trim();

    if (text.length > MAX_NARRATIVE_FIELD_CHARS) {
        return null;
    }

    return text;
}

function splitAiResponse(rawText) {
    const raw = String(rawText ?? '');
    const startIdx = raw.indexOf(DELIMITER_START);

    if (startIdx === -1) {
        return {
            summaryText: raw.trim(),
            appendixRaw: null,
            appendixPresent: false
        };
    }

    const summaryText = raw.slice(0, startIdx).trim();
    let remainder = raw.slice(startIdx + DELIMITER_START.length);
    const endIdx = remainder.indexOf(DELIMITER_END);
    const appendixRaw =
        endIdx === -1 ? remainder.trim() : remainder.slice(0, endIdx).trim();

    return {
        summaryText,
        appendixRaw,
        appendixPresent: true,
        delimiterClosed: endIdx !== -1
    };
}

function parseNarrativeAppendix(appendixRaw, allowedChangeIds) {
    const result = {
        narrativesById: new Map(),
        rejectedUnknownIds: 0,
        rejectedDuplicates: 0,
        rejectedInvalidEntries: 0,
        parseError: null
    };

    if (!appendixRaw) {
        return result;
    }

    let parsed;

    try {
        parsed = JSON.parse(appendixRaw);
    } catch (error) {
        result.parseError = 'JSON_PARSE_FAILED';
        return result;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        result.parseError = 'JSON_SHAPE_INVALID';
        return result;
    }

    const rows = parsed.narratives;

    if (rows == null) {
        result.parseError = 'MISSING_NARRATIVES_ARRAY';
        return result;
    }

    if (!Array.isArray(rows)) {
        result.parseError = 'NARRATIVES_NOT_ARRAY';
        return result;
    }

    for (const entry of rows) {
        if (!entry || typeof entry !== 'object') {
            result.rejectedInvalidEntries += 1;
            continue;
        }

        const changeId = String(entry.changeId || '').trim();

        if (!changeId || !allowedChangeIds.has(changeId)) {
            result.rejectedUnknownIds += 1;
            continue;
        }

        if (result.narrativesById.has(changeId)) {
            result.rejectedDuplicates += 1;
            continue;
        }

        const narrative = {};

        for (const field of NARRATIVE_FIELDS) {
            if (entry[field] === undefined || entry[field] === null) {
                narrative[field] = null;
                continue;
            }

            if (typeof entry[field] !== 'string' && typeof entry[field] !== 'number') {
                result.rejectedInvalidEntries += 1;
                narrative[field] = null;
                continue;
            }

            narrative[field] = stripUnsafeText(entry[field]);
        }

        result.narrativesById.set(changeId, narrative);
    }

    return result;
}

function evidenceAllowsField(evidenceState) {
    return evidenceState === 'AVAILABLE' || evidenceState === 'TRUNCATED';
}

function clampNarrativeForEvidence(narrative, evidence) {
    const next = { ...narrative };

    for (const field of NARRATIVE_FIELDS) {
        const sideKey =
            field === 'sourceBehavior'
                ? 'source'
                : field === 'destinationBehavior'
                  ? 'destination'
                  : field === 'mergedBehavior'
                    ? 'proposed'
                    : null;

        if (sideKey && !evidenceAllowsField(evidence?.[sideKey])) {
            next[field] = null;
        }
    }

    if (
        evidence?.source === 'OMITTED' ||
        evidence?.destination === 'OMITTED' ||
        evidence?.proposed === 'OMITTED'
    ) {
        for (const field of NARRATIVE_FIELDS) {
            if (next[field]) {
                next[field] = null;
            }
        }
    }

    return next;
}

function computeNarrativeStatus(items) {
    if (!items.length) {
        return 'SKIPPED';
    }

    let anyNarrative = false;
    let allComplete = true;

    for (const item of items) {
        const narrative = item.narrative || {};
        const fields = NARRATIVE_FIELDS.filter((field) => {
            const sideKey =
                field === 'sourceBehavior'
                    ? 'source'
                    : field === 'destinationBehavior'
                      ? 'destination'
                      : field === 'mergedBehavior'
                        ? 'proposed'
                        : null;

            if (sideKey && !evidenceAllowsField(item.evidence?.[sideKey])) {
                return false;
            }

            return true;
        });

        const populated = fields.filter((field) => narrative[field]);

        if (populated.length > 0) {
            anyNarrative = true;
        }

        const requiredImpact = fields.length > 0;
        const hasImpact = Boolean(narrative.businessImpact);
        const hasCore =
            populated.length >=
            Math.min(2, fields.filter((f) => f !== 'businessImpact').length);

        if (requiredImpact && (!hasCore || !hasImpact)) {
            allComplete = false;
        }
    }

    if (!anyNarrative) {
        return 'SKIPPED';
    }

    return allComplete ? 'COMPLETE' : 'PARTIAL';
}

function mergeVisualizationNarratives(indexItems, parseResult) {
    const allowedIds = new Set(indexItems.map((entry) => entry.changeId));
    const parsed = parseNarrativeAppendix(parseResult.appendixRaw, allowedIds);

    const items = indexItems.map((item) => {
        const fromAi = parsed.narrativesById.get(item.changeId);
        const narrative = clampNarrativeForEvidence(
            fromAi || {
                sourceBehavior: null,
                destinationBehavior: null,
                mergedBehavior: null,
                businessImpact: null
            },
            item.evidence
        );

        return {
            ...item,
            narrative
        };
    });

    return {
        items,
        parseMeta: parsed,
        narrativeStatus: computeNarrativeStatus(items)
    };
}

function processProposedAiVisualizationResponse(rawAiText, indexItems) {
    const split = splitAiResponse(rawAiText);

    if (!indexItems?.length) {
        return {
            summaryText: split.summaryText || String(rawAiText || '').trim(),
            changeVisualization: null
        };
    }

    const merged = mergeVisualizationNarratives(indexItems, split);
    const hasRecoverableReport =
        split.summaryText.length > 0 &&
        /Executive Summary:/i.test(split.summaryText);

    if (!hasRecoverableReport && split.appendixPresent && !split.summaryText) {
        return {
            summaryText: String(rawAiText || '').trim(),
            changeVisualization: null,
            reportRecoveryFailed: true
        };
    }

    const coverage = indexItems._coverage || {
        totalEligibleItems: indexItems.length,
        includedItems: indexItems.length,
        omittedItems: 0
    };

    const changeVisualization = {
        schemaVersion: 1,
        narrativeStatus: merged.narrativeStatus,
        items: merged.items.map((entry) => {
            const copy = { ...entry };
            delete copy._sortKey;
            return copy;
        }),
        coverage
    };

    if (
        merged.narrativeStatus === 'SKIPPED' &&
        (merged.parseMeta.parseError ||
            (split.appendixPresent && !split.delimiterClosed))
    ) {
        changeVisualization.narrativeStatus = 'SKIPPED';
    }

    return {
        summaryText: split.summaryText,
        changeVisualization
    };
}

module.exports = {
    DELIMITER_START,
    DELIMITER_END,
    MAX_NARRATIVE_FIELD_CHARS,
    NARRATIVE_FIELDS,
    splitAiResponse,
    parseNarrativeAppendix,
    mergeVisualizationNarratives,
    processProposedAiVisualizationResponse,
    stripUnsafeText,
    clampNarrativeForEvidence,
    computeNarrativeStatus
};