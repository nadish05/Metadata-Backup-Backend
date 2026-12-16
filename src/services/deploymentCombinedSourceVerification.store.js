'use strict';

const crypto = require('crypto');

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const grantStore = new Map();

let ttlMs = DEFAULT_TTL_MS;
let maxAgeMs = DEFAULT_MAX_AGE_MS;

function generateGrantId() {
    return `csr_${crypto.randomUUID()}`;
}

function nowIso() {
    return new Date().toISOString();
}

function purgeExpiredGrants(referenceTime = Date.now()) {
    for (const [grantId, grant] of grantStore.entries()) {
        const createdMs = new Date(grant.createdAt).getTime();
        const expiresMs = new Date(grant.expiresAt).getTime();

        if (Number.isFinite(createdMs) && referenceTime - createdMs > maxAgeMs) {
            grantStore.delete(grantId);
            continue;
        }

        if (Number.isFinite(expiresMs) && referenceTime >= expiresMs) {
            grantStore.delete(grantId);
        }
    }
}

function putGrant(grant) {
    purgeExpiredGrants();
    grantStore.set(grant.grantId, grant);
    return grant;
}

function getGrant(grantId) {
    purgeExpiredGrants();
    const id = String(grantId || '').trim();

    if (!id) {
        return null;
    }

    const grant = grantStore.get(id);

    if (!grant) {
        return null;
    }

    const expiresMs = new Date(grant.expiresAt).getTime();

    if (Number.isFinite(expiresMs) && Date.now() >= expiresMs) {
        grantStore.delete(id);
        return null;
    }

    return grant;
}

function clearAllGrants() {
    grantStore.clear();
}

function setGrantTtlForTests(activeMs, maxAge = DEFAULT_MAX_AGE_MS) {
    if (Number.isFinite(activeMs)) {
        ttlMs = activeMs;
    }

    if (Number.isFinite(maxAge)) {
        maxAgeMs = maxAge;
    }
}

function resetGrantTtlForTests() {
    ttlMs = DEFAULT_TTL_MS;
    maxAgeMs = DEFAULT_MAX_AGE_MS;
}

function buildGrantExpiryIso(referenceTime = Date.now()) {
    return new Date(referenceTime + ttlMs).toISOString();
}

module.exports = {
    generateGrantId,
    putGrant,
    getGrant,
    clearAllGrants,
    setGrantTtlForTests,
    resetGrantTtlForTests,
    buildGrantExpiryIso
};