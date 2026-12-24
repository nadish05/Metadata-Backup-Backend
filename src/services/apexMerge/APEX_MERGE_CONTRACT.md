# Apex Merge API contract (Phase 1.5)

Base path: `/api/merge/apex/sessions`

## Authentication (preview drift)

Destination drift checks require live org retrieve. **Preview** requests must include:

| Field | Required | Source |
|-------|----------|--------|
| `refreshToken` | yes | Destination `Connected_Org__c.Refresh_Token__c` (Salesforce Apex proxy only — never LWC) |
| `instanceUrl` | yes | Destination `Connected_Org__c.Instance_URL__c` |

Tokens must not be logged. No merge-specific OAuth flow; reuse existing connected-org storage.

## Create — `POST /apex/sessions`

### Request

| Field | Required |
|-------|----------|
| `repoUrl` | yes |
| `sourceBranch` | yes |
| `destinationBranch` | yes |
| `comparisonId` | yes |
| `deploymentPlanId` | yes |
| `classes` **or** `eligibleClasses` | yes (≥1) |

Each class row:

| Field | Required | Notes |
|-------|----------|-------|
| `metadataType` | optional | Must be `ApexClass` if set |
| `metadataName` | yes* | *Or derivable from `filePath` / `classFilePath` |
| `filePath` | optional | Canonical repo-relative `.cls` path |
| `classFilePath` | optional | Alias of `filePath` |

Duplicate `metadataName` with conflicting paths → `DUPLICATE_CLASS_IDENTITY`.

### Response `201`

`success`, `mergeSessionId`, `status` (`OPEN`), `gitPins`, `inputMergePins`, `comparisonId`, `deploymentPlanId`, `classes[]` with `{ metadataName, filePath }`.

| Field | Description |
|-------|-------------|
| `gitPins` | Branch HEAD SHAs observed and recorded when the session was created (`sourceHeadSha`, `destinationHeadSha`, `recordedAt`). Used for preview stale-pin checks against subsequent Git observation. This is the frozen create-time snapshot on the session, not a live remote refetch on each response. |
| `inputMergePins` | Original immutable source and destination Git inputs for this merge episode (`sourceHeadSha`, `destinationHeadSha` only). Set once at session creation from the same authoritative heads as initial `gitPins` SHAs; not updated when branches move later in the episode. Publish and revert use this identity. A new merge session (new episode) captures its own `inputMergePins`. |

## Preview — `POST /apex/sessions/:id/preview`

### Request

| Field | Required |
|-------|----------|
| `refreshToken` | yes |
| `instanceUrl` | yes |
| `metadataName` | optional | When set, adds per-class focus fields (below) and **focused preview** (below) |
| `mode` | optional | `METHOD` or `FULL` (default `FULL`) |
| `comparisonId` | optional | Correlation |
| `deploymentPlanId` | optional | Correlation |

Drift check runs for **every** class in the session (mandatory).

When `metadataName` is set, only that class’s merge unit is recomputed; other units retain their stored preview/resolution state (drift may still be refreshed). Omit `metadataName` to re-preview **all** session classes (legacy full-session preview).

### Response `200` (canonical)

Always includes:

```json
{
  "success": true,
  "mergeSessionId": "...",
  "status": "PREVIEWED",
  "comparisonId": "...",
  "deploymentPlanId": "...",
  "classes": [ /* see class entry */ ]
}
```

**Class entry** (source of truth):

| Field | Description |
|-------|-------------|
| `metadataName`, `filePath`, `metaXmlPath`, `mergeBaseSha` | Identity |
| `conflictState` | `NONE` \| `UNRESOLVED` |
| `drift` | `{ status: "MATCH", orgHash, gitHash, destinationHeadSha }` |
| `hasConflicts` | boolean |
| `conflicts` | `[{ id, artifact, message }]` |
| `mergedContent` | Full merged `.cls` text |
| `mergedMetaXml` | Full merged `-meta.xml` text |
| `artifacts.cls` / `artifacts.metaXml` | `{ conflict, byteLength }` |
| `preview.cls` / `preview.metaXml` | Same bytes as merged content (stable alias) |

When request includes `metadataName`, the same object is also mirrored at the **top level**:

`metadataName`, `hasConflicts`, `conflicts`, `mergedContent`, `mergedMetaXml`, `mergedPreview`, `conflictState`.

`threeWay` artifacts are **server-only** (not returned).

## Resolve — `POST /apex/sessions/:id/resolve`

### Request (batch)

```json
{
  "resolutions": [
    {
      "metadataName": "Foo",
      "resolutionStrategy": "ACCEPT_SOURCE"
    }
  ]
}
```

### Request (single-class, Salesforce)

```json
{
  "metadataName": "Foo",
  "resolutionStrategy": "ACCEPT_SOURCE"
}
```

Single-class requests (one `metadataName` and/or one batch entry) apply resolutions only to the named class(es). Other classes in the session are left unchanged and do not block the request with missing-resolution errors. **Seal** and **publish** still require every class to be fully resolved per unit rules.

Strategies (backend-owned, uses stored three-way blobs from preview):

- `ACCEPT_SOURCE` — source branch `.cls` + `.cls-meta.xml`
- `ACCEPT_TARGET` — destination branch `.cls` + `.cls-meta.xml`

Optional manual override (validated server-side, SHA-256 computed on resolve):

```json
{
  "metadataName": "Foo",
  "resolutions": { "cls": "...", "metaXml": "..." }
}
```

### Response `200`

`success`, `mergeSessionId`, `status` (`RESOLVED`), `classes[]` with `conflictState` and artifact `sha256`.

With `metadataName` in request: top-level `mergedContent`, `hasConflicts`, `conflicts`, etc.

## Seal — `POST /apex/sessions/:id/seal`

Optional `comparisonId`, `deploymentPlanId`.

Response: `apexMergeManifest` (see manifest schema).

## Get — `GET /apex/sessions/:id`

Session summary; `apexMergeManifest` present when sealed.

## Manifest schema (`apexMergeManifest`)

**Canonical collection:** `units[]` only (do not use `classes`, `entries`, or `mergedClasses`).

| Field | Required | Description |
|-------|----------|-------------|
| `schemaVersion` | yes | `1` |
| `mergeManifestId` | yes | `manifest_<uuid>` |
| `mergeSessionId` | yes | |
| `comparisonId` | yes | Correlation |
| `deploymentPlanId` | yes | Correlation |
| `repoUrl` | yes | |
| `sourceBranch` | yes | |
| `destinationBranch` | yes | |
| `gitPins` | yes | `{ sourceHeadSha, destinationHeadSha, recordedAt? }` |
| `sealedAt` | yes | ISO-8601 |

Each **unit**:

| Field | Required |
|-------|----------|
| `metadataType` | yes (`ApexClass`) |
| `metadataName` | yes |
| `filePath` | yes |
| `metaXmlPath` | yes |
| `mergeMode` | yes (`FULL`) |
| `mergeBaseSha` | yes |
| `conflictState` | yes (`NONE` \| `RESOLVED`) |
| `artifacts.cls` | yes | `{ artifactId, sha256, byteLength }` |
| `artifacts.metaXml` | yes | `{ artifactId, sha256, byteLength }` |

### Artifact ID format (Phase 1.6a)

Generated once at seal and stored in the manifest:

`{mergeManifestId}_{metadataName}_{role}`

| Part | Example |
|------|---------|
| `mergeManifestId` | `manifest_550e8400-e29b-41d4-a716-446655440000` |
| `metadataName` | Sanitized `[A-Za-z0-9_]` only (invalid chars → `_`) |
| `role` | `cls` or `metaXml` |

Example: `manifest_550e8400-e29b-41d4-a716-446655440000_AccountService_cls`

IDs are unique within a manifest (one `mergeManifestId` per seal). They do not embed paths, credentials, or secrets.

Artifact **content is not** in the manifest (hashes + IDs only). Bytes remain in the in-memory sealed session until TTL for binary handoff.

## Artifact handoff authorization — `POST /apex/sessions/:id/artifact-handoff/authorize` (Phase 1.6a.1)

Before binary artifact GET, Apex must authorize handoff using the **destination** Connected Org OAuth refresh token (not Application Org credentials). The backend verifies the token via existing Salesforce OAuth (`SF_CLIENT_ID` / `SF_CLIENT_SECRET`), calls `/services/oauth2/userinfo`, and compares `organization_id` to the supplied `orgId`.

This proves possession of valid destination-org credentials. It does **not** authenticate the Salesforce Application Org or independently validate that the deployment plan belongs to the comparison — Apex must continue those checks.

### Request

`Content-Type: application/json`

| Field | Required |
|-------|----------|
| `refreshToken` | yes — destination org refresh token (body only; never query) |
| `instanceUrl` | yes |
| `orgId` | yes — expected destination organization ID |
| `comparisonId` | yes |
| `deploymentPlanId` | yes |
| `mergeManifestId` | yes |

Example: `POST /api/merge/apex/sessions/merge_<uuid>/artifact-handoff/authorize`

### Success `200`

```json
{
  "success": true,
  "authorized": true,
  "mergeSessionId": "merge_<uuid>",
  "mergeManifestId": "manifest_<uuid>",
  "verifiedOrgId": "00D...",
  "expiresAt": "<ISO8601>"
}
```

No access or refresh tokens are returned or logged.

### Temporary grant (in-memory session only)

Stored on the sealed merge session as `artifactHandoff`:

| Field | Purpose |
|-------|---------|
| `authorized` | `true` when grant is active |
| `verifiedOrgId` | Salesforce org ID from userinfo |
| `mergeSessionId` | session binding |
| `comparisonId`, `deploymentPlanId`, `mergeManifestId` | correlation binding |
| `authorizedAt`, `expiresAt` | grant window |

Grant lifetime: **30 minutes** by default, capped by merge-session expiry (sealed TTL / max age). Re-authorizing the same session replaces the grant (e.g. new verified org). Credentials are not stored on the session.

### Authorization errors

| Code | HTTP | When |
|------|------|------|
| `INVALID_REQUEST` | 400 | Missing body fields |
| `DESTINATION_AUTH_FAILED` | 401 | Token exchange or userinfo failure |
| `ORG_IDENTITY_MISMATCH` | 403 | Supplied `orgId` ≠ authenticated org |
| `SESSION_NOT_FOUND` | 404 | Unknown session |
| `SESSION_EXPIRED` | 410 | Session TTL exceeded |
| `SESSION_NOT_SEALED` | 409 | Session not sealed |
| `CORRELATION_MISMATCH` | 409 | IDs ≠ sealed manifest |

## Artifact handoff — `GET /apex/sessions/:id/artifacts/:artifactId` (Phase 1.6a / 1.6a.1)

Salesforce Application Org retrieves approved bytes before session expiry (Phase 1.6b persists to `ContentVersion`). **Phase 1.6a.1:** a valid, non-expired `artifactHandoff` grant on the session is required in addition to correlation query parameters.

### Request

| Param | Location | Required |
|-------|----------|----------|
| `mergeSessionId` | path `:id` | yes |
| `artifactId` | path | yes |
| `comparisonId` | query | yes |
| `deploymentPlanId` | query | yes |
| `mergeManifestId` | query | yes |

Example:

`GET /api/merge/apex/sessions/merge_<uuid>/artifacts/manifest_<uuid>_Demo_cls?comparisonId=...&deploymentPlanId=...&mergeManifestId=manifest_<uuid>`

### Success `200`

| Header | Value |
|--------|--------|
| `Content-Type` | `application/octet-stream` |
| `Cache-Control` | `no-store` |
| `Content-Length` | byte length (UTF-8) |

Body: raw UTF-8 artifact bytes (no JSON wrapper).

### Integrity (server-side before response)

1. Session must be `SEALED` with manifest present.
2. Valid non-expired `artifactHandoff` grant bound to this session and correlation IDs — else `ARTIFACT_HANDOFF_NOT_AUTHORIZED`.
3. Correlation: `comparisonId`, `deploymentPlanId`, `mergeManifestId` match sealed manifest and grant.
4. `artifactId` registered under `manifest.units[]`.
5. Content read from session unit (not Git re-merge).
6. SHA-256 and `byteLength` must match manifest descriptor — else `HASH_MISMATCH`.

### Error envelope

Same JSON shape as other merge routes: `{ success: false, code, error, details }`.

| Code | HTTP | When |
|------|------|------|
| `SESSION_NOT_FOUND` | 404 | Unknown session |
| `SESSION_EXPIRED` | 410 | Sealed/open TTL exceeded |
| `SESSION_NOT_SEALED` | 409 | Session not sealed |
| `ARTIFACT_NOT_FOUND` | 404 | ID not in manifest / unit missing |
| `CORRELATION_MISMATCH` | 409 | Query IDs ≠ manifest |
| `HASH_MISMATCH` | 400 | Bytes ≠ sealed hash/length |
| `ARTIFACT_HANDOFF_NOT_AUTHORIZED` | 403 | Missing, expired, or mismatched grant |
| `INVALID_REQUEST` | 400 | Missing query params or bad `artifactId` format |

### Expiration

- Sealed sessions: ~**1 hour** after `sealedAt` (configurable in store for tests).
- Open sessions: ~**6 hours** from `createdAt`.
- After expiry, artifact GET fails; user must repeat merge. **No backend durable artifact store.**

### Security assumptions

Artifact GET requires a prior OAuth-verified destination-org grant plus manifest correlation. Correlation IDs alone are **not** sufficient after Phase 1.6a.1. Destination credential verification does not prove the HTTP caller is the Application Org — rely on network placement, Apex-only callouts, and Application Org workflow validation. Apex should authorize then fetch immediately; LWC must not receive artifact bodies or OAuth tokens.

## Replacement session recovery — `POST /apex/sessions/recover` (Phase 4A)

Authenticated replay of a durable Salesforce checkpoint into a **new** merge session. Does not call publish/revert. Process-local idempotency only.

### Request (required)

| Field | Notes |
|-------|-------|
| `comparisonId`, `deploymentPlanId`, `recoveryGeneration` | Recovery scope + Salesforce admission generation |
| `refreshToken`, `instanceUrl`, `orgId` | Destination OAuth (same as POST read) |
| `repoUrl`, `sourceBranch`, `destinationBranch` | Authoritative Git scope |
| `inputMergePins` | Immutable episode pins from checkpoint |
| `checkpoint.classes` | Selected Apex classes (`metadataName`, `filePath`, optional `mergeMode` `FULL` or `METHOD`) |
| `checkpoint.classMaterial` | Optional per-class `clsSha256` / `metaXmlSha256` digests verified **after replay** (see below) |
| `checkpoint.workspacePhase` | `INITIALIZED`, `PREVIEWED`, `PARTIALLY_RESOLVED`, or `RESOLVED` (default `RESOLVED`) |
| `checkpoint.resolutions` | Required for `PARTIALLY_RESOLVED` / `RESOLVED`; must include at least one valid saved choice (`resolutionStrategy` and/or non-empty METHOD resolution arrays); omitted for `INITIALIZED` / `PREVIEWED` |

### Checkpoint material verification (post-replay)

The backend **does not trust** `workspacePhase` alone. After replaying create → preview → resolve with pinned `inputMergePins`, it classifies each selected class from authoritative unit state:

- **Completed FULL or METHOD** (`compositionReady` and composed `artifacts.cls.content` for METHOD; resolved FULL with cls content): checkpoint **must** include matching `classMaterial` digests. Missing or incorrect digests → `RECOVERY_CHECKPOINT_INVALID` / `RECOVERY_MATERIAL_MISMATCH`. Digests are computed from actual composed content; **null cls is never hashed as empty string**.
- **Incomplete METHOD** (saved `methodResolutions` but `compositionReady === false`, composed cls `null` as in normal resolve): `classMaterial` for that class is **not required** and **must not** be supplied (supplied digests → `RECOVERY_MATERIAL_MISMATCH`). `compositionReady === true` without composed cls after replay is rejected (`RECOVERY_CHECKPOINT_MISMATCH`), not treated as incomplete.
- **Unresolved FULL preview** (`conflictState === 'UNRESOLVED'`, `artifacts.cls.conflict === true`): conflict-marked preview cls may be present; digest verification is **not** required until the class is fully resolved without conflict markers.
- **Preview-only / unresolved classes** in a mixed workspace: no fabricated composed material; preview state is preserved without digest requirements unless the class materially completes after replay.

**Phase consistency**

| Declared phase | Requirement after replay |
|----------------|---------------------------|
| `PARTIALLY_RESOLVED` | At least one genuinely incomplete selected class; completed classes still require digests |
| `RESOLVED` | Every selected class materially complete; full `classMaterial` coverage |
| `POST_PUBLICATION` | Same completeness as `RESOLVED` plus envelope + lineage rules; partial workspaces cannot bind publication |

Declaring `PARTIALLY_RESOLVED` when every class is materially complete fails closed (`RECOVERY_CHECKPOINT_INVALID`) to block phase-downgrade digest bypass.
| `lastKnownMergeSessionId` | If still live in backend store → `RECOVERY_SESSION_ALREADY_ACTIVE` |

Optional post-publication fields:

| Field | Notes |
|-------|-------|
| `checkpoint.publicationPhase` | `PRE_PUBLICATION` or `POST_PUBLICATION` |
| `publicationEnvelope` / `checkpoint.publicationEvidence` | Normalized to one envelope: `backendOperationId` (or `publishOperationId` alias), `publishedCommitSha`, `metadataNames`, `clsSha256ByClass`; `salesforceIntentId` optional when Git + digest verification succeeds |
| `publicationIntent.state === UNRESOLVED` | Blocks post-publication recovery without bindable evidence (empty operation history is not permission to publish) |

### Response `200`

`success`, `recoveryKind: APEX_REPLACEMENT_SESSION`, `mergeSessionId`, `replacedMergeSessionId`, `status`, `inputMergePins`, `gitPins`, `publicationBinding`, `publicationContinuation`, `pinLineage`, optional `recoveryVerificationResult`, `salesforceAdmission`, `processLocalLimitations`, `idempotentReplay`.

### Session-less publication verify — `POST /apex/publication-evidence/verify`

Read-only Git verification when the original session is gone. Body requires OAuth, repo scope, `inputMergePins`, class file paths, and normalized publication evidence (`publicationEnvelope` and/or `publicationEvidence`). See `PUBLICATION_RECOVERY_CONTRACT.md` for outcome semantics.

### Recovery error codes (additive)

`RECOVERY_IN_PROGRESS`, `RECOVERY_SESSION_ALREADY_ACTIVE`, `RECOVERY_CHECKPOINT_INVALID`, `RECOVERY_CHECKPOINT_MISMATCH`, `RECOVERY_MATERIAL_MISMATCH`, `RECOVERY_PUBLICATION_UNCERTAIN`, `RECOVERY_PIN_LINEAGE_MISMATCH`, `RECOVERY_FAILED`.
