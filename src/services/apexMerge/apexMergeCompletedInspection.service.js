'use strict';

const { MERGE_ERROR, ApexMergeError } = require('./apexMerge.errors');
const { SESSION_STATUS } = require('./mergeSession.store');
const {
    PUBLISH_STATE,
    resolvePublishNoGitCommitEvidence
} = require('./apexMergePublish.service');
const MAX_APEX_INSPECTION_ENVELOPE_BYTES = 512 * 1024;
const MAX_INSPECTION_BODY_CHARS = 32_000;
const MAX_THREE_WAY_SIDE_CHARS = 8_000;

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

function assertCompletedInspectionEligible(session) {
    if (!session) {
        throw new ApexMergeError(
            MERGE_ERROR.SESSION_NOT_FOUND,
            'Merge session was not found or has expired.'
        );
    }

    if (
        session.status !== SESSION_STATUS.SEALED &&
        session.status !== SESSION_STATUS.REVERTED
    ) {
        throw new ApexMergeError(
            MERGE_ERROR.INSPECTION_NOT_AVAILABLE,
            'Completed Apex inspection is available only for sealed or reverted sessions.',
            { status: session.status }
        );
    }

    if (!session.manifest) {
        throw new ApexMergeError(
            MERGE_ERROR.INSPECTION_NOT_AVAILABLE,
            'Sealed manifest is required for completed Apex inspection.',
            { status: session.status }
        );
    }
}

function buildThreeWayProjection(unit) {
    const cls = unit.threeWay?.cls;

    if (!cls) {
        return { present: false, sides: null };
    }

    const sides = {};
    let truncated = false;

    for (const sideKey of ['base', 'source', 'destination']) {
        if (cls[sideKey] === undefined || cls[sideKey] === null) {
            continue;
        }

        const part = truncateText(cls[sideKey], MAX_THREE_WAY_SIDE_CHARS);
        truncated = truncated || part.truncated;
        sides[sideKey] = part.text;
    }

    return {
        present: Object.keys(sides).length > 0,
        sides,
        truncated: truncated || undefined
    };
}

function boundClassInspection(unit) {
    const { mapClassPreviewResponse } = require('./mergeSession.service');
    const mapped = mapClassPreviewResponse(unit);
    const limitations = [];

    if (unit.methodMerge?.methodResolutions?.length) {
        mapped.methodResolutions = unit.methodMerge.methodResolutions;
    }

    if (unit.methodMerge?.declarationResolutions?.length) {
        mapped.declarationResolutions = unit.methodMerge.declarationResolutions;
    }

    if (unit.methodMerge?.nestedClassResolutions?.length) {
        mapped.nestedClassResolutions = unit.methodMerge.nestedClassResolutions;
    }

    const threeWayCls = buildThreeWayProjection(unit);

    if (threeWayCls.present) {
        mapped.threeWayCls = threeWayCls;
    } else {
        limitations.push('THREE_WAY_CLS_NOT_RETAINED');
    }

    const metaThreeWay = unit.threeWay?.metaXml;

    if (metaThreeWay) {
        const metaSides = {};
        let metaTruncated = false;

        for (const sideKey of ['base', 'source', 'destination']) {
            if (metaThreeWay[sideKey] === undefined || metaThreeWay[sideKey] === null) {
                continue;
            }

            const part = truncateText(metaThreeWay[sideKey], MAX_THREE_WAY_SIDE_CHARS);
            metaTruncated = metaTruncated || part.truncated;
            metaSides[sideKey] = part.text;
        }

        if (Object.keys(metaSides).length) {
            mapped.threeWayMetaXml = {
                sides: metaSides,
                truncated: metaTruncated || undefined
            };
        }
    }

    for (const field of ['mergedContent', 'mergedMetaXml']) {
        if (typeof mapped[field] === 'string' && mapped[field].length > MAX_INSPECTION_BODY_CHARS) {
            const part = truncateText(mapped[field], MAX_INSPECTION_BODY_CHARS);
            mapped[field] = part.text;
            mapped[`${field}Truncated`] = true;
            limitations.push(`${field.toUpperCase()}_TRUNCATED_FOR_INSPECTION`);
        }
    }

    if (mapped.preview) {
        for (const key of ['cls', 'metaXml']) {
            if (
                typeof mapped.preview[key] === 'string' &&
                mapped.preview[key].length > MAX_INSPECTION_BODY_CHARS
            ) {
                const part = truncateText(mapped.preview[key], MAX_INSPECTION_BODY_CHARS);
                mapped.preview[key] = part.text;
            }
        }
    }

    return { classInspection: mapped, limitations };
}

function buildDeploymentEvidenceProjection(session) {
    const publish = session.publish || {};
    const grant = session.artifactHandoff || {};
    const superseded =
        session.manifest?.deploymentEvidenceSuperseded === true ||
        session.status === SESSION_STATUS.REVERTED;

    return {
        deployable:
            !superseded &&
            publish.publishState === PUBLISH_STATE.PUBLISHED &&
            grant.authorized === true,
        artifactHandoffAuthorized: grant.authorized === true,
        deploymentEvidenceSuperseded: superseded,
        supersededReason: session.manifest?.supersededReason || grant.revokeReason || null,
        publishedCommitSha: publish.publishedCommitSha || null,
        revertCommitSha: session.revert?.revertCommitSha ?? null
    };
}

function buildCompletedApexInspection(session, request = {}) {
    assertCompletedInspectionEligible(session);

    const focusMetadataName = request.metadataName
        ? String(request.metadataName).trim()
        : null;
    let units = session.classes || [];

    if (focusMetadataName) {
        units = units.filter((entry) => entry.metadataName === focusMetadataName);

        if (!units.length) {
            throw new ApexMergeError(
                MERGE_ERROR.INVALID_REQUEST,
                'metadataName is not part of this merge session.',
                { metadataName: focusMetadataName }
            );
        }
    }

    const limitations = [];
    const classes = [];

    for (const unit of units) {
        const { classInspection, limitations: unitLimits } = boundClassInspection(unit);
        classes.push(classInspection);
        limitations.push(...unitLimits);
    }

    const inspection = {
        inspectionScope:
            session.status === SESSION_STATUS.REVERTED
                ? 'COMPLETED_REVERTED'
                : 'COMPLETED_SEALED',
        mergeSessionId: session.mergeSessionId,
        status: session.status,
        sealedAt: session.sealedAt || null,
        comparisonId: session.comparisonId,
        deploymentPlanId: session.deploymentPlanId,
        publishedCommitSha: session.publish?.publishedCommitSha || null,
        publish: session.publish
            ? {
                  publishState: session.publish.publishState,
                  publishedAt: session.publish.publishedAt || null,
                  publishedClasses: session.publish.publishedClasses || [],
                  noGitCommit: resolvePublishNoGitCommitEvidence(session)
              }
            : null,
        revert: session.revert || null,
        apexMergeManifest: JSON.parse(JSON.stringify(session.manifest)),
        deploymentEvidence: buildDeploymentEvidenceProjection(session),
        gitPins: session.gitPins || null,
        inputMergePins: session.inputMergePins || null,
        classes,
        limitations: [...new Set(limitations)]
    };

    const envelopeBytes = Buffer.byteLength(JSON.stringify(inspection), 'utf8');

    if (envelopeBytes > MAX_APEX_INSPECTION_ENVELOPE_BYTES) {
        throw new ApexMergeError(
            MERGE_ERROR.INSPECTION_NOT_AVAILABLE,
            'Completed inspection projection exceeds supported size limits.',
            {
                byteLength: envelopeBytes,
                maxBytes: MAX_APEX_INSPECTION_ENVELOPE_BYTES
            }
        );
    }

    return inspection;
}

module.exports = {
    MAX_APEX_INSPECTION_ENVELOPE_BYTES,
    buildCompletedApexInspection,
    assertCompletedInspectionEligible,
    buildDeploymentEvidenceProjection
};