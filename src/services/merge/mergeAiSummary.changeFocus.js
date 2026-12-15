'use strict';

/**
 * Deterministic change-focused excerpt selection for Merge AI PROPOSED context.
 * Uses line-aligned comparison only — no AST merge engine, no external diff libs.
 */

const MAX_LINES_FOR_DIFF = 4_000;
const CONTEXT_LINES = 3;
const MAX_CHANGE_HUNKS = 24;

const EXCERPT_MODE = Object.freeze({
    COMPLETE: 'COMPLETE',
    CHANGE_FOCUSED: 'CHANGE_FOCUSED',
    PREFIX_TRUNCATED: 'PREFIX_TRUNCATED',
    EMPTY: 'EMPTY'
});

const LINE_COMPARISON = Object.freeze({
    IDENTICAL: 'IDENTICAL',
    DIFFERENT: 'DIFFERENT',
    UNAVAILABLE: 'UNAVAILABLE',
    NOT_COMPARED: 'NOT_COMPARED'
});

function splitLines(text) {
    return String(text ?? '').replace(/\r\n/g, '\n').split('\n');
}

function joinLines(lines) {
    return lines.join('\n');
}

function lineTextsEqual(left, right) {
    const a = splitLines(left);
    const b = splitLines(right);

    if (a.length !== b.length) {
        return false;
    }

    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) {
            return false;
        }
    }

    return true;
}

const MAX_LCS_ALIGN_LINES = 600;

function markDifferingLineIndexes(leftText, rightText) {
    const left = splitLines(leftText);
    const right = splitLines(rightText);
    const maxScan = Math.min(Math.max(left.length, right.length), MAX_LINES_FOR_DIFF);
    const changed = new Set();

    for (let i = 0; i < maxScan; i += 1) {
        const leftLine = i < left.length ? left[i] : null;
        const rightLine = i < right.length ? right[i] : null;

        if (leftLine !== rightLine) {
            changed.add(i);
        }
    }

    return {
        changed,
        lineCount: Math.max(left.length, right.length),
        capped: maxScan < Math.max(left.length, right.length)
    };
}

/**
 * Line-level LCS alignment — marks unmatched lines on the left text as changed.
 * Avoids treating every line after a single insert/delete as changed (index skew).
 */
function markAlignedChangedIndexesOnLeft(leftText, rightText) {
    const left = splitLines(leftText);
    const right = splitLines(rightText);

    if (Math.max(left.length, right.length) > MAX_LCS_ALIGN_LINES) {
        const fallback = markDifferingLineIndexes(leftText, rightText);

        return { changed: fallback.changed, capped: fallback.capped, aligned: false };
    }

    const n = left.length;
    const m = right.length;
    const dp = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));

    for (let i = 1; i <= n; i += 1) {
        for (let j = 1; j <= m; j += 1) {
            if (left[i - 1] === right[j - 1]) {
                dp[i][j] = dp[i - 1][j - 1] + 1;
            } else {
                dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
            }
        }
    }

    const changed = new Set();
    let i = n;
    let j = m;

    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && left[i - 1] === right[j - 1]) {
            i -= 1;
            j -= 1;
        } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
            j -= 1;
        } else {
            changed.add(i - 1);
            i -= 1;
        }
    }

    return { changed, capped: false, aligned: true };
}

function mergeChangedIndexSets(...sets) {
    const merged = new Set();

    for (const set of sets) {
        for (const index of set || []) {
            merged.add(index);
        }
    }

    return merged;
}

function expandWithContext(changedIndexes, lineCount, contextLines = CONTEXT_LINES) {
    const ranges = [];

    for (const index of Array.from(changedIndexes).sort((a, b) => a - b)) {
        const start = Math.max(0, index - contextLines);
        const end = Math.min(lineCount - 1, index + contextLines);

        if (!ranges.length) {
            ranges.push({ start, end });
            continue;
        }

        const last = ranges[ranges.length - 1];

        if (start <= last.end + 1) {
            last.end = Math.max(last.end, end);
        } else {
            ranges.push({ start, end });
        }
    }

    return ranges;
}

function mergePriorityRanges(primaryRanges, priorityRanges) {
    const combined = [...primaryRanges, ...priorityRanges].sort((a, b) => a.start - b.start);
    const merged = [];

    for (const range of combined) {
        if (!merged.length) {
            merged.push({ ...range });
            continue;
        }

        const last = merged[merged.length - 1];

        if (range.start <= last.end + 1) {
            last.end = Math.max(last.end, range.end);
        } else {
            merged.push({ ...range });
        }
    }

    return merged;
}

function lineRangesToHints(lineRanges) {
    return lineRanges.map((range) => ({
        startLine: range.start + 1,
        endLine: range.end + 1
    }));
}

function extractRangesFromLines(lines, ranges, maxChars) {
    const parts = [];
    let used = 0;
    let included = 0;

    for (const range of ranges) {
        if (included >= MAX_CHANGE_HUNKS) {
            break;
        }

        const slice = lines.slice(range.start, range.end + 1);
        const block = slice.join('\n');
        const prefix = parts.length ? '\n// …[region omitted]…\n' : '';
        const next = `${prefix}${block}`;

        if (used + next.length > maxChars) {
            const remaining = maxChars - used - prefix.length;

            if (remaining > 80) {
                parts.push(`${prefix}${block.slice(0, remaining)}\n…[truncated]`);
            }

            break;
        }

        parts.push(next);
        used += next.length;
        included += 1;
    }

    let text = parts.join('');

    if (text.length > maxChars) {
        text = `${text.slice(0, Math.max(0, maxChars - 16))}\n…[truncated]`;
    }

    return {
        text,
        truncated:
            included < ranges.length ||
            parts.some((part) => part.includes('[truncated]')) ||
            text.length < joinLines(lines).length,
        regionsIncluded: included,
        regionsTotal: ranges.length
    };
}

function compareSidesAgainstProposed(proposedText, sourceText, destinationText) {
    const proposed = String(proposedText ?? '');
    const source = sourceText === undefined || sourceText === null ? null : String(sourceText);
    const destination =
        destinationText === undefined || destinationText === null ? null : String(destinationText);

    return {
        sourceVsProposed: source === null
            ? LINE_COMPARISON.UNAVAILABLE
            : lineTextsEqual(source, proposed)
              ? LINE_COMPARISON.IDENTICAL
              : LINE_COMPARISON.DIFFERENT,
        destinationVsProposed:
            destination === null
                ? LINE_COMPARISON.UNAVAILABLE
                : lineTextsEqual(destination, proposed)
                  ? LINE_COMPARISON.IDENTICAL
                  : LINE_COMPARISON.DIFFERENT
    };
}

function priorityLineRangesForTextHints(text, hints = []) {
    const lines = splitLines(text);
    const ranges = [];

    for (const hint of hints) {
        const needle = String(hint || '').trim();

        if (!needle) {
            continue;
        }

        for (let i = 0; i < lines.length; i += 1) {
            if (lines[i].includes(needle)) {
                ranges.push({
                    start: Math.max(0, i - CONTEXT_LINES),
                    end: Math.min(lines.length - 1, i + CONTEXT_LINES)
                });
            }
        }
    }

    return mergePriorityRanges([], ranges);
}

/**
 * Build a bounded excerpt for one side of a three-way file/class comparison.
 *
 * @param {object} params
 * @param {string} params.text - Side text to excerpt (often proposed for proposed-side; source/dest for git sides)
 * @param {number} params.maxChars
 * @param {string|null} [params.sourceText]
 * @param {string|null} [params.destinationText]
 * @param {string|null} [params.proposedText] - When excerpting source/dest, compare against proposed
 * @param {string[]} [params.priorityHints] - Substrings to prefer (method names, conflict regions)
 * @param {'PROPOSED'|'SOURCE'|'DESTINATION'} [params.sideRole]
 */
function buildChangeFocusedExcerpt(params = {}) {
    const text = String(params.text ?? '');
    const maxChars = Number(params.maxChars) > 0 ? Number(params.maxChars) : 4_000;
    const sourceText = params.sourceText ?? null;
    const destinationText = params.destinationText ?? null;
    const proposedText =
        params.proposedText === undefined || params.proposedText === null
            ? text
            : String(params.proposedText);
    const priorityHints = Array.isArray(params.priorityHints) ? params.priorityHints : [];
    const sideRole = String(params.sideRole || 'PROPOSED').toUpperCase();

    const comparisons = compareSidesAgainstProposed(
        proposedText,
        sourceText,
        destinationText
    );

    if (!text.length) {
        return {
            excerpt: '',
            excerptMode: EXCERPT_MODE.EMPTY,
            truncated: false,
            comparisons,
            changeRegions: [],
            lineDiffCapped: false
        };
    }

    if (text.length <= maxChars) {
        return {
            excerpt: text,
            excerptMode: EXCERPT_MODE.COMPLETE,
            truncated: false,
            comparisons,
            changeRegions: [],
            lineDiffCapped: false
        };
    }

    const lines = splitLines(text);
    let changedIndexes = new Set();
    let lineDiffCapped = false;

    if (sideRole === 'SOURCE') {
        const vsProposed = markAlignedChangedIndexesOnLeft(text, proposedText);
        changedIndexes = vsProposed.changed;
        lineDiffCapped = vsProposed.capped;
    } else if (sideRole === 'DESTINATION') {
        const vsProposed = markAlignedChangedIndexesOnLeft(text, proposedText);
        changedIndexes = vsProposed.changed;
        lineDiffCapped = vsProposed.capped;
    } else {
        const vsSource =
            sourceText !== null
                ? markAlignedChangedIndexesOnLeft(text, sourceText)
                : { changed: new Set(), capped: false };
        const vsDest =
            destinationText !== null
                ? markAlignedChangedIndexesOnLeft(text, destinationText)
                : { changed: new Set(), capped: false };

        changedIndexes = mergeChangedIndexSets(vsSource.changed, vsDest.changed);
        lineDiffCapped = vsSource.capped || vsDest.capped;
    }

    let lineRanges = expandWithContext(changedIndexes, lines.length, CONTEXT_LINES);
    const priorityRanges = priorityLineRangesForTextHints(text, priorityHints);
    lineRanges = mergePriorityRanges(lineRanges, priorityRanges);

    if (!lineRanges.length) {
        const prefix = text.slice(0, maxChars);

        return {
            excerpt: `${prefix}\n…[truncated — no line-diff regions identified; prefix excerpt]`,
            excerptMode: EXCERPT_MODE.PREFIX_TRUNCATED,
            truncated: true,
            comparisons,
            changeRegions: [],
            lineDiffCapped
        };
    }

    const extracted = extractRangesFromLines(lines, lineRanges, maxChars);
    const originalLength = text.length;
    const excerpt = extracted.text;
    const partialByLength = excerpt.length < originalLength;
    const regionsOmittedDueToBudget = extracted.regionsIncluded < extracted.regionsTotal;

    return {
        excerpt,
        excerptMode: EXCERPT_MODE.CHANGE_FOCUSED,
        truncated:
            extracted.truncated ||
            lineDiffCapped ||
            partialByLength ||
            regionsOmittedDueToBudget,
        comparisons,
        changeRegions: lineRangesToHints(lineRanges.slice(0, extracted.regionsIncluded)),
        regionsIncluded: extracted.regionsIncluded,
        regionsTotal: extracted.regionsTotal,
        regionsOmittedDueToBudget,
        lineDiffCapped
    };
}

function recordExcerptLimits(limits, flags, sectionKey) {
    if (!limits) {
        return;
    }

    if (flags.truncated || flags.excerptMode === EXCERPT_MODE.CHANGE_FOCUSED) {
        limits.contextLimited = true;
    }

    if (flags.truncated) {
        limits.truncatedSections.push(sectionKey || 'code_excerpt');
    }

    if (flags.excerptMode === EXCERPT_MODE.CHANGE_FOCUSED) {
        if (!limits.changeFocusedSections) {
            limits.changeFocusedSections = 0;
        }

        limits.changeFocusedSections += 1;
    }

    if (flags.lineDiffCapped) {
        limits.truncatedSections.push('line_diff_capped');
    }
}

function apexMethodPriorityHints(unit) {
    const hints = [];

    if (!unit || unit.mergeMode !== 'METHOD') {
        return hints;
    }

    const methodMerge = unit.methodMerge || {};

    for (const resolution of methodMerge.methodResolutions || []) {
        if (resolution?.methodKey) {
            hints.push(resolution.methodKey);
        }
    }

    for (const summary of methodMerge.conflictSummaries || []) {
        if (summary?.methodKey) {
            hints.push(summary.methodKey);
        }
    }

    return hints;
}

function buildPromptSideFromChangeFocus(side, maxChars, limits, comparisonTexts, options = {}) {
    if (!side) {
        return { availability: 'OMITTED' };
    }

    if (side.availability && side.availability !== 'PRESENT') {
        return {
            availability: side.availability,
            byteLength: side.byteLength ?? null,
            sha256: side.sha256 ?? null
        };
    }

    const text = side.text ?? '';
    const focused = buildChangeFocusedExcerpt({
        text,
        maxChars,
        sourceText: comparisonTexts?.sourceText ?? null,
        destinationText: comparisonTexts?.destinationText ?? null,
        proposedText: comparisonTexts?.proposedText ?? text,
        priorityHints: options.priorityHints || [],
        sideRole: options.sideRole || 'PROPOSED'
    });

    recordExcerptLimits(limits, focused, options.sectionKey);

    return {
        availability: side.availability || 'PRESENT',
        encoding: side.encoding || 'utf-8',
        excerpt: focused.excerpt,
        excerptMode: focused.excerptMode,
        byteLength: side.byteLength ?? null,
        sha256: side.sha256 ?? null,
        truncated: focused.truncated,
        comparisons: focused.comparisons,
        changeRegions: focused.changeRegions,
        lineDiffCapped: focused.lineDiffCapped === true
    };
}

const HTML_HANDLER_RE = /\bon[a-zA-Z]+\s*=\s*\{([^}]+)\}/g;
const HTML_BINDING_RE = /\{([a-zA-Z_$][\w$]*)\}/g;
const JS_METHOD_RE = /\b([a-zA-Z_$][\w$]*)\s*\(/g;
const APEX_IMPORT_RE = /@salesforce\/apex\/[\w.]+/g;
const APEX_WIRE_RE = /@wire\s*\(\s*[\w.]+\s*,/g;

function collectHtmlRelationshipHints(htmlText, jsText) {
    const hints = [];
    const html = String(htmlText || '');
    const js = String(jsText || '');

    const handlerSpans = [];
    let match;

    while ((match = HTML_HANDLER_RE.exec(html)) !== null) {
        const handler = String(match[1] || '').trim();

        handlerSpans.push({
            start: match.index,
            end: match.index + match[0].length,
            handler
        });

        if (handler && js.includes(handler)) {
            hints.push({
                kind: 'HTML_EVENT_TO_JS_SYMBOL',
                htmlReference: match[0].trim(),
                jsSymbol: handler,
                confidence: 'SYNTAX_MATCH_IN_SAME_BUNDLE'
            });
        }
    }

    while ((match = HTML_BINDING_RE.exec(html)) !== null) {
        const bindingStart = match.index;
        const bindingEnd = bindingStart + match[0].length;
        const insideHandler = handlerSpans.some(
            (span) => bindingStart >= span.start && bindingEnd <= span.end
        );

        if (insideHandler) {
            continue;
        }

        const prop = String(match[1] || '').trim();

        if (prop && js.includes(prop)) {
            hints.push({
                kind: 'HTML_BINDING_TO_JS_SYMBOL',
                htmlReference: `{${prop}}`,
                jsSymbol: prop,
                confidence: 'SYNTAX_MATCH_IN_SAME_BUNDLE'
            });
        }
    }

    return hints;
}

function collectJavaScriptImportHints(jsText) {
    const hints = [];
    const text = String(jsText || '');
    let match;

    while ((match = APEX_IMPORT_RE.exec(text)) !== null) {
        hints.push({
            kind: 'APEX_IMPORT_REFERENCE',
            reference: match[0],
            confidence: 'SYNTAX_PATTERN'
        });
    }

    while ((match = APEX_WIRE_RE.exec(text)) !== null) {
        hints.push({
            kind: 'APEX_WIRE_REFERENCE',
            reference: match[0].trim(),
            confidence: 'SYNTAX_PATTERN'
        });
    }

    return hints;
}

/**
 * Lightweight bundle-level relationship hints from changed file excerpts only.
 */
function buildBundleRelationshipHints(bundleIdentity, fileContexts = []) {
    const byPath = new Map();

    for (const file of fileContexts) {
        byPath.set(file.relativePath, file);
    }

    const hints = [];
    const jsFiles = fileContexts.filter((f) => String(f.fileType || '').toUpperCase() === 'JS');
    const htmlFiles = fileContexts.filter((f) => String(f.fileType || '').toUpperCase() === 'HTML');

    for (const jsFile of jsFiles) {
        const jsExcerpt =
            jsFile.proposed?.excerpt || jsFile.source?.excerpt || jsFile.destination?.excerpt || '';
        hints.push(...collectJavaScriptImportHints(jsExcerpt));
    }

    const combinedJs = jsFiles
        .map((f) => f.proposed?.excerpt || f.source?.excerpt || '')
        .join('\n');

    for (const htmlFile of htmlFiles) {
        const htmlExcerpt =
            htmlFile.proposed?.excerpt ||
            htmlFile.source?.excerpt ||
            htmlFile.destination?.excerpt ||
            '';

        hints.push(...collectHtmlRelationshipHints(htmlExcerpt, combinedJs));
    }

    const deduped = [];
    const seen = new Set();

    for (const hint of hints) {
        const key = JSON.stringify(hint);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        deduped.push({ bundleIdentity, ...hint });
    }

    return deduped.slice(0, 40);
}

function perClassExcerptBudget(classCount, maxClassExcerptChars) {
    if (classCount <= 1) {
        return maxClassExcerptChars;
    }

    const distributed = Math.floor((maxClassExcerptChars * 3.5) / classCount);

    return Math.min(maxClassExcerptChars, Math.max(650, distributed));
}

function truncateStringForPrompt(value, maxChars) {
    const text = String(value ?? '');

    if (text.length <= maxChars) {
        return text;
    }

    return `${text.slice(0, Math.max(0, maxChars - 24))}\n…[prompt budget omitted]`;
}

module.exports = {
    EXCERPT_MODE,
    LINE_COMPARISON,
    MAX_LINES_FOR_DIFF,
    splitLines,
    lineTextsEqual,
    markAlignedChangedIndexesOnLeft,
    buildChangeFocusedExcerpt,
    buildPromptSideFromChangeFocus,
    recordExcerptLimits,
    apexMethodPriorityHints,
    buildBundleRelationshipHints,
    perClassExcerptBudget,
    truncateStringForPrompt,
    compareSidesAgainstProposed
};