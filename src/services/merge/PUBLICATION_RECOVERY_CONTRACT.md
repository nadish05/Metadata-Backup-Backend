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

## Session loss and replacement sessions (Phase 4A — Apex)

On missing/expired session, **authorized POST read** still returns HTTP `404` / session-not-found. That response:

- Does **not** fabricate operation outcomes.
- Does **not** imply non-publication.
- Does **not** authorize publish/revert replay by itself.

### Session-less publication verification (Apex)

`POST /api/merge/apex/publication-evidence/verify` performs **read-only** Git observation using Salesforce-supplied **publication evidence** plus OAuth ownership proof. The backend accepts `publicationEnvelope` and/or `publicationEvidence` (including checkpoint-nested shapes) and normalizes them to one canonical envelope before verification.

**Normalization (recovery + session-less verify)**

| Rule | Behavior |
|------|----------|
| Operation identity | `backendOperationId` required; `publishOperationId` is an alias for the same field |
| Conflicting IDs | If both identifiers are present and differ → reject |
| Contradictory sources | If multiple evidence slices disagree on the same field → reject (no silent pick) |
| `salesforceIntentId` | Optional for **confirmed** publication when all other checks pass; never fabricated |
| `metadataNames` / digests | Explicit envelope fields win; otherwise derive from checkpoint `classMaterial` only when publication scope is unambiguous (e.g. single selected class) |
| `inputMergePins` | Explicit evidence wins; otherwise checkpoint/body pins — never current branch heads |

A missing merge session must **never** be treated as proof of non-publication.

| Outcome | Meaning |
|---------|---------|
| `CONFIRMED_PUBLICATION` | Remote observation matches operation identity and per-class digests at `publishedCommitSha` |
| `UNCERTAIN` | Identity or material mismatch, missing envelope fields, or `publicationIntent.state === UNRESOLVED` |
| `IN_PROGRESS` | N/A for session-less verify (session-bound only) |

Matching SHA or file content **alone** is insufficient without operation identity and envelope digests.

### Replacement session recovery (Apex)

`POST /api/merge/apex/sessions/recover` rebuilds a **new** `merge_<uuid>` session by replaying existing **create → preview → resolve** services. It:

- Requires OAuth + `comparisonId` + `deploymentPlanId` + `recoveryGeneration` + immutable `inputMergePins` + checkpoint material digests + per-class `mergeMode` (`FULL` / `METHOD`) preserved through replay.
- Refuses recovery when `lastKnownMergeSessionId` is still present in the process-local store (`RECOVERY_SESSION_ALREADY_ACTIVE`).
- Never calls publish/revert during automatic recovery.
- Verifies reconstructed artifact digests against checkpoint `classMaterial` **per class** after replay: only materially complete units require digests; incomplete METHOD workspaces may omit composed cls material; `POST_PUBLICATION` and fully `RESOLVED` recovery still require complete coverage; partial recovery cannot bind `session.publish` or seal eligibility.
- Binds `session.publish` **only** after session-less verification succeeds.
- Adds a single **recovered attestation** row to `publishOperations[]` (`recoveredAttestation: true`) so authorized read + `recoveryVerification` can resolve operation identity without claiming an in-process publish occurred.
- `publicationIntent.state === UNRESOLVED` does not block **session-less** reconciliation when normalized publication evidence + remote observation conclusively confirm publication.
- Blocks post-publication **replacement-session recovery** when publication intent remains `UNRESOLVED` and no bindable publication evidence envelope is present.
- Recovered attestation does not add `salesforceIntentIndex` entries when `salesforceIntentId` is absent.
- Uses a process-local recovery scope key `APEX|comparison|plan|generation` for idempotency (single Node process only).

Historical Salesforce checkpoint hints are **not** authoritative. Verified operational evidence is OAuth scope, Git pin lineage rules, replayed merge services, digest checks, and read-only publication verification.

**Salesforce admission:** a backend recovery result alone does not supersede Salesforce generation/CAS participation identity. Origin must admit the replacement session explicitly.

Option C (Git history recovery) and Option D (durable backend operation storage) remain deferred for LWC and cross-instance guarantees.