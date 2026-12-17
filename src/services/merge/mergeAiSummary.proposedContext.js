'use strict';

const crypto = require('crypto');
const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('../lwcMerge/lwcMergeSession.errors');
const { ApexMergeError, MERGE_ERROR } = require('../apexMerge/apexMerge.errors');
const { computeSessionReadiness } = require('../lwcMerge/lwcMergeResolution.service');
const { CHANGE_CLASSIFICATION } = require('../lwcMerge/lwcMergeInventory.service');
const { RESOLUTION_STATUS } = require('../lwcMerge/lwcMergeFile.service');
const {
    buildSelectedFileContentPreview,
    CONTENT_AVAILABILITY
} = require('../lwcMerge/lwcMergeFileContentPreview.service');
const { withLwcMergeRepository } = require('../lwcMerge/lwcMergeSessionGit.util');
const { assertBranchPinsMatchSession } = require('../lwcMerge/lwcMergeSessionGit.util');
const { readApexPublishedFileBytes } = require('./mergePublishedFileReview.service');
const {
    buildMethodConflictSummariesAll
} = require('../apexMerge/apexMergeMethodSession.service');
const {
    aggregateLwcBundleStatistics,
    computeLwcFileStatistics,
    isFileUnresolved
} = require('./mergeAiSummary.lwcFacts');
const {
    MERGE_AI_SUMMARY_ERROR,
    MergeAiSummaryError
} = require('./mergeAiSummary.errors');
const {
    buildChangeFocusedExcerpt,
    buildPromptSideFromChangeFocus,
    recordExcerptLimits,
    apexMethodPriorityHints,
    buildBundleRelationshipHints,
    perClassExcerptBudget
} = require('./mergeAiSummary.changeFocus');

const METHOD_MERGE_MODE = 'METHOD';

function normalizePosixPath(value) {
    return String(value || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/\/+/g, '/');
}

function findLwcBundle(session, bundleIdentity) {
    const bundle = (session.bundles || []).find(
        (entry) => entry.bundleIdentity === bundleIdentity
    );

    if (!bundle) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.IDENTITY_NOT_FOUND,
            'bundleIdentity is not part of this merge session.',
            { bundleIdentity },
            404
        );
    }

    return bundle;
}

function findLwcBundleFile(bundle, relativePath) {
    const normalizedPath = normalizePosixPath(relativePath);
    const file = bundle.preview?.files?.find(
        (entry) => entry.relativePath === normalizedPath
    );

    if (!file) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.IDENTITY_NOT_FOUND,
            'relativePath is not part of this bundle preview.',
            { relativePath: normalizedPath },
            404
        );
    }

    const inventoryFile = bundle.inventory?.files?.find(
        (entry) => entry.relativePath === normalizedPath
    );

    if (!inventoryFile) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.IDENTITY_NOT_FOUND,
            'relativePath is not part of this bundle inventory.',
            { relativePath: normalizedPath },
            404
        );
    }

    return { file, inventoryFile };
}

function truncateText(value, maxChars) {
    const text = String(value ?? '');

    if (text.length <= maxChars) {
        return { text, truncated: false };
    }

    return {
        text: `${text.slice(0, maxChars)}\n…[truncated]`,
        truncated: true
    };
}

function sideToPromptSide(side, maxChars, limits, comparisonTexts = null, options = {}) {
    if (!side) {
        return { availability: CONTENT_AVAILABILITY.OMITTED };
    }

    if (side.availability !== CONTENT_AVAILABILITY.PRESENT) {
        return {
            availability: side.availability,
            byteLength: side.byteLength ?? null,
            sha256: side.sha256 ?? null
        };
    }

    if (!comparisonTexts) {
        const excerpt = truncateText(side.text, maxChars);

        if (excerpt.truncated) {
            limits.contextLimited = true;
            limits.truncatedSections.push('code_excerpt');
        }

        return {
            availability: side.availability,
            encoding: side.encoding || 'utf-8',
            excerpt: excerpt.text,
            excerptMode: excerpt.truncated ? 'PREFIX_TRUNCATED' : 'COMPLETE',
            byteLength: side.byteLength ?? null,
            sha256: side.sha256 ?? null,
            truncated: excerpt.truncated
        };
    }

    return buildPromptSideFromChangeFocus(
        { ...side, availability: CONTENT_AVAILABILITY.PRESENT },
        maxChars,
        limits,
        comparisonTexts,
        options
    );
}

function buildLwcComparisonTexts(preview) {
    const readSideText = (side) =>
        side?.availability === CONTENT_AVAILABILITY.PRESENT ? side.text : null;

    return {
        sourceText: readSideText(preview.source),
        destinationText: readSideText(preview.destination),
        proposedText:
            preview.proposed?.availability === CONTENT_AVAILABILITY.DELETED
                ? ''
                : readSideText(preview.proposed)
    };
}

function lwcMethodPriorityHints(file) {
    const hints = [];
    const preview = file?.methodMergePreview;

    if (!preview) {
        return hints;
    }

    for (const method of preview.methods || []) {
        const key = method.methodKey || method.name;

        if (key) {
            hints.push(key);
        }
    }

    for (const unresolved of preview.unresolvedMethods || []) {
        if (unresolved?.methodKey) {
            hints.push(unresolved.methodKey);
        }
    }

    return hints;
}

function summarizeMethodMergePreview(preview) {
    if (!preview) {
        return null;
    }

    return {
        fullyResolved: preview.fullyResolved === true,
        methods: (preview.methods || []).map((entry) => ({
            methodKey: entry.methodKey || entry.name,
            status: entry.status,
            chosenFrom: entry.chosenFrom || null,
            included: entry.included !== false
        })),
        unresolvedMethods: preview.unresolvedMethods || [],
        orderingConflicts: preview.orderingConflicts || [],
        declarationResolutions: preview.declarationResolutions || null
    };
}

function isChangedLwcFile(file) {
    return (
        file.changeClassification !== CHANGE_CLASSIFICATION.UNCHANGED ||
        file.proposedAction === 'ADD' ||
        file.proposedAction === 'DELETE'
    );
}

function buildReadinessFacts(session) {
    const readiness = session.previewIdentity
        ? computeSessionReadiness(session.bundles, session.previewIdentity)
        : null;

    return {
        publicationReady: readiness?.readyToSeal === true,
        readinessRequirements: readiness?.requirements || null
    };
}

function assertLwcRevision(session, expectedRevision) {
    const expected = Number(expectedRevision);

    if (!Number.isFinite(expected) || expected < 1) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.INVALID_REQUEST,
            'expectedRevision is required for LWC PROPOSED summaries.',
            {},
            400
        );
    }

    if (session.revision !== expected) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.REVISION_MISMATCH,
            'Session revision does not match expectedRevision.',
            { expectedRevision: expected, currentRevision: session.revision },
            409
        );
    }
}

async function loadLwcFilePreview(session, bundle, relativePath, limits) {
    const { file, inventoryFile } = findLwcBundleFile(bundle, relativePath);

    if (typeof limits.loadFilePreview === 'function') {
        return limits.loadFilePreview(session, bundle, relativePath, file);
    }

    if (isFileUnresolved(file)) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE,
            'Requested file still has unresolved merge decisions.',
            { relativePath },
            422
        );
    }

    let preview;

    await withLwcMergeRepository(session.repoUrl, async ({ repoPath }) => {
        await assertBranchPinsMatchSession(repoPath, session);
        preview = await buildSelectedFileContentPreview({
            session,
            bundle,
            relativePath: normalizePosixPath(relativePath),
            filePreview: file,
            inventoryFile,
            repoPath,
            historicalInspection: false
        });
    });

    const maxChars = limits.maxFileExcerptChars;
    const comparisonTexts = buildLwcComparisonTexts(preview);
    const priorityHints = lwcMethodPriorityHints(file);
    const sectionPrefix = `${bundle.bundleIdentity}:${preview.relativePath}`;

    return {
        file,
        fileContent: {
            bundleIdentity: bundle.bundleIdentity,
            relativePath: preview.relativePath,
            fileType: preview.fileType,
            changeClassification: preview.changeClassification,
            resolutionStatus: preview.resolutionStatus,
            resolutionStrategy: file.resolutionStrategy || null,
            proposedAction: file.proposedAction || null,
            conflict: file.conflict
                ? {
                      kind: file.conflict.kind,
                      reason: file.conflict.reason
                  }
                : null,
            methodMerge: summarizeMethodMergePreview(file.methodMergePreview),
            base: sideToPromptSide(preview.base, maxChars, limits, comparisonTexts, {
                sideRole: 'PROPOSED',
                sectionKey: `${sectionPrefix}:base`
            }),
            source: sideToPromptSide(preview.source, maxChars, limits, comparisonTexts, {
                sideRole: 'SOURCE',
                priorityHints,
                sectionKey: `${sectionPrefix}:source`
            }),
            destination: sideToPromptSide(
                preview.destination,
                maxChars,
                limits,
                comparisonTexts,
                {
                    sideRole: 'DESTINATION',
                    priorityHints,
                    sectionKey: `${sectionPrefix}:destination`
                }
            ),
            proposed: sideToPromptSide(preview.proposed, maxChars, limits, comparisonTexts, {
                sideRole: 'PROPOSED',
                priorityHints,
                sectionKey: `${sectionPrefix}:proposed`
            }),
            comparisonBaselines: {
                addedOrRemovedVsSource: preview.source?.availability === CONTENT_AVAILABILITY.ABSENT,
                addedOrRemovedVsDestination:
                    preview.destination?.availability === CONTENT_AVAILABILITY.ABSENT
            }
        }
    };
}

async function buildLwcProposedFileContext(session, request, limits) {
    const bundle = findLwcBundle(session, request.bundleIdentity);
    const { file, fileContent } = await loadLwcFilePreview(
        session,
        bundle,
        request.relativePath,
        limits
    );

    const fileStats = computeLwcFileStatistics([file]);
    const readinessFacts = buildReadinessFacts(session);
    const hasCodeEvidence =
        [fileContent.source, fileContent.destination, fileContent.proposed].some(
            (side) => side?.excerpt
        ) ||
        fileContent.proposed?.availability === CONTENT_AVAILABILITY.DELETED;

    if (!hasCodeEvidence && isChangedLwcFile(file)) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.CONTEXT_UNAVAILABLE,
            'Insufficient code context is available for this file.',
            { relativePath: request.relativePath },
            422
        );
    }

    const relationshipHints = buildBundleRelationshipHints(request.bundleIdentity, [
        fileContent
    ]);

    return {
        eligibleUnitCount: 1,
        facts: {
            ...fileStats,
            bundleIdentity: request.bundleIdentity,
            relativePath: fileContent.relativePath,
            ...readinessFacts
        },
        payload: {
            analysisTarget: 'PROPOSED',
            mergeKind: 'LWC',
            scope: 'FILE',
            bundleIdentity: request.bundleIdentity,
            relativePath: fileContent.relativePath,
            contentRevision: session.revision,
            previewIdentity: session.previewIdentity || null,
            fileAnalysis: fileContent,
            bundleRelationshipHints: relationshipHints,
            contextNotes: limits
        }
    };
}

async function buildLwcProposedBundleContext(session, request, limits, budgets) {
    const bundles =
        request.scope === 'BUNDLE'
            ? [findLwcBundle(session, request.bundleIdentity)]
            : session.bundles || [];

    const fileContexts = [];

    for (const bundle of bundles) {
        for (const file of bundle.preview?.files || []) {
            if (!isChangedLwcFile(file) && request.scope === 'OVERALL') {
                continue;
            }

            if (request.scope === 'BUNDLE' && !isChangedLwcFile(file)) {
                continue;
            }

            if (budgets?.isContextPrepExpired?.()) {
                throw new MergeAiSummaryError(
                    MERGE_AI_SUMMARY_ERROR.CONTEXT_PREP_TIMEOUT,
                    'Merge summary context preparation timed out.',
                    {},
                    504
                );
            }

            if (isFileUnresolved(file)) {
                throw new MergeAiSummaryError(
                    MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE,
                    'Requested merge scope still has unresolved merge decisions.',
                    {
                        bundleIdentity: bundle.bundleIdentity,
                        relativePath: file.relativePath
                    },
                    422
                );
            }

            try {
                const { fileContent } = await loadLwcFilePreview(
                    session,
                    bundle,
                    file.relativePath,
                    limits
                );
                fileContexts.push(fileContent);
            } catch (error) {
                if (error instanceof MergeAiSummaryError) {
                    throw error;
                }

                limits.gitReadFailures += 1;
            }
        }
    }

    const metadataOnly = [];

    for (const bundle of bundles) {
        for (const file of bundle.preview?.files || []) {
            if (isChangedLwcFile(file)) {
                continue;
            }

            metadataOnly.push({
                bundleIdentity: bundle.bundleIdentity,
                relativePath: file.relativePath,
                changeClassification: file.changeClassification,
                resolutionStatus: file.resolutionStatus,
                metadataOnly: true
            });
        }
    }

    metadataOnly.sort((left, right) => {
        const byBundle = String(left.bundleIdentity).localeCompare(
            String(right.bundleIdentity)
        );

        if (byBundle !== 0) {
            return byBundle;
        }

        return String(left.relativePath).localeCompare(String(right.relativePath));
    });

    const stats = aggregateLwcBundleStatistics(bundles);
    const relationshipHintsByBundle = {};

    for (const bundle of bundles) {
        const contexts = fileContexts.filter(
            (entry) => entry.bundleIdentity === bundle.bundleIdentity
        );
        relationshipHintsByBundle[bundle.bundleIdentity] = buildBundleRelationshipHints(
            bundle.bundleIdentity,
            contexts
        );
    }

    return {
        eligibleUnitCount:
            request.scope === 'BUNDLE' ? 1 : (session.bundles || []).length,
        facts: {
            bundleCount: bundles.length,
            ...stats,
            ...buildReadinessFacts(session),
            ...(request.scope === 'BUNDLE'
                ? { bundleIdentity: request.bundleIdentity }
                : {})
        },
        payload: {
            analysisTarget: 'PROPOSED',
            mergeKind: 'LWC',
            scope: request.scope,
            contentRevision: session.revision,
            previewIdentity: session.previewIdentity || null,
            changedFileContexts: fileContexts,
            unchangedFiles: metadataOnly,
            bundleRelationshipHints: relationshipHintsByBundle,
            contextNotes: limits
        }
    };
}

async function loadApexSideExcerpt(session, commitSha, filePath, limits, readBytes, excerptContext = {}) {
    if (!commitSha || !filePath) {
        return null;
    }

    const bytes = await readBytes(session, commitSha, filePath);

    if (!bytes) {
        limits.gitReadFailures += 1;
        return null;
    }

    const fullText = bytes.toString('utf8');
    const focused = buildChangeFocusedExcerpt({
        text: fullText,
        maxChars: limits.maxClassExcerptChars,
        sourceText: excerptContext.sourceText ?? null,
        destinationText: excerptContext.destinationText ?? null,
        proposedText: excerptContext.proposedText ?? fullText,
        priorityHints: excerptContext.priorityHints || [],
        sideRole: excerptContext.sideRole || 'SOURCE'
    });

    recordExcerptLimits(limits, focused, filePath);

    return {
        commitSha,
        relativePath: filePath,
        excerpt: focused.excerpt,
        excerptMode: focused.excerptMode,
        truncated: focused.truncated,
        comparisons: focused.comparisons,
        changeRegions: focused.changeRegions
    };
}

async function readApexGitFileText(session, commitSha, filePath, readBytes) {
    if (!commitSha || !filePath) {
        return null;
    }

    const bytes = await readBytes(session, commitSha, filePath);

    if (!bytes) {
        return null;
    }

    return bytes.toString('utf8');
}

function assertApexUnitProposedEligible(unit) {
    if (unit.mergeMode === METHOD_MERGE_MODE) {
        const methodMerge = unit.methodMerge || {};

        if (methodMerge.compositionReady !== true && methodMerge.resolved !== true) {
            throw new MergeAiSummaryError(
                MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE,
                'Apex class method merge is not fully composed.',
                { metadataName: unit.metadataName },
                422
            );
        }

        if ((methodMerge.conflictCount ?? 0) > 0 && methodMerge.resolved !== true) {
            throw new MergeAiSummaryError(
                MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE,
                'Apex class still has unresolved method conflicts.',
                { metadataName: unit.metadataName },
                422
            );
        }

        return;
    }

    if (unit.artifacts?.cls?.conflict === true || unit.artifacts?.metaXml?.conflict === true) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.PROPOSED_UNAVAILABLE,
            'Apex class still has unresolved full-file conflicts.',
            { metadataName: unit.metadataName },
            422
        );
    }
}

async function buildApexClassContextBlock(session, unit, limits, readApexBytes) {
    assertApexUnitProposedEligible(unit);

    const sourceSha = session.gitPins?.sourceHeadSha;
    const destinationSha = session.gitPins?.destinationHeadSha;
    const conflictSummaries = buildMethodConflictSummariesAll(
        unit.metadataName,
        unit.methodMerge || {}
    );
    const priorityHints = [
        ...apexMethodPriorityHints(unit),
        ...conflictSummaries
            .map((entry) => entry.methodKey || entry.artifact)
            .filter(Boolean)
    ];
    const proposedClsText = unit.artifacts?.cls?.content || '';
    const proposedMetaText = unit.artifacts?.metaXml?.content || '';

    const sourceClsText = await readApexGitFileText(
        session,
        sourceSha,
        unit.filePath,
        readApexBytes
    );
    const destinationClsText = await readApexGitFileText(
        session,
        destinationSha,
        unit.filePath,
        readApexBytes
    );
    const sourceMetaText = await readApexGitFileText(
        session,
        sourceSha,
        unit.metaXmlPath,
        readApexBytes
    );
    const destinationMetaText = await readApexGitFileText(
        session,
        destinationSha,
        unit.metaXmlPath,
        readApexBytes
    );

    if (!sourceClsText || !destinationClsText) {
        limits.gitReadFailures += 1;
    }

    const sourceExcerpts = [];
    const destinationExcerpts = [];
    const paths = [
        {
            path: unit.filePath,
            proposedText: proposedClsText,
            sourceText: sourceClsText,
            destinationText: destinationClsText
        },
        {
            path: unit.metaXmlPath,
            proposedText: proposedMetaText,
            sourceText: sourceMetaText,
            destinationText: destinationMetaText
        }
    ].filter((entry) => entry.path);

    for (const entry of paths) {
        const excerptContext = {
            proposedText: entry.proposedText,
            sourceText: entry.sourceText,
            destinationText: entry.destinationText,
            priorityHints
        };

        const source = await loadApexSideExcerpt(
            session,
            sourceSha,
            entry.path,
            limits,
            readApexBytes,
            { ...excerptContext, sideRole: 'SOURCE' }
        );
        const destination = await loadApexSideExcerpt(
            session,
            destinationSha,
            entry.path,
            limits,
            readApexBytes,
            { ...excerptContext, sideRole: 'DESTINATION' }
        );

        if (source) {
            sourceExcerpts.push(source);
        }

        if (destination) {
            destinationExcerpts.push(destination);
        }
    }

    const focusedCls = buildChangeFocusedExcerpt({
        text: proposedClsText,
        maxChars: limits.maxClassExcerptChars,
        sourceText: sourceClsText,
        destinationText: destinationClsText,
        proposedText: proposedClsText,
        priorityHints,
        sideRole: 'PROPOSED'
    });
    const focusedMeta = buildChangeFocusedExcerpt({
        text: proposedMetaText,
        maxChars: limits.maxClassExcerptChars,
        sourceText: sourceMetaText,
        destinationText: destinationMetaText,
        proposedText: proposedMetaText,
        priorityHints,
        sideRole: 'PROPOSED'
    });

    recordExcerptLimits(limits, focusedCls, `${unit.metadataName}:proposed.cls`);
    recordExcerptLimits(limits, focusedMeta, `${unit.metadataName}:proposed.metaXml`);

    const digest = {
        metadataName: unit.metadataName,
        filePath: unit.filePath,
        mergeMode: unit.mergeMode || 'FULL',
        conflictState: unit.conflictState,
        proposed: {
            cls: focusedCls.excerpt,
            clsExcerptMode: focusedCls.excerptMode,
            metaXml: focusedMeta.excerpt,
            metaXmlExcerptMode: focusedMeta.excerptMode,
            comparisons: {
                cls: focusedCls.comparisons,
                metaXml: focusedMeta.comparisons
            },
            changeRegions: {
                cls: focusedCls.changeRegions,
                metaXml: focusedMeta.changeRegions
            }
        },
        sourceGitExcerpts: sourceExcerpts,
        destinationGitExcerpts: destinationExcerpts
    };

    if (unit.mergeMode === METHOD_MERGE_MODE) {
        digest.methodMerge = {
            methods: unit.methodMerge?.methods || [],
            methodResolutions: unit.methodMerge?.methodResolutions || [],
            conflictSummaries: buildMethodConflictSummariesAll(
                unit.metadataName,
                unit.methodMerge || {}
            ),
            resolved: unit.methodMerge?.resolved === true,
            compositionReady: unit.methodMerge?.compositionReady === true
        };
    }

    return digest;
}

function listApexUnitsInScope(session, request) {
    let units = session.classes || [];

    if (request.scope === 'CLASS') {
        units = units.filter((unit) => unit.metadataName === request.metadataName);

        if (!units.length) {
            throw new MergeAiSummaryError(
                MERGE_AI_SUMMARY_ERROR.IDENTITY_NOT_FOUND,
                'metadataName is not part of this merge session.',
                { metadataName: request.metadataName },
                404
            );
        }
    }

    return units;
}

function computeApexContentFingerprint(session, units) {
    const manifestDigest = session.manifest?.integrityDigest || null;
    const payload = {
        manifestIntegrityDigest: manifestDigest,
        units: units.map((unit) => ({
            metadataName: unit.metadataName,
            mergeMode: unit.mergeMode,
            clsSha256: crypto
                .createHash('sha256')
                .update(unit.artifacts?.cls?.content || '', 'utf8')
                .digest('hex'),
            metaSha256: crypto
                .createHash('sha256')
                .update(unit.artifacts?.metaXml?.content || '', 'utf8')
                .digest('hex'),
            methodResolutions: unit.methodMerge?.methodResolutions || []
        }))
    };

    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function buildApexProposedContext(session, request, limits, readApexBytes, budgets) {
    const units = listApexUnitsInScope(session, request);
    const contextUnits = units.slice(0, limits.maxOverallUnits);

    if (units.length > limits.maxOverallUnits) {
        limits.contextLimited = true;
        limits.omittedUnits = units.length - contextUnits.length;
    }

    const classContexts = [];
    const perClassBudget = perClassExcerptBudget(
        contextUnits.length,
        limits.maxClassExcerptChars
    );

    for (const unit of contextUnits) {
        if (budgets?.isContextPrepExpired?.()) {
            throw new MergeAiSummaryError(
                MERGE_AI_SUMMARY_ERROR.CONTEXT_PREP_TIMEOUT,
                'Merge summary context preparation timed out.',
                {},
                504
            );
        }

        const unitLimits = {
            ...limits,
            maxClassExcerptChars: perClassBudget
        };

        classContexts.push(
            await buildApexClassContextBlock(session, unit, unitLimits, readApexBytes)
        );
    }

    if (contextUnits.length > 1 && perClassBudget < limits.maxClassExcerptChars) {
        limits.contextLimited = true;
        limits.truncatedSections.push('apex_overall_per_class_budget');
    }

    const resolvedConflictCount = units.reduce((sum, unit) => {
        if (unit.mergeMode !== METHOD_MERGE_MODE) {
            return sum;
        }

        return (
            sum +
            buildMethodConflictSummariesAll(unit.metadataName, unit.methodMerge || {})
                .length
        );
    }, 0);

    const fingerprint = computeApexContentFingerprint(session, units);

    return {
        eligibleUnitCount: units.length,
        contentFingerprint: fingerprint,
        facts: {
            classCount: units.length,
            methodLevelClassCount: units.filter((u) => u.mergeMode === METHOD_MERGE_MODE)
                .length,
            resolvedConflictCount,
            ...(request.scope === 'CLASS'
                ? { metadataName: request.metadataName }
                : {})
        },
        payload: {
            analysisTarget: 'PROPOSED',
            mergeKind: 'APEX',
            scope: request.scope,
            contentFingerprint: fingerprint,
            manifestIntegrityDigest: session.manifest?.integrityDigest || null,
            classes: classContexts,
            contextNotes: limits
        }
    };
}

function captureProposedSnapshot(session, kind, scopeUnits, request) {
    if (kind === 'LWC') {
        return {
            revision: session.revision ?? null,
            previewIdentity: session.previewIdentity ?? null
        };
    }

    return {
        contentFingerprint: computeApexContentFingerprint(session, scopeUnits)
    };
}

function assertProposedSnapshotUnchanged(snapshot, session, kind, scopeUnits) {
    const current =
        kind === 'LWC'
            ? {
                  revision: session.revision ?? null,
                  previewIdentity: session.previewIdentity ?? null
              }
            : {
                  contentFingerprint: computeApexContentFingerprint(session, scopeUnits)
              };

    if (kind === 'LWC') {
        if (
            snapshot.revision !== current.revision ||
            snapshot.previewIdentity !== current.previewIdentity
        ) {
            throw new MergeAiSummaryError(
                MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE,
                'Merge session changed during AI summary generation.',
                {},
                409
            );
        }

        return;
    }

    if (snapshot.contentFingerprint !== current.contentFingerprint) {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.PROPOSED_OBSOLETE,
            'Apex merge artifacts changed during AI summary generation.',
            {},
            409
        );
    }
}

async function buildLwcPublishFileContext(
    session,
    request,
    review,
    readLwcBytes,
    limits
) {
    const bundle = findLwcBundle(session, request.bundleIdentity);
    const { file } = findLwcBundleFile(bundle, request.relativePath);
    const bytes = await readLwcBytes(session, review.commitSha, file.relativePath);
    const fileStats = computeLwcFileStatistics([file]);
    const excerpt = bytes
        ? truncateText(bytes.toString('utf8'), limits.maxFileExcerptChars)
        : { text: null, truncated: false };

    if (excerpt.truncated) {
        limits.contextLimited = true;
    }

  if (!bytes && file.proposedAction !== 'DELETE') {
        throw new MergeAiSummaryError(
            MERGE_AI_SUMMARY_ERROR.CONTEXT_UNAVAILABLE,
            'Published file content could not be loaded.',
            { relativePath: file.relativePath },
            422
        );
    }

    return {
        eligibleUnitCount: 1,
        facts: {
            ...fileStats,
            bundleIdentity: request.bundleIdentity,
            relativePath: file.relativePath
        },
        payload: {
            analysisTarget: 'PUBLISH',
            mergeKind: 'LWC',
            scope: 'FILE',
            publishedCommitSha: review.commitSha,
            bundleIdentity: request.bundleIdentity,
            relativePath: file.relativePath,
            fileAnalysis: {
                changeClassification: file.changeClassification,
                resolutionStatus: file.resolutionStatus,
                proposedAction: file.proposedAction || null,
                methodMerge: summarizeMethodMergePreview(file.methodMergePreview),
                published: {
                    source: 'published_git',
                    excerpt: excerpt.text,
                    truncated: excerpt.truncated
                }
            },
            contextNotes: limits
        }
    };
}

module.exports = {
    normalizePosixPath,
    findLwcBundle,
    findLwcBundleFile,
    assertLwcRevision,
    buildLwcProposedFileContext,
    buildLwcProposedBundleContext,
    buildLwcPublishFileContext,
    buildApexProposedContext,
    listApexUnitsInScope,
    computeApexContentFingerprint,
    captureProposedSnapshot,
    assertProposedSnapshotUnchanged,
    loadLwcFilePreview,
    isChangedLwcFile
};