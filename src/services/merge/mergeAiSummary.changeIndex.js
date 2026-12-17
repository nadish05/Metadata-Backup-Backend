'use strict';

const { buildMethodConflictSummariesAll } = require('../apexMerge/apexMergeMethodSession.service');
const { buildConflictSummaries } = require('../apexMerge/apexMergeFullClass.service');
const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');
const { listApexUnitsInScope } = require('./mergeAiSummary.proposedContext');
const { isChangedLwcFile } = require('./mergeAiSummary.proposedContext');

const SCHEMA_VERSION = 1;

const ITEM_CAP_BY_SCOPE = Object.freeze({
    CLASS: 8,
    FILE: 8,
    BUNDLE: 12,
    OVERALL: 16
});

const RESOLUTION_KIND = Object.freeze({
    USER_SELECTED: 'USER_SELECTED',
    AUTOMATIC: 'AUTOMATIC',
    COMBINED: 'COMBINED',
    CUSTOM: 'CUSTOM',
    ADDED: 'ADDED',
    DELETED: 'DELETED',
    UNCHANGED: 'UNCHANGED',
    UNKNOWN: 'UNKNOWN'
});

const EVIDENCE_STATE = Object.freeze({
    AVAILABLE: 'AVAILABLE',
    ABSENT: 'ABSENT',
    TRUNCATED: 'TRUNCATED',
    OMITTED: 'OMITTED',
    UNAVAILABLE: 'UNAVAILABLE'
});

const APEX_STRATEGY_TO_SIDE = Object.freeze({
    ACCEPT_SOURCE: 'SOURCE',
    ACCEPT_TARGET: 'DESTINATION'
});

const LWC_FILE_STRATEGY_TO_SIDE = Object.freeze({
    SOURCE_BYTES: 'SOURCE',
    DESTINATION_BYTES: 'DESTINATION'
});

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function mapPromptSideEvidence(side) {
    if (!side || typeof side !== 'object') {
        return EVIDENCE_STATE.UNAVAILABLE;
    }

    const availability = String(side.availability || '').toUpperCase();

    if (availability === 'ABSENT') {
        return EVIDENCE_STATE.ABSENT;
    }

    if (availability === 'OMITTED_FOR_SIZE' || availability === 'OMITTED') {
        return EVIDENCE_STATE.OMITTED;
    }

    if (
        availability === 'UNAVAILABLE' ||
        availability === 'CONTENT_UNAVAILABLE' ||
        availability === 'UNRESOLVED'
    ) {
        return EVIDENCE_STATE.UNAVAILABLE;
    }

    if (availability !== 'PRESENT' && availability !== 'EMPTY' && availability !== 'DELETED') {
        if (!side.excerpt && availability) {
            return EVIDENCE_STATE.UNAVAILABLE;
        }
    }

    if (!side.excerpt && availability === 'DELETED') {
        return EVIDENCE_STATE.ABSENT;
    }

    if (!side.excerpt) {
        return EVIDENCE_STATE.UNAVAILABLE;
    }

    const mode = String(side.excerptMode || '').toUpperCase();

    if (mode === 'PREFIX_TRUNCATED' || mode === 'CHANGE_FOCUSED') {
        return EVIDENCE_STATE.TRUNCATED;
    }

    return EVIDENCE_STATE.AVAILABLE;
}

function buildApexClassEvidence(classBlock) {
    const sourceExcerpt = classBlock?.sourceGitExcerpts?.[0];
    const destExcerpt = classBlock?.destinationGitExcerpts?.[0];
    const proposed = classBlock?.proposed;

    return {
        source: sourceExcerpt
            ? mapPromptSideEvidence({
                  availability: 'PRESENT',
                  excerpt: sourceExcerpt.excerpt,
                  excerptMode: sourceExcerpt.excerptMode
              })
            : EVIDENCE_STATE.UNAVAILABLE,
        destination: destExcerpt
            ? mapPromptSideEvidence({
                  availability: 'PRESENT',
                  excerpt: destExcerpt.excerpt,
                  excerptMode: destExcerpt.excerptMode
              })
            : EVIDENCE_STATE.UNAVAILABLE,
        proposed: proposed?.cls
            ? mapPromptSideEvidence({
                  availability:
                      proposed.cls === '[omitted for prompt budget]'
                          ? 'OMITTED_FOR_SIZE'
                          : 'PRESENT',
                  excerpt: proposed.cls,
                  excerptMode: proposed.clsExcerptMode
              })
            : EVIDENCE_STATE.UNAVAILABLE
    };
}

function buildLwcFileEvidence(fileContent) {
    if (!fileContent) {
        return {
            source: EVIDENCE_STATE.UNAVAILABLE,
            destination: EVIDENCE_STATE.UNAVAILABLE,
            proposed: EVIDENCE_STATE.UNAVAILABLE
        };
    }

    return {
        source: mapPromptSideEvidence(fileContent.source),
        destination: mapPromptSideEvidence(fileContent.destination),
        proposed: mapPromptSideEvidence(fileContent.proposed)
    };
}

function resolutionFromApexStrategy(strategy) {
    let normalized = String(strategy || '').toUpperCase();

    if (normalized === 'SOURCE') {
        normalized = 'ACCEPT_SOURCE';
    } else if (normalized === 'DESTINATION' || normalized === 'TARGET') {
        normalized = 'ACCEPT_TARGET';
    }

    if (!normalized) {
        return {
            kind: RESOLUTION_KIND.UNKNOWN,
            selectedSide: null,
            strategy: null
        };
    }

    if (!APEX_STRATEGY_TO_SIDE[normalized]) {
        return {
            kind: RESOLUTION_KIND.UNKNOWN,
            selectedSide: null,
            strategy: normalized
        };
    }

    return {
        kind: RESOLUTION_KIND.USER_SELECTED,
        selectedSide: APEX_STRATEGY_TO_SIDE[normalized],
        strategy: normalized
    };
}

function resolutionFromDeclarationSide(side) {
    const normalized = String(side || '').toUpperCase();

    if (normalized === 'SOURCE' || normalized === 'DESTINATION') {
        return {
            kind: RESOLUTION_KIND.USER_SELECTED,
            selectedSide: normalized,
            strategy: null
        };
    }

    return {
        kind: RESOLUTION_KIND.UNKNOWN,
        selectedSide: null,
        strategy: null
    };
}

function findUserMethodResolution(methodMerge, scopedMethodKey, methodKey) {
    const resolutions = methodMerge?.methodResolutions || [];

    return resolutions.find((entry) => {
        if (entry.scopedMethodKey && scopedMethodKey) {
            return entry.scopedMethodKey === scopedMethodKey;
        }

        return entry.methodKey === methodKey;
    });
}

function methodEntityLabel(method) {
    if (method.declaringClassQualifiedName) {
        return `${method.declaringClassQualifiedName}#${method.methodKey}`;
    }

    return method.methodKey;
}

function buildApexMethodItems(unit, classBlock) {
    const items = [];
    const methodMerge = unit.methodMerge || {};
    const evidence = buildApexClassEvidence(classBlock);
    const metadataName = unit.metadataName;
    const methods = methodMerge.methods || [];

    if (unit.mergeMode !== 'METHOD') {
        return items;
    }

    for (const method of methods) {
        const scopedMethodKey = method.scopedMethodKey || method.methodKey;
        const changeId = scopedMethodKey
            ? `${metadataName}:method:${scopedMethodKey}`
            : `${metadataName}:method:${method.methodKey}`;
        const userResolution = findUserMethodResolution(
            methodMerge,
            scopedMethodKey,
            method.methodKey
        );
        const status = String(method.status || '').toUpperCase();

        if (userResolution) {
            items.push({
                changeId,
                entityType: 'APEX_METHOD',
                entityLabel: methodEntityLabel(method),
                groupId: metadataName,
                groupLabel: metadataName,
                relativePath: unit.filePath || null,
                resolution: resolutionFromApexStrategy(
                    userResolution.strategy || userResolution.side
                ),
                evidence: { ...evidence },
                narrative: null,
                _priority: 1
            });
            continue;
        }

        if (
            status === 'AUTO_INCLUDED' ||
            status === 'AUTO_EXCLUDED' ||
            status === 'AUTO_RESOLVED'
        ) {
            continue;
        }

        if (status === 'RESOLVED' && method.resolution) {
            items.push({
                changeId,
                entityType: 'APEX_METHOD',
                entityLabel: methodEntityLabel(method),
                groupId: metadataName,
                groupLabel: metadataName,
                relativePath: unit.filePath || null,
                resolution: {
                    kind: RESOLUTION_KIND.AUTOMATIC,
                    selectedSide: APEX_STRATEGY_TO_SIDE[method.resolution] || null,
                    strategy: method.resolution
                },
                evidence: { ...evidence },
                narrative: null,
                _priority: 3
            });
        }
    }

    for (const declResolution of methodMerge.declarationResolutions || []) {
        const conflictKey = declResolution.conflictKey || declResolution.attribute;

        if (!conflictKey) {
            continue;
        }

        const changeId = `${metadataName}:${conflictKey}`;

        items.push({
            changeId,
            entityType: 'APEX_DECLARATION',
            entityLabel: conflictKey.replace(/^declaration:/, ''),
            groupId: metadataName,
            groupLabel: metadataName,
            relativePath: unit.filePath || null,
            resolution: resolutionFromDeclarationSide(declResolution.side),
            evidence: { ...evidence },
            narrative: null,
            _priority: 1
        });
    }

    for (const nestedResolution of methodMerge.nestedClassResolutions || []) {
        const qualifiedName = nestedResolution.qualifiedName;

        if (!qualifiedName) {
            continue;
        }

        items.push({
            changeId: `${metadataName}:nested:${qualifiedName}`,
            entityType: 'APEX_METHOD',
            entityLabel: qualifiedName,
            groupId: metadataName,
            groupLabel: metadataName,
            relativePath: unit.filePath || null,
            resolution: resolutionFromApexStrategy(nestedResolution.strategy),
            evidence: { ...evidence },
            narrative: null,
            _priority: 1
        });
    }

    return items;
}

function buildApexFullClassItem(unit, classBlock) {
    if (unit.mergeMode === 'METHOD') {
        return null;
    }

    const conflicts = buildConflictSummaries(unit);
    const material =
        conflicts.length > 0 ||
        String(unit.conflictState || '').toUpperCase() === 'RESOLVED';

    if (!material) {
        return null;
    }

    const evidence = buildApexClassEvidence(classBlock);
    const manualOnly =
        String(unit.conflictState || '').toUpperCase() === 'RESOLVED' &&
        conflicts.length > 0;

    return {
        changeId: `${unit.metadataName}:class`,
        entityType: 'APEX_CLASS',
        entityLabel: unit.metadataName,
        groupId: unit.metadataName,
        groupLabel: unit.metadataName,
        relativePath: unit.filePath || null,
        resolution: {
            kind: manualOnly ? RESOLUTION_KIND.UNKNOWN : RESOLUTION_KIND.AUTOMATIC,
            selectedSide: null,
            strategy: null
        },
        evidence: { ...evidence },
        narrative: null,
        _priority: 2
    };
}

function mapLwcFileResolution(file) {
    const strategy = file.resolutionStrategy
        ? String(file.resolutionStrategy).toUpperCase()
        : null;
    const proposedAction = String(file.proposedAction || '').toUpperCase();

    if (proposedAction === 'ADD') {
        return {
            kind: RESOLUTION_KIND.ADDED,
            selectedSide: null,
            strategy
        };
    }

    if (proposedAction === 'DELETE') {
        return {
            kind: RESOLUTION_KIND.DELETED,
            selectedSide: null,
            strategy: strategy || 'PROPOSED_ABSENCE'
        };
    }

    if (!strategy) {
        return {
            kind: RESOLUTION_KIND.UNKNOWN,
            selectedSide: null,
            strategy: null
        };
    }

    if (strategy === 'IDENTICAL_BYTES') {
        return {
            kind: RESOLUTION_KIND.AUTOMATIC,
            selectedSide: null,
            strategy
        };
    }

    if (strategy === 'JAVASCRIPT_METHOD_MERGE') {
        return {
            kind: RESOLUTION_KIND.COMBINED,
            selectedSide: null,
            strategy
        };
    }

    if (strategy === 'THREE_WAY_TEXT') {
        const status = String(file.resolutionStatus || '').toUpperCase();

        return {
            kind:
                status === RESOLUTION_STATUS.AUTO_RESOLVED
                    ? RESOLUTION_KIND.AUTOMATIC
                    : RESOLUTION_KIND.COMBINED,
            selectedSide: null,
            strategy
        };
    }

    if (LWC_FILE_STRATEGY_TO_SIDE[strategy]) {
        return {
            kind: RESOLUTION_KIND.USER_SELECTED,
            selectedSide: LWC_FILE_STRATEGY_TO_SIDE[strategy],
            strategy
        };
    }

    if (strategy === 'MANUAL_REQUIRED') {
        return {
            kind: RESOLUTION_KIND.UNKNOWN,
            selectedSide: null,
            strategy
        };
    }

    return {
        kind: RESOLUTION_KIND.UNKNOWN,
        selectedSide: null,
        strategy
    };
}

function buildLwcDeclarationItems(file, fileContent, bundle) {
    const items = [];
    const preview = file.methodMergePreview;

    if (!preview?.declarations?.length) {
        return items;
    }

    const evidence = buildLwcFileEvidence(fileContent);
    const relativePath = normalizePosixPath(file.relativePath);
    const bundleIdentity = bundle.bundleIdentity;

    for (const declaration of preview.declarations) {
        const status = String(declaration.status || '').toUpperCase();

        if (status === 'AUTO_RESOLVED') {
            continue;
        }

        if (status !== 'RESOLVED' && status !== 'CONFLICT') {
            continue;
        }

        if (status === 'CONFLICT') {
            continue;
        }

        const changeId = `${bundleIdentity}:file:${relativePath}:declaration:${declaration.declarationId}`;
        const selectedSide = String(declaration.selectedSide || '').toUpperCase();
        let resolution;

        if (selectedSide === 'SOURCE' || selectedSide === 'DESTINATION') {
            resolution = {
                kind: RESOLUTION_KIND.USER_SELECTED,
                selectedSide,
                strategy: declaration.resolutionStrategy || null
            };
        } else {
            resolution = {
                kind: RESOLUTION_KIND.AUTOMATIC,
                selectedSide: null,
                strategy: declaration.resolutionStrategy || null
            };
        }

        items.push({
            changeId,
            entityType: declaration.isClassHeader ? 'LWC_DECLARATION' : 'LWC_METHOD',
            entityLabel: declaration.name || declaration.declarationId,
            groupId: bundleIdentity,
            groupLabel: bundle.metadataName || bundleIdentity,
            relativePath,
            resolution,
            evidence: { ...evidence },
            narrative: null,
            _priority: resolution.kind === RESOLUTION_KIND.USER_SELECTED ? 1 : 3
        });
    }

    return items;
}

function buildLwcTextConflictItem(file, fileContent, bundle) {
    const conflict = file.conflict;

    if (!conflict || conflict.kind !== 'TEXT_CONFLICT') {
        return null;
    }

    const resolution = mapLwcFileResolution(file);

    if (resolution.kind !== RESOLUTION_KIND.USER_SELECTED) {
        return null;
    }

    const relativePath = normalizePosixPath(file.relativePath);
    const bundleIdentity = bundle.bundleIdentity;

    return {
        changeId: `${bundleIdentity}:file:${relativePath}:text:TEXT_CONFLICT`,
        entityType: 'LWC_TEXT_CONFLICT',
        entityLabel: relativePath.split('/').pop(),
        groupId: bundleIdentity,
        groupLabel: bundle.metadataName || bundleIdentity,
        relativePath,
        resolution,
        evidence: buildLwcFileEvidence(fileContent),
        narrative: null,
        _priority: 2
    };
}

function buildLwcFileItem(file, fileContent, bundle, options = {}) {
    const items = [];
    const relativePath = normalizePosixPath(file.relativePath);
    const bundleIdentity = bundle.bundleIdentity;
    const evidence = buildLwcFileEvidence(fileContent);
    const fileResolution = mapLwcFileResolution(file);
    const changed = isChangedLwcFile(file);
    const strategy = file.resolutionStrategy;

    const includeFileLevel =
        changed &&
        strategy !== 'JAVASCRIPT_METHOD_MERGE' &&
        options.skipFileWhenMethodDetail !== true;

    if (includeFileLevel) {
        items.push({
            changeId: `${bundleIdentity}:file:${relativePath}`,
            entityType: 'LWC_FILE',
            entityLabel: relativePath.split('/').pop(),
            groupId: bundleIdentity,
            groupLabel: bundle.metadataName || bundleIdentity,
            relativePath,
            resolution: fileResolution,
            evidence,
            narrative: null,
            _priority:
                fileResolution.kind === RESOLUTION_KIND.USER_SELECTED
                    ? 1
                    : fileResolution.kind === RESOLUTION_KIND.UNKNOWN
                      ? 4
                      : 2
        });
    }

    items.push(...buildLwcDeclarationItems(file, fileContent, bundle));

    const textItem = buildLwcTextConflictItem(file, fileContent, bundle);

    if (textItem) {
        items.push(textItem);
    }

    return items;
}

function findApexClassBlock(finalPayload, metadataName) {
    return (finalPayload?.classes || []).find(
        (entry) => entry.metadataName === metadataName
    );
}

function findLwcFileContent(finalPayload, bundleIdentity, relativePath) {
    const path = normalizePosixPath(relativePath);

    if (finalPayload?.fileAnalysis) {
        return finalPayload.fileAnalysis;
    }

    return (finalPayload?.changedFileContexts || []).find(
        (entry) =>
            entry.bundleIdentity === bundleIdentity &&
            normalizePosixPath(entry.relativePath) === path
    );
}

function dedupeItems(items) {
    const seen = new Set();
    const result = [];

    for (const item of items) {
        if (seen.has(item.changeId)) {
            continue;
        }

        seen.add(item.changeId);
        result.push(item);
    }

    return result;
}

function prioritizeAndCap(items, cap) {
    const sorted = [...items].sort((left, right) => {
        if (left._priority !== right._priority) {
            return left._priority - right._priority;
        }

        return String(left.changeId).localeCompare(String(right.changeId));
    });

    const included = sorted.slice(0, cap);
    const omitted = Math.max(0, sorted.length - included.length);

    return { included, omitted, totalEligible: sorted.length };
}

function compactIndexForPrompt(items) {
    return items.map((item) => ({
        changeId: item.changeId,
        entityLabel: item.entityLabel,
        entityType: item.entityType,
        evidence: item.evidence
    }));
}

function buildApexProposedChangeIndex(session, request, finalPayload, scopeUnits) {
    const units =
        scopeUnits || listApexUnitsInScope(session, { scope: request.scope, metadataName: request.metadataName });
    const allItems = [];

    for (const unit of units) {
        const classBlock = findApexClassBlock(finalPayload, unit.metadataName);

        if (unit.mergeMode === 'METHOD') {
            allItems.push(...buildApexMethodItems(unit, classBlock));
        } else {
            const classItem = buildApexFullClassItem(unit, classBlock);

            if (classItem) {
                allItems.push(classItem);
            }
        }
    }

    const deduped = dedupeItems(allItems);
    const cap = ITEM_CAP_BY_SCOPE[request.scope] || ITEM_CAP_BY_SCOPE.OVERALL;
    const { included, omitted, totalEligible } = prioritizeAndCap(deduped, cap);

    return {
        items: included,
        coverage: {
            totalEligibleItems: totalEligible,
            includedItems: included.length,
            omittedItems: omitted
        },
        promptIndex: compactIndexForPrompt(included)
    };
}

function collectLwcFilesForScope(session, request) {
    if (request.scope === 'FILE') {
        const bundle = (session.bundles || []).find(
            (entry) => entry.bundleIdentity === request.bundleIdentity
        );

        if (!bundle) {
            return [];
        }

        const file = (bundle.preview?.files || []).find(
            (entry) =>
                normalizePosixPath(entry.relativePath) ===
                normalizePosixPath(request.relativePath)
        );

        return file ? [{ bundle, file }] : [];
    }

    const bundles =
        request.scope === 'BUNDLE'
            ? (session.bundles || []).filter(
                  (entry) => entry.bundleIdentity === request.bundleIdentity
              )
            : session.bundles || [];

    const pairs = [];

    for (const bundle of bundles) {
        for (const file of bundle.preview?.files || []) {
            if (request.scope === 'OVERALL' && !isChangedLwcFile(file)) {
                continue;
            }

            if (request.scope === 'BUNDLE' && !isChangedLwcFile(file)) {
                continue;
            }

            pairs.push({ bundle, file });
        }
    }

    return pairs;
}

function buildLwcProposedChangeIndex(session, request, finalPayload) {
    const pairs = collectLwcFilesForScope(session, request);
    const allItems = [];

    for (const { bundle, file } of pairs) {
        const fileContent = findLwcFileContent(
            finalPayload,
            bundle.bundleIdentity,
            file.relativePath
        );
        const skipFileWhenMethodDetail =
            file.resolutionStrategy === 'JAVASCRIPT_METHOD_MERGE';

        allItems.push(
            ...buildLwcFileItem(file, fileContent, bundle, {
                skipFileWhenMethodDetail
            })
        );
    }

    const deduped = dedupeItems(allItems);
    const cap = ITEM_CAP_BY_SCOPE[request.scope] || ITEM_CAP_BY_SCOPE.OVERALL;
    const { included, omitted, totalEligible } = prioritizeAndCap(deduped, cap);

    return {
        items: included,
        coverage: {
            totalEligibleItems: totalEligible,
            includedItems: included.length,
            omittedItems: omitted
        },
        promptIndex: compactIndexForPrompt(included)
    };
}

function buildProposedChangeIndex({
    mergeKind,
    session,
    request,
    finalPayload,
    scopeUnits
}) {
    if (mergeKind === 'APEX') {
        return buildApexProposedChangeIndex(session, request, finalPayload, scopeUnits);
    }

    return buildLwcProposedChangeIndex(session, request, finalPayload);
}

function attachCoverageToItems(items, coverage) {
    const withMeta = items.map((item) => ({ ...item }));

    Object.defineProperty(withMeta, '_coverage', {
        value: coverage,
        enumerable: false
    });

    return withMeta;
}

module.exports = {
    SCHEMA_VERSION,
    ITEM_CAP_BY_SCOPE,
    RESOLUTION_KIND,
    EVIDENCE_STATE,
    buildProposedChangeIndex,
    attachCoverageToItems,
    compactIndexForPrompt,
    mapPromptSideEvidence,
    buildApexClassEvidence,
    buildLwcFileEvidence,
    dedupeItems,
    prioritizeAndCap
};