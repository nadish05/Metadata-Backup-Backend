# Publication recovery contract (Phase 8.3.7-B5-C2 / verified B5-C5-B)

Backend merge publication recovery is **process-local**. Session evidence does not survive process restart, replica routing to another instance, or TTL eviction. A missing session must be treated as **unresolved**, not as proof of no Git mutation.

## Operation lookup (response-loss recovery)

Salesforce may retain only `salesforceIntentId`. Recovery reads must **not** replay publish/revert endpoints.

### Lookup rules (LWC and Apex)

| Input | Resolution |
|-------|------------|
| `salesforceIntentId` only | `session.salesforceIntentIndex[intent]` → `backendOperationId`, then exact operation match |
| `backendOperationId` only | Match stored operation for `target` (`PUBLISH` / `REVERT`) |
| Both supplied | Must refer to the **same** operation; index mapping must agree |

**No fallback** to the latest unrelated operation. If the session’s active operation pointer no longer matches the index entry (e.g. new attempt started), lookup fails closed with `*_RECOVERY_OPERATION_NOT_FOUND`.

### Supported authorized read bodies

**LWC** — `POST /api/merge/lwc/sessions/:sessionId/read` (same auth as GET):

```json
{
  "comparisonId": "…",
  "deploymentPlanId": "…",
  "refreshToken": "…",
  "instanceUrl": "…",
  "orgId": "…",
  "recoveryVerification": {
    "requested": true,
    "target": "PUBLISH",
    "salesforceIntentId": "sf_intent_…",
    "backendOperationId": "lwc_pub_op_…",
    "operationAttempt": 1,
    "expectedRevision": 4,
    "persistSnapshot": false
  }
}
```

**Apex** — `POST /api/merge/apex/sessions/:sessionId/read`:

Same OAuth + correlation fields; optional `recoveryVerification` with `target` `PUBLISH` or `REVERT` and the same identity fields. Operations are selected from append-only `publicationRecovery.operations[]`.

## Authorization

### LWC

OAuth destination org resolution + `comparisonId` + `deploymentPlanId` must match the session. `ownerVerifiedOrgId` on the session, when present, must match the verified org.

### Apex

- **GET** `/api/merge/apex/sessions/:id` — unchanged; **does not** include `publicationRecovery`.
- **POST read** — requires OAuth + correlation **and** `session.ownerVerifiedOrgId` set at session creation. Legacy Apex sessions **without** `ownerVerifiedOrgId` receive `403` / `ARTIFACT_HANDOFF_NOT_AUTHORIZED` on POST read (fail closed). Correlation IDs alone are not ownership proof.

## Outcome classifications

| Classification | Terminal for Git? | May still mutate? | Binding eligible? | Notes |
|----------------|-------------------|-------------------|---------------------|-------|
| `NOT_ATTEMPTED` | No | Unknown | No | Does **not** prove no mutation |
| `IN_PROGRESS` | No | Yes | No | Active mutation guard may apply |
| `CONFIRMED_NO_MUTATION` | Yes | No | Context-dependent (`NO_CHANGES` still has publication record) | e.g. `NO_CHANGES`, verified no remote change |
| `CONFIRMED_PUBLICATION` | Yes | No | If fresh evidence rules satisfied | |
| `CONFIRMED_REVERT` | Yes | No | No (reverted) | Publication history retained |
| `FAILED_PROVEN_NO_MUTATION` | Yes | No | No | Safe terminal no-mutation for reconciliation |
| `UNCERTAIN` | No | Possibly | No | Unknown push/outcome |

### Salesforce no-mutation reconciliation (critical)

Safe terminal no-mutation proof for an **identified operation**:

- `recovery.explicitNoRemoteMutationProven === true` **only** when classification is `FAILED_PROVEN_NO_MUTATION` or equivalent confirmed-no-mutation with proven dispatch termination **before** remote mutation.

**Do not** treat as proof of no mutation:

- `mutationRetryProhibited` alone
- `freshRemoteVerification` alone
- missing `publishedCommitSha`
- `NOT_ATTEMPTED`
- HTTP/client failure
- session expiry or missing session

`recovery.noMutationProofRequiresExplicitClassification: true` is always present on LWC recovery projections.

### Delayed-request limitation

`recovery.delayedDispatchFencingGuaranteed: false` — the backend does **not** guarantee that a previously dispatched HTTP mutation request cannot still arrive after a failed or lost response. Duplicate intent admission rejects **new** attempts with conflicting identity but does not cryptographically fence in-flight network delivery. Salesforce must not assume `mutationRetryProhibited` implies no eventual Git side effect without explicit `FAILED_PROVEN_NO_MUTATION` (or equivalent) for that operation.

## LWC fresh verification and snapshot

- Read-only verification uses sealed manifest + operation identity + Git observation helpers.
- A successful fetch or matching remote content does **not** alone prove the **specific operation** caused the mutation; `remoteMutationProven` and operation-scoped evidence are required for optimistic publication confirmation.
- `persistSnapshot: true` updates verification fields on the session **only** when binding rules pass; **no Git mutation**. Re-checks `expectedRevision` and mutation guard at the update boundary.
- Snapshot persistence cannot create a missing publication record or upgrade historical-only evidence to bindable; `freshRemoteVerification: true` is required for deployment binding per existing `assertPublicationEvidenceEligible`.

## Apex operation history

- Append-only `publishOperations[]`, maximum **100** (`MAX_APEX_OPERATIONS`). Additional operations throw `INVALID_REQUEST` at admission append — records are not silently evicted.
- Aggregate `session.publish` coexists with per-operation records; recovery does not auto-seal or auto-publish.
- Session-wide revert retains prior publication operation entries.

## Error codes (additive)

**LWC:** `LWC_RECOVERY_IDENTITY_MISMATCH`, `LWC_RECOVERY_OPERATION_NOT_FOUND`, `LWC_RECOVERY_SNAPSHOT_REJECTED`, `LWC_SALESFORCE_INTENT_CONFLICT`, `LWC_INVALID_SALESFORCE_INTENT_ID`, `LWC_STALE_REVISION`

**Apex:** `RECOVERY_IDENTITY_MISMATCH`, `RECOVERY_OPERATION_NOT_FOUND`, `SALESFORCE_INTENT_CONFLICT`, `INVALID_SALESFORCE_INTENT_ID`

## Deployment compatibility

- Unbound deployment (no merge binding) remains supported; backend does not require merge participation fields on every deployment.
- Direct backend unbound admission is outside Salesforce plan reservation enforcement.
- Partial LWC binding, historical non-fresh publication evidence, reverted publications, and uncertain outcomes remain rejected by the existing binding gate.

## Session loss

On missing/expired session: HTTP `404` / session-not-found — **no** fabricated operation outcome, **no** implied no-mutation, **no** replacement session, **no** mutation replay authorization.

Option C (Git history recovery) and Option D (durable backend operation storage) remain deferred.