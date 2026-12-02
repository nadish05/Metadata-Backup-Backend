'use strict';

const crypto = require('crypto');

const SESSION_SCHEMA_VERSION = 1;

const SESSION_STATUS = Object.freeze({
    CREATED: 'CREATED',
    PREVIEW_READY: 'PREVIEW_READY',
    RESOLUTION_REQUIRED: 'RESOLUTION_REQUIRED',
    READY_TO_SEAL: 'READY_TO_SEAL',
    SEALED: 'SEALED',
    EXPIRED: 'EXPIRED'
});

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 200;
const DEFAULT_MAX_BUNDLES_PER_SESSION = 25;
const DEFAULT_MAX_FILES_PER_SESSION = 600;

const sessionStore = new Map();

let ttlMs = DEFAULT_TTL_MS;
let maxAgeMs = DEFAULT_MAX_AGE_MS;
let maxSessions = DEFAULT_MAX_SESSIONS;

function generateLwcMergeSessionId() {
    return `lwc_merge_${crypto.randomUUID()}`;
}

function nowIso() {
    return new Date().toISOString();
}

function sessionHasActiveGitOperation(session) {
    const publication = session?.publication || null;

    if (!publication) {
        return false;
    }

    return (
        publication.publishInProgress === true ||
        publication.publishState === 'PUBLISHING' ||
        publication.revertState === 'REVERTING'
    );
}

function purgeExpiredSessions(referenceTime = Date.now()) {
    for (const [sessionId, session] of sessionStore.entries()) {
        if (
            isSessionExpired(session, referenceTime) &&
            !sessionHasActiveGitOperation(session)
        ) {
            sessionStore.delete(sessionId);
        }
    }
}

function createSessionRecord(session) {
    purgeExpiredSessions();

    if (sessionStore.size >= maxSessions) {
        purgeExpiredSessions();

        if (sessionStore.size >= maxSessions) {
            const { LwcMergeSessionError, LWC_MERGE_ERROR } = require('./lwcMergeSession.errors');
            throw new LwcMergeSessionError(
                LWC_MERGE_ERROR.SESSION_LIMIT_EXCEEDED,
                'LWC merge session capacity limit reached.'
            );
        }
    }

    const lwcMergeSessionId = generateLwcMergeSessionId();

    const record = {
        lwcMergeSessionId,
        schemaVersion: SESSION_SCHEMA_VERSION,
        status: SESSION_STATUS.CREATED,
        revision: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        sealedAt: null,
        manifest: null,
        sealedArtifacts: null,
        previewIdentity: null,
        ...session
    };

    sessionStore.set(lwcMergeSessionId, record);
    return record;
}

function computeSessionExpiryMs(session, referenceTime = Date.now()) {
    if (!session) {
        return referenceTime;
    }

    const createdMs = new Date(session.createdAt).getTime();
    const sealedMs = session.sealedAt
        ? new Date(session.sealedAt).getTime()
        : null;

    const maxAgeExpiry = Number.isFinite(createdMs)
        ? createdMs + maxAgeMs
        : referenceTime + maxAgeMs;
    const sealedExpiry =
        session.status === SESSION_STATUS.SEALED && sealedMs !== null
            ? sealedMs + ttlMs
            : maxAgeExpiry;

    return Math.min(maxAgeExpiry, sealedExpiry);
}

function isSessionExpired(session, referenceTime = Date.now()) {
    if (!session) {
        return true;
    }

    const createdMs = new Date(session.createdAt).getTime();
    const sealedMs = session.sealedAt
        ? new Date(session.sealedAt).getTime()
        : null;

    const ageMs = referenceTime - createdMs;
    if (Number.isFinite(ageMs) && ageMs > maxAgeMs) {
        return true;
    }

    if (
        session.status === SESSION_STATUS.SEALED &&
        sealedMs !== null &&
        referenceTime - sealedMs > ttlMs
    ) {
        return true;
    }

    return false;
}

function readSessionRaw(lwcMergeSessionId) {
    if (!lwcMergeSessionId) {
        return null;
    }

    return sessionStore.get(String(lwcMergeSessionId).trim()) || null;
}

function purgeSession(lwcMergeSessionId) {
    if (!lwcMergeSessionId) {
        return;
    }

    sessionStore.delete(String(lwcMergeSessionId).trim());
}

function getSession(lwcMergeSessionId) {
    if (!lwcMergeSessionId) {
        return null;
    }

    purgeExpiredSessions();
    const session = readSessionRaw(lwcMergeSessionId);

    if (
        session &&
        isSessionExpired(session) &&
        !sessionHasActiveGitOperation(session)
    ) {
        purgeSession(lwcMergeSessionId);
        return null;
    }

    return session;
}

function updateSession(lwcMergeSessionId, patch) {
    const session = getSession(lwcMergeSessionId);

    if (!session) {
        return null;
    }

    const next = {
        ...session,
        ...patch,
        updatedAt: nowIso()
    };

    sessionStore.set(lwcMergeSessionId, next);
    return next;
}

function sealSession(lwcMergeSessionId, manifest, sealedArtifacts) {
    return updateSession(lwcMergeSessionId, {
        status: SESSION_STATUS.SEALED,
        sealedAt: nowIso(),
        manifest,
        sealedArtifacts
    });
}

function clearAllSessions() {
    sessionStore.clear();
}

function setLimitsForTests(overrides = {}) {
    if (Number.isFinite(overrides.ttlMs)) {
        ttlMs = overrides.ttlMs;
    }
    if (Number.isFinite(overrides.maxAgeMs)) {
        maxAgeMs = overrides.maxAgeMs;
    }
    if (Number.isFinite(overrides.maxSessions)) {
        maxSessions = overrides.maxSessions;
    }
}

function resetLimitsForTests() {
    ttlMs = DEFAULT_TTL_MS;
    maxAgeMs = DEFAULT_MAX_AGE_MS;
    maxSessions = DEFAULT_MAX_SESSIONS;
}

module.exports = {
    SESSION_SCHEMA_VERSION,
    SESSION_STATUS,
    DEFAULT_TTL_MS,
    DEFAULT_MAX_AGE_MS,
    DEFAULT_MAX_BUNDLES_PER_SESSION,
    DEFAULT_MAX_FILES_PER_SESSION,
    createSessionRecord,
    getSession,
    updateSession,
    sealSession,
    clearAllSessions,
    purgeExpiredSessions,
    sessionHasActiveGitOperation,
    readSessionRaw,
    purgeSession,
    isSessionExpired,
    computeSessionExpiryMs,
    getSessionTtlMs: () => ttlMs,
    getSessionMaxAgeMs: () => maxAgeMs,
    setLimitsForTests,
    resetLimitsForTests
};