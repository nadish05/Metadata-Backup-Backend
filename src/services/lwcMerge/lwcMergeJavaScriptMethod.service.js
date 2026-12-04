'use strict';

const crypto = require('crypto');

const {
    analyzeLwcJavaScript,
    parseJavaScriptModule,
    LwcMergeJavaScriptError,
    JS_PARSE_ERROR,
    DECLARATION_KIND
} = require('./lwcMergeJavaScriptParser.service');

const JS_METHOD_ERROR = {
    INVALID_INPUT: 'LWC_JS_METHOD_INVALID_INPUT',
    PARSE_FAILED: 'LWC_JS_METHOD_PARSE_FAILED',
    COMPOSE_FAILED: 'LWC_JS_METHOD_COMPOSE_FAILED',
    UNRESOLVED_CONFLICT: 'LWC_JS_METHOD_UNRESOLVED_CONFLICT',
    UNKNOWN_DECLARATION: 'LWC_JS_METHOD_UNKNOWN_DECLARATION',
    ORDERING_CONFLICT: 'LWC_JS_METHOD_ORDERING_CONFLICT',
    INVALID_RESOLUTION: 'LWC_JS_METHOD_INVALID_RESOLUTION',
    DUPLICATE_RESOLUTION: 'LWC_JS_METHOD_DUPLICATE_RESOLUTION',
    INVALID_ENCODING: 'LWC_JS_METHOD_INVALID_ENCODING'
};

const DECLARATION_STATUS = Object.freeze({
    AUTO_RESOLVED: 'AUTO_RESOLVED',
    CONFLICT: 'CONFLICT',
    RESOLVED: 'RESOLVED',
    DELETION_PENDING: 'DELETION_PENDING'
});

const DECLARATION_RESOLUTION_SIDE = Object.freeze({
    SOURCE: 'SOURCE',
    DESTINATION: 'DESTINATION'
});

const METHOD_RESOLUTION_STRATEGY = Object.freeze({
    ACCEPT_SOURCE: 'ACCEPT_SOURCE',
    ACCEPT_DESTINATION: 'ACCEPT_DESTINATION'
});

class LwcMergeJavaScriptMethodError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'LwcMergeJavaScriptMethodError';
        this.code = code;
        this.details = details;
    }
}

function sha256Text(text) {
    return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeUtf8Content(bufferOrString) {
    if (Buffer.isBuffer(bufferOrString)) {
        const decoded = bufferOrString.toString('utf8');

        if (decoded.includes('\uFFFD')) {
            const roundTrip = Buffer.from(decoded, 'utf8');

            if (!bufferOrString.equals(roundTrip)) {
                throw new LwcMergeJavaScriptMethodError(
                    JS_METHOD_ERROR.INVALID_ENCODING,
                    'JavaScript content contains invalid UTF-8 byte sequences.'
                );
            }
        }

        return decoded;
    }

    return String(bufferOrString ?? '');
}

function buildDeclarationOrderMap(analysis) {
    const sorted = [...analysis.declarations].sort((a, b) => {
        if (a.start !== b.start) {
            return a.start - b.start;
        }

        return a.declarationId.localeCompare(b.declarationId);
    });

    return new Map(sorted.map((declaration, index) => [declaration.declarationId, index]));
}

function assignOrderRanks(declarations, baseAnalysis, sourceAnalysis, destinationAnalysis) {
    const baseOrder = baseAnalysis
        ? buildDeclarationOrderMap(baseAnalysis)
        : new Map();
    const sourceOrder = buildDeclarationOrderMap(sourceAnalysis);
    const destinationOrder = buildDeclarationOrderMap(destinationAnalysis);

    for (const entry of declarations) {
        const ranks = [
            baseOrder.get(entry.declarationId),
            sourceOrder.get(entry.declarationId),
            destinationOrder.get(entry.declarationId)
        ].filter((value) => typeof value === 'number');

        entry.orderRank =
            ranks.length > 0 ? Math.min(...ranks) : Number.MAX_SAFE_INTEGER;
    }
}

function detectRelativeOrderingConflicts(sourceAnalysis, destinationAnalysis) {
    const conflicts = [];
    const sourceOrder = buildDeclarationOrderMap(sourceAnalysis);
    const destinationOrder = buildDeclarationOrderMap(destinationAnalysis);
    const sharedIds = [...sourceOrder.keys()].filter(
        (declarationId) =>
            destinationOrder.has(declarationId) &&
            !declarationId.includes(':gap:') &&
            declarationId !== 'module:gap:trailing-trivia'
    );

    for (let leftIndex = 0; leftIndex < sharedIds.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < sharedIds.length; rightIndex += 1) {
            const leftId = sharedIds[leftIndex];
            const rightId = sharedIds[rightIndex];
            const sourceLeftFirst =
                sourceOrder.get(leftId) < sourceOrder.get(rightId);
            const destLeftFirst =
                destinationOrder.get(leftId) < destinationOrder.get(rightId);

            if (sourceLeftFirst !== destLeftFirst) {
                conflicts.push({
                    leftDeclarationId: leftId,
                    rightDeclarationId: rightId
                });
            }
        }
    }

    return conflicts;
}

function markUnilateralDeletionPending(entry) {
    entry.status = DECLARATION_STATUS.DELETION_PENDING;
    entry.selectedText = null;
    entry.included = false;
    entry.requiresDeletionApproval = true;
}

function finalizeAutoResolvedDeletion(entry) {
    if (
        entry.included === false &&
        entry.baseText !== null &&
        entry.status === DECLARATION_STATUS.AUTO_RESOLVED
    ) {
        markUnilateralDeletionPending(entry);
    }
}

function resolveExactBranchContent(composed, branchTexts = {}) {
    if (composed === branchTexts.source) {
        return { content: branchTexts.source, exactBranch: 'SOURCE' };
    }

    if (composed === branchTexts.destination) {
        return { content: branchTexts.destination, exactBranch: 'DESTINATION' };
    }

    if (composed === branchTexts.base) {
        return { content: branchTexts.base, exactBranch: 'BASE' };
    }

    return { content: composed, exactBranch: null };
}

function isPreClassModuleSegment(declaration) {
    return (
        declaration.kind === DECLARATION_KIND.IMPORT ||
        (declaration.kind === DECLARATION_KIND.SOURCE_GAP &&
            declaration.declarationId.startsWith('module:gap:before:module:import')) ||
        (declaration.kind === DECLARATION_KIND.SOURCE_GAP &&
            declaration.declarationId.startsWith(
                'module:gap:before:module:export-default-class:'
            ))
    );
}

function isClassInteriorSegment(declaration) {
    if (declaration.isClassHeader) {
        return false;
    }

    if (
        declaration.kind === DECLARATION_KIND.IMPORT ||
        declaration.kind === DECLARATION_KIND.MODULE_DECLARATION
    ) {
        return false;
    }

    if (declaration.declarationId.startsWith('module:gap:')) {
        return false;
    }

    return declaration.declarationId.startsWith('class:');
}

function isPostClassModuleSegment(declaration) {
    return (
        declaration.kind === DECLARATION_KIND.MODULE_DECLARATION ||
        declaration.declarationId === 'module:gap:trailing-trivia'
    );
}

function collapseGapText(text) {
    return String(text || '').replace(/\s+/g, '');
}

function isGapDeclarationId(declarationId) {
    return declarationId.includes(':gap:');
}

function compareGapDeclarationTriple(entry) {
    const { baseText, sourceText, destText } = entry;

    if (sourceText !== null && destText !== null && sourceText === destText) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        return entry;
    }

    if (
        sourceText === baseText &&
        destText !== null &&
        destText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = destText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.DESTINATION;
        return entry;
    }

    if (
        destText === baseText &&
        sourceText !== null &&
        sourceText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.SOURCE;
        return entry;
    }

    if (
        sourceText !== null &&
        destText !== null &&
        collapseGapText(sourceText) === collapseGapText(destText)
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.SOURCE;
        return entry;
    }

    if (
        sourceText !== null &&
        destText !== null &&
        baseText !== null &&
        collapseGapText(sourceText) !== collapseGapText(destText) &&
        collapseGapText(sourceText) !== collapseGapText(baseText) &&
        collapseGapText(destText) !== collapseGapText(baseText)
    ) {
        entry.status = DECLARATION_STATUS.CONFLICT;
        return entry;
    }

    return null;
}

function shouldIncludeInCompose(declaration) {
    if (declaration.included === false) {
        return false;
    }

    if (declaration.status === DECLARATION_STATUS.CONFLICT) {
        return false;
    }

    if (declaration.status === DECLARATION_STATUS.DELETION_PENDING) {
        return false;
    }

    if (declaration.selectedText == null) {
        return false;
    }

    if (declaration.kind === DECLARATION_KIND.SOURCE_GAP && declaration.selectedText === '') {
        return false;
    }

    return true;
}

function buildDeclarationLookup(analysis) {
    const map = new Map();

    for (const declaration of analysis.declarations) {
        map.set(declaration.declarationId, declaration);
    }

    return map;
}

function collectDeclarationIds(baseMap, sourceMap, destMap) {
    const ids = new Set([
        ...baseMap.keys(),
        ...sourceMap.keys(),
        ...destMap.keys()
    ]);

    return [...ids];
}

function compareDeclarationTriple({ declarationId, baseMap, sourceMap, destMap }) {
    const baseEntry = baseMap.get(declarationId) || null;
    const sourceEntry = sourceMap.get(declarationId) || null;
    const destEntry = destMap.get(declarationId) || null;

    const baseText = baseEntry?.text ?? null;
    const sourceText = sourceEntry?.text ?? null;
    const destText = destEntry?.text ?? null;

    const entry = {
        declarationId,
        name: sourceEntry?.name ?? destEntry?.name ?? baseEntry?.name ?? declarationId,
        kind:
            sourceEntry?.kind ??
            destEntry?.kind ??
            baseEntry?.kind ??
            'UNSUPPORTED',
        status: DECLARATION_STATUS.CONFLICT,
        baseText,
        sourceText,
        destText,
        selectedText: null,
        selectedSide: null,
        included: true,
        orderKey:
            Math.min(
                baseEntry?.start ?? Number.MAX_SAFE_INTEGER,
                sourceEntry?.start ?? Number.MAX_SAFE_INTEGER,
                destEntry?.start ?? Number.MAX_SAFE_INTEGER
            ) || 0,
        decorators:
            sourceEntry?.decorators ??
            destEntry?.decorators ??
            baseEntry?.decorators ??
            [],
        isClassHeader: Boolean(
            sourceEntry?.isClassHeader ??
                destEntry?.isClassHeader ??
                baseEntry?.isClassHeader
        ),
        isGap: isGapDeclarationId(declarationId)
    };

    if (entry.isGap) {
        const gapResult = compareGapDeclarationTriple(entry);

        if (gapResult) {
            return gapResult;
        }
    }

    if (baseText === null) {
        if (sourceText !== null && destText === null) {
            entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
            entry.selectedText = sourceText;
            entry.selectedSide = DECLARATION_RESOLUTION_SIDE.SOURCE;
            return entry;
        }

        if (destText !== null && sourceText === null) {
            entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
            entry.selectedText = destText;
            entry.selectedSide = DECLARATION_RESOLUTION_SIDE.DESTINATION;
            return entry;
        }

        if (sourceText !== null && destText !== null) {
            if (sourceText === destText) {
                entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
                entry.selectedText = sourceText;
                return entry;
            }

            entry.status = DECLARATION_STATUS.CONFLICT;
            return entry;
        }

        return entry;
    }

    if (
        sourceText !== null &&
        destText !== null &&
        sourceText === destText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        entry.selectedSide = null;
        entry.included = true;
        return entry;
    }

    if (
        sourceText === baseText &&
        destText !== null &&
        destText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = destText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.DESTINATION;
        return entry;
    }

    if (
        destText === baseText &&
        sourceText !== null &&
        sourceText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.SOURCE;
        return entry;
    }

    if (sourceText === null && destText === null && baseText !== null) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = null;
        entry.included = false;
        return entry;
    }

    if (sourceText === null && destText !== null && destText === baseText) {
        markUnilateralDeletionPending(entry);
        return entry;
    }

    if (destText === null && sourceText !== null && sourceText === baseText) {
        markUnilateralDeletionPending(entry);
        return entry;
    }

    if (
        sourceText === null &&
        destText !== null &&
        baseText !== null &&
        destText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.CONFLICT;
        return entry;
    }

    if (
        destText === null &&
        sourceText !== null &&
        baseText !== null &&
        sourceText !== baseText
    ) {
        entry.status = DECLARATION_STATUS.CONFLICT;
        return entry;
    }

    if (
        sourceText !== null &&
        destText !== null &&
        sourceText !== destText
    ) {
        entry.status = DECLARATION_STATUS.CONFLICT;
        return entry;
    }

    if (
        sourceText !== null &&
        sourceText !== baseText &&
        (destText === null || destText === baseText)
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = sourceText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.SOURCE;
        return entry;
    }

    if (
        destText !== null &&
        destText !== baseText &&
        (sourceText === null || sourceText === baseText)
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = destText;
        entry.selectedSide = DECLARATION_RESOLUTION_SIDE.DESTINATION;
        return entry;
    }

    if (
        baseText !== null &&
        sourceText === baseText &&
        destText === baseText
    ) {
        entry.status = DECLARATION_STATUS.AUTO_RESOLVED;
        entry.selectedText = baseText;
        return entry;
    }

    return entry;
}

function safeAnalyze(content, filePath, metadataName) {
    return analyzeLwcJavaScript({
        content,
        filePath,
        metadataName
    });
}

function normalizeStructuralClassHeader(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function assertLwcStructuralCompatibilityWithoutBase(
    sourceAnalysis,
    destinationAnalysis
) {
    if (sourceAnalysis.metadataName !== destinationAnalysis.metadataName) {
        throw new LwcMergeJavaScriptMethodError(
            JS_METHOD_ERROR.COMPOSE_FAILED,
            'Default exported class names do not match between source and destination.',
            {
                sourceClass: sourceAnalysis.metadataName,
                destinationClass: destinationAnalysis.metadataName
            }
        );
    }

    const sourceHeader = sourceAnalysis.declarations.find((item) => item.isClassHeader);
    const destHeader = destinationAnalysis.declarations.find((item) => item.isClassHeader);

    if (!sourceHeader || !destHeader) {
        throw new LwcMergeJavaScriptMethodError(
            JS_METHOD_ERROR.COMPOSE_FAILED,
            'Source and destination must both expose a default exported class header.'
        );
    }

    if (
        normalizeStructuralClassHeader(sourceHeader.text) !==
        normalizeStructuralClassHeader(destHeader.text)
    ) {
        throw new LwcMergeJavaScriptMethodError(
            JS_METHOD_ERROR.COMPOSE_FAILED,
            'Class header structure differs between source and destination without base evidence.'
        );
    }
}

function buildLwcJavaScriptMethodPreview({
    baseContent,
    sourceContent,
    destinationContent,
    metadataName,
    relativePath,
    baseAbsent = false
}) {
    const baseAbsentMode = baseAbsent === true;
    const baseText = baseAbsentMode
        ? null
        : normalizeUtf8Content(baseContent);
    const sourceText = normalizeUtf8Content(sourceContent);
    const destinationText = normalizeUtf8Content(destinationContent);
    const filePath = relativePath || `${metadataName || 'component'}.js`;

    let baseAnalysis = null;
    let sourceAnalysis;
    let destinationAnalysis;
    const parseFailures = [];

    const parseTargets = baseAbsentMode
        ? [
              ['source', sourceText],
              ['destination', destinationText]
          ]
        : [
              ['base', baseText],
              ['source', sourceText],
              ['destination', destinationText]
          ];

    for (const [side, content] of parseTargets) {
        try {
            if (side === 'base') {
                baseAnalysis = safeAnalyze(content, filePath, metadataName);
            } else if (side === 'source') {
                sourceAnalysis = safeAnalyze(content, filePath, metadataName);
            } else {
                destinationAnalysis = safeAnalyze(content, filePath, metadataName);
            }
        } catch (error) {
            parseFailures.push({
                side,
                code:
                    error instanceof LwcMergeJavaScriptError
                        ? error.code
                        : JS_PARSE_ERROR.PARSE_FAILED,
                message: error.message
            });
        }
    }

    if (parseFailures.length > 0) {
        return {
            metadataName,
            relativePath: filePath,
            baseAbsent: baseAbsentMode,
            baseAvailability: baseAbsentMode ? 'ABSENT' : 'CONTENT_UNAVAILABLE',
            declarations: [],
            unresolvedDeclarationCount: 1,
            parseFailures,
            composedContent: null,
            composedSha256: null,
            composedByteLength: null,
            fullyResolved: false,
            structuralVerification: {
                verified: false,
                reason: 'One or more versions failed JavaScript parse analysis.'
            }
        };
    }

    if (baseAbsentMode) {
        try {
            assertLwcStructuralCompatibilityWithoutBase(
                sourceAnalysis,
                destinationAnalysis
            );
        } catch (error) {
            return {
                metadataName: sourceAnalysis.metadataName || metadataName,
                relativePath: filePath,
                baseAbsent: true,
                baseAvailability: 'ABSENT',
                declarations: [],
                unresolvedDeclarationCount: 1,
                parseFailures: [
                    {
                        side: 'structural',
                        code:
                            error instanceof LwcMergeJavaScriptMethodError
                                ? error.code
                                : JS_METHOD_ERROR.COMPOSE_FAILED,
                        message: error.message
                    }
                ],
                composedContent: null,
                composedSha256: null,
                composedByteLength: null,
                fullyResolved: false,
                structuralVerification: {
                    verified: false,
                    reason: error.message
                }
            };
        }
    }

    const baseMap = baseAnalysis
        ? buildDeclarationLookup(baseAnalysis)
        : new Map();
    const sourceMap = buildDeclarationLookup(sourceAnalysis);
    const destMap = buildDeclarationLookup(destinationAnalysis);
    const declarationIds = collectDeclarationIds(baseMap, sourceMap, destMap);

    const declarations = declarationIds.map((declarationId) =>
        compareDeclarationTriple({
            declarationId,
            baseMap,
            sourceMap,
            destMap
        })
    );

    assignOrderRanks(
        declarations,
        baseAnalysis || null,
        sourceAnalysis,
        destinationAnalysis
    );

    const orderingConflicts = detectRelativeOrderingConflicts(
        sourceAnalysis,
        destinationAnalysis
    );

    declarations.sort((a, b) => {
        if (a.orderRank !== b.orderRank) {
            return a.orderRank - b.orderRank;
        }

        if (a.orderKey !== b.orderKey) {
            return a.orderKey - b.orderKey;
        }

        return a.declarationId.localeCompare(b.declarationId);
    });

    const unresolvedDeclarationCount = declarations.filter(
        (item) => item.status === DECLARATION_STATUS.CONFLICT
    ).length;
    const deletionPendingCount = declarations.filter(
        (item) => item.status === DECLARATION_STATUS.DELETION_PENDING
    ).length;

    let composedContent = null;
    let structuralVerification = {
        verified: false,
        reason: 'Not composed because unresolved declaration conflicts remain.'
    };

    const structuralBlockers =
        unresolvedDeclarationCount > 0 ||
        deletionPendingCount > 0 ||
        orderingConflicts.length > 0;

    if (!structuralBlockers) {
        composedContent = composeJavaScriptFromDeclarations({
            declarations,
            metadataName: sourceAnalysis.metadataName || metadataName
        });
        const exactBranch = resolveExactBranchContent(composedContent, {
            base: baseText,
            source: sourceText,
            destination: destinationText
        });
        composedContent = exactBranch.content;
        structuralVerification = verifyComposedJavaScript({
            composedContent,
            declarations,
            metadataName
        });
        structuralVerification.exactBranch = exactBranch.exactBranch;
    } else if (orderingConflicts.length > 0) {
        structuralVerification = {
            verified: false,
            reason:
                'Source and destination disagree on declaration ordering for shared declarations.',
            orderingConflicts
        };
    } else if (deletionPendingCount > 0) {
        structuralVerification = {
            verified: false,
            reason: 'Declaration deletions require explicit branch approval.',
            deletionPendingCount
        };
    }

    return {
        metadataName: sourceAnalysis.metadataName || metadataName,
        relativePath: filePath,
        baseAbsent: baseAbsentMode,
        baseAvailability: baseAbsentMode
            ? 'ABSENT'
            : baseAnalysis
              ? 'PRESENT'
              : 'ABSENT',
        declarations,
        unresolvedDeclarationCount,
        deletionPendingCount,
        orderingConflicts,
        parseFailures,
        composedContent,
        composedSha256: composedContent ? sha256Text(composedContent) : null,
        composedByteLength: composedContent
            ? Buffer.byteLength(composedContent, 'utf8')
            : null,
        fullyResolved:
            !structuralBlockers && structuralVerification.verified === true,
        structuralVerification,
        baseTemplateText: baseAbsentMode ? null : baseText,
        sourceTemplateText: sourceText,
        destinationTemplateText: destinationText,
        encodingPolicy:
            'Composed output concatenates exact selected declaration and gap source text in orderRank order with a single closing brace before post-class module regions; when composed text equals a branch verbatim, that branch bytes are preferred.'
    };
}

function composeJavaScriptFromDeclarations({ declarations, metadataName }) {
    const classHeader = declarations.find((item) => item.isClassHeader);

    if (!classHeader?.selectedText) {
        throw new LwcMergeJavaScriptMethodError(
            JS_METHOD_ERROR.COMPOSE_FAILED,
            'Composed output requires a resolved default exported class header.'
        );
    }

    const sorted = [...declarations]
        .filter(shouldIncludeInCompose)
        .sort((a, b) => {
            if (a.orderRank !== b.orderRank) {
                return a.orderRank - b.orderRank;
            }

            return a.declarationId.localeCompare(b.declarationId);
        });

    let output = '';
    let classClosed = false;

    for (const segment of sorted) {
        if (segment.isClassHeader) {
            output += segment.selectedText;
            continue;
        }

        if (isPreClassModuleSegment(segment)) {
            output += segment.selectedText;
            continue;
        }

        if (isClassInteriorSegment(segment)) {
            output += segment.selectedText;
            continue;
        }

        if (isPostClassModuleSegment(segment)) {
            if (!classClosed) {
                output += '}';
                classClosed = true;
            }

            output += segment.selectedText;
        }
    }

    if (!classClosed) {
        output += '}';
    }

    return output;
}

function verifyComposedJavaScript({ composedContent, declarations, metadataName }) {
    try {
        parseJavaScriptModule(composedContent, `${metadataName || 'component'}.js`);

        const analysis = safeAnalyze(
            composedContent,
            `${metadataName || 'component'}.js`,
            metadataName
        );

        const expected = declarations.filter(shouldIncludeInCompose);
        const expectedStructural = expected.filter(
            (item) => item.kind !== DECLARATION_KIND.SOURCE_GAP
        );
        const expectedById = new Map(
            expectedStructural.map((item) => [item.declarationId, item])
        );
        const actualStructural = analysis.declarations.filter(
            (item) => item.kind !== DECLARATION_KIND.SOURCE_GAP
        );
        const actualById = new Map(
            actualStructural.map((item) => [item.declarationId, item])
        );

        for (const declarationId of expectedById.keys()) {
            if (!actualById.has(declarationId)) {
                return {
                    verified: false,
                    reason: `Composed JavaScript is missing declaration ${declarationId}.`
                };
            }
        }

        for (const declarationId of actualById.keys()) {
            if (!expectedById.has(declarationId)) {
                return {
                    verified: false,
                    reason: `Composed JavaScript contains unexpected declaration ${declarationId}.`
                };
            }
        }

        for (const [declarationId, expectedDeclaration] of expectedById.entries()) {
            const actualDeclaration = actualById.get(declarationId);

            if (actualDeclaration.kind !== expectedDeclaration.kind) {
                return {
                    verified: false,
                    reason: `Declaration kind mismatch for ${declarationId}.`
                };
            }

            if (actualDeclaration.text !== expectedDeclaration.selectedText) {
                return {
                    verified: false,
                    reason: `Declaration text mismatch for ${declarationId}.`
                };
            }
        }

        const expectedOrder = expectedStructural
            .sort((a, b) => a.orderRank - b.orderRank)
            .map((item) => item.declarationId);
        const orderRankById = new Map(
            expected.map((item) => [item.declarationId, item.orderRank])
        );
        const actualOrder = [...actualStructural]
            .sort((left, right) => {
                const leftRank =
                    orderRankById.get(left.declarationId) ?? left.start;
                const rightRank =
                    orderRankById.get(right.declarationId) ?? right.start;

                if (leftRank !== rightRank) {
                    return leftRank - rightRank;
                }

                return left.declarationId.localeCompare(right.declarationId);
            })
            .map((item) => item.declarationId);

        if (expectedOrder.join('|') !== actualOrder.join('|')) {
            return {
                verified: false,
                reason: 'Composed declaration ordering does not match expected ordering.'
            };
        }

        const classHeader = analysis.declarations.find((item) => item.isClassHeader);

        if (!classHeader) {
            return {
                verified: false,
                reason: 'Composed JavaScript is missing the default exported class header.'
            };
        }

        return {
            verified: true,
            declarationCount: analysis.declarations.length
        };
    } catch (error) {
        return {
            verified: false,
            reason: error.message
        };
    }
}

function applyJavaScriptDeclarationResolutions(preview, resolutions = []) {
    if (!preview || typeof preview !== 'object') {
        throw new LwcMergeJavaScriptMethodError(
            JS_METHOD_ERROR.INVALID_INPUT,
            'preview is required.'
        );
    }

    const byId = new Map(
        preview.declarations.map((entry) => [entry.declarationId, { ...entry }])
    );

    const seenResolutionIds = new Set();

    for (const resolution of resolutions) {
        if (!resolution?.declarationId) {
            continue;
        }

        if (seenResolutionIds.has(resolution.declarationId)) {
            throw new LwcMergeJavaScriptMethodError(
                JS_METHOD_ERROR.DUPLICATE_RESOLUTION,
                `Duplicate resolution submitted for ${resolution.declarationId}.`,
                { declarationId: resolution.declarationId }
            );
        }

        seenResolutionIds.add(resolution.declarationId);

        const entry = byId.get(resolution.declarationId);

        if (!entry) {
            throw new LwcMergeJavaScriptMethodError(
                JS_METHOD_ERROR.UNKNOWN_DECLARATION,
                `Unknown declaration id: ${resolution.declarationId}.`,
                { declarationId: resolution.declarationId }
            );
        }

        if (
            entry.status !== DECLARATION_STATUS.CONFLICT &&
            entry.status !== DECLARATION_STATUS.DELETION_PENDING
        ) {
            throw new LwcMergeJavaScriptMethodError(
                JS_METHOD_ERROR.INVALID_RESOLUTION,
                `Declaration ${resolution.declarationId} is not awaiting resolution.`,
                { declarationId: resolution.declarationId, status: entry.status }
            );
        }

        const side =
            resolution.strategy === METHOD_RESOLUTION_STRATEGY.ACCEPT_DESTINATION
                ? DECLARATION_RESOLUTION_SIDE.DESTINATION
                : resolution.strategy === METHOD_RESOLUTION_STRATEGY.ACCEPT_SOURCE
                  ? DECLARATION_RESOLUTION_SIDE.SOURCE
                  : resolution.side;

        if (
            side !== DECLARATION_RESOLUTION_SIDE.SOURCE &&
            side !== DECLARATION_RESOLUTION_SIDE.DESTINATION
        ) {
            throw new LwcMergeJavaScriptMethodError(
                JS_METHOD_ERROR.INVALID_INPUT,
                'Declaration resolution requires SOURCE or DESTINATION.'
            );
        }

        const wasDeletionPending =
            entry.status === DECLARATION_STATUS.DELETION_PENDING;

        const selectedText =
            side === DECLARATION_RESOLUTION_SIDE.SOURCE
                ? entry.sourceText
                : entry.destText;

        if (selectedText == null) {
            entry.included = false;
            entry.selectedText = null;

            if (
                wasDeletionPending ||
                (entry.baseText != null && !isGapDeclarationId(entry.declarationId))
            ) {
                entry.requiresDeletionApproval = true;
            }
        } else {
            entry.included = true;
            entry.selectedText = selectedText;
        }

        entry.status = DECLARATION_STATUS.RESOLVED;
        entry.selectedSide = side;
    }

    const updatedDeclarations = [...byId.values()].sort((a, b) => {
        if (a.orderKey !== b.orderKey) {
            return a.orderKey - b.orderKey;
        }

        return a.declarationId.localeCompare(b.declarationId);
    });

    const unresolvedDeclarationCount = updatedDeclarations.filter(
        (item) => item.status === DECLARATION_STATUS.CONFLICT
    ).length;
    const deletionPendingCount = updatedDeclarations.filter(
        (item) => item.status === DECLARATION_STATUS.DELETION_PENDING
    ).length;
    const structuralBlockers =
        unresolvedDeclarationCount > 0 || deletionPendingCount > 0;

    if (structuralBlockers) {
        return {
            ...preview,
            declarations: updatedDeclarations,
            unresolvedDeclarationCount,
            deletionPendingCount,
            fullyResolved: false,
            composedContent: null,
            composedSha256: null,
            composedByteLength: null,
            structuralVerification: {
                verified: false,
                reason:
                    deletionPendingCount > 0
                        ? 'Declaration deletions require explicit branch approval.'
                        : 'Unresolved declaration conflicts remain.'
            }
        };
    }

    const composedContent = composeJavaScriptFromDeclarations({
        declarations: updatedDeclarations,
        metadataName: preview.metadataName
    });
    const exactBranch = resolveExactBranchContent(composedContent, {
        base: preview.baseTemplateText,
        source: preview.sourceTemplateText,
        destination: preview.destinationTemplateText
    });
    const resolvedContent = exactBranch.content;
    const structuralVerification = verifyComposedJavaScript({
        composedContent: resolvedContent,
        declarations: updatedDeclarations,
        metadataName: preview.metadataName
    });
    structuralVerification.exactBranch = exactBranch.exactBranch;

    return {
        ...preview,
        declarations: updatedDeclarations,
        unresolvedDeclarationCount: 0,
        deletionPendingCount: 0,
        composedContent: resolvedContent,
        composedSha256: sha256Text(resolvedContent),
        composedByteLength: Buffer.byteLength(resolvedContent, 'utf8'),
        fullyResolved: structuralVerification.verified === true,
        structuralVerification
    };
}

module.exports = {
    buildLwcJavaScriptMethodPreview,
    assertLwcStructuralCompatibilityWithoutBase,
    applyJavaScriptDeclarationResolutions,
    composeJavaScriptFromDeclarations,
    verifyComposedJavaScript,
    detectRelativeOrderingConflicts,
    buildDeclarationOrderMap,
    LwcMergeJavaScriptMethodError,
    JS_METHOD_ERROR,
    DECLARATION_STATUS,
    DECLARATION_RESOLUTION_SIDE,
    METHOD_RESOLUTION_STRATEGY
};