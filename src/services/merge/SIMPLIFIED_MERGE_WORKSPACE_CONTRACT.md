# Simplified merge Git workspace contract (Salesforce integration)

Independent Apex/LWC merge workspaces use **POST publish/revert** as the primary authoritative Git outcome. Legacy `publicationRecovery`, `salesforceIntentId`, and `recoveryVerification` remain available for existing clients.

Example full commit SHA used throughout: `311df1e8a1b2c3d4e5f6789012345678901234abcd`

---

## Authoritative success (display publication success)

| Merge | When UI may show publication success |
|-------|--------------------------------------|
| LWC | `POST …/publish` returns `success: true` AND `publication.publishState` is `PUBLISHED` or `NO_CHANGES` AND (`gitWorkspaceStatus.remoteVerificationSucceeded === true` OR `gitWorkspaceStatus.noGitChangesRequired === true`) AND `gitWorkspaceStatus.historicalResponseOnly !== true` |
| Apex | `POST …/publish` returns `success: true` AND `publishState === 'PUBLISHED'` AND `publishedCommitSha` is a 40-char SHA AND `gitWorkspaceStatus.remoteVerificationSucceeded === true` |

Do **not** require `salesforceIntentId` for normal publish/revert.

### `gitWorkspaceStatus` field names and values (LWC)

| Field | Type | Meaning |
|-------|------|---------|
| `mergeKind` | `"LWC"` | Constant |
| `sourceBranch` | string | Session source branch |
| `publishOutcome` | `PUBLISHED` \| `NO_CHANGES` \| etc. | Mirrors terminal publish state |
| `publishedCommitSha` | 40-char hex | Commit created or observed for publication |
| `observedRemoteHeadSha` | 40-char hex | Remote HEAD after verification |
| `affectedPathCount` | number | Changed paths count |
| `gitCommitCreated` | boolean | Whether a new commit was created |
| `remoteVerificationSucceeded` | boolean | **Authoritative** remote + path verification |
| `noGitChangesRequired` | boolean | `true` for `NO_CHANGES` |
| `historicalResponseOnly` | boolean | `true` on idempotent replay — not fresh proof |

### `gitWorkspaceStatus` field names and values (Apex)

| Field | Type | Meaning |
|-------|------|---------|
| `mergeKind` | `"APEX"` | Constant |
| `publishedCommitSha` | 40-char hex | Single prepared revision for batch |
| `affectedClassCount` | number | Classes in publish batch |
| `remoteVerificationSucceeded` | boolean | **Authoritative** |
| `publishedClasses` | array | `{ metadataName, filePath }` |

### Historical vs current remote readiness

| Signal | Meaning for Salesforce |
|--------|------------------------|
| POST `idempotent: true` + `historicalResponseOnly: true` | Session replay only — **do not** treat as fresh Git confirmation |
| POST `gitWorkspaceStatus.remoteVerificationSucceeded === true` + `historicalResponseOnly !== true` | Fresh authoritative publish/revert |
| Read `gitOperationConfirmation` with `outcomeClassification` `CONFIRMED_*` + `authoritativeTerminalResolution: true` | Confirms stored operation against current remote observation |
| `freshRemoteVerification: false` on read confirmation | Historical or non-authoritative scope — not equivalent to fresh POST success |

---

## Apex publish

`POST /api/merge/apex/sessions/:mergeSessionId/publish`

Request:

```json
{
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "metadataNames": ["AccountService", "ContactHelper"],
  "expectedRevision": 3,
  "refreshToken": "<oauth>",
  "instanceUrl": "https://customer.my.salesforce.com",
  "orgId": "00D5g000000AbCdEFG"
}
```

Response:

```json
{
  "success": true,
  "mergeSessionId": "merge_a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "revision": 4,
  "publishState": "PUBLISHED",
  "publishedCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
  "publishedClasses": [
    {
      "metadataName": "AccountService",
      "filePath": "force-app/main/default/classes/AccountService.cls"
    },
    {
      "metadataName": "ContactHelper",
      "filePath": "force-app/main/default/classes/ContactHelper.cls"
    }
  ],
  "publishOperationId": "apex_pub_op_8c4e2f1a-9b3d-4e5f-a6b7-c8d9e0f1a2b3",
  "gitWorkspaceStatus": {
    "mergeKind": "APEX",
    "publishedCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "affectedClassCount": 2,
    "remoteVerificationSucceeded": true,
    "publishedClasses": [
      {
        "metadataName": "AccountService",
        "filePath": "force-app/main/default/classes/AccountService.cls"
      },
      {
        "metadataName": "ContactHelper",
        "filePath": "force-app/main/default/classes/ContactHelper.cls"
      }
    ]
  }
}
```

---

## LWC publish

`POST /api/merge/lwc/sessions/:lwcMergeSessionId/publish`

Request:

```json
{
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "refreshToken": "<oauth>",
  "instanceUrl": "https://customer.my.salesforce.com",
  "orgId": "00D5g000000AbCdEFG",
  "expectedRevision": 4
}
```

Response:

```json
{
  "success": true,
  "lwcMergeSessionId": "lwc_merge_7402d8bd-a967-471e-8f53-eee6d48f276b",
  "revision": 5,
  "idempotent": false,
  "publication": {
    "publishState": "PUBLISHED",
    "publishedCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "observedRemoteHeadSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "freshRemoteVerification": true,
    "changedPaths": ["force-app/main/default/lwc/demo/demo.js"],
    "pathInventory": []
  },
  "gitWorkspaceStatus": {
    "mergeKind": "LWC",
    "sourceBranch": "Gym",
    "publishOutcome": "PUBLISHED",
    "publishedCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "observedRemoteHeadSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "affectedPathCount": 1,
    "gitCommitCreated": true,
    "remoteVerificationSucceeded": true,
    "historicalResponseOnly": false
  }
}
```

---

## NO_CHANGES (LWC)

Response excerpt:

```json
{
  "success": true,
  "idempotent": false,
  "publication": {
    "publishState": "NO_CHANGES",
    "publishedCommitSha": null,
    "observedRemoteHeadSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd"
  },
  "gitWorkspaceStatus": {
    "mergeKind": "LWC",
    "publishOutcome": "NO_CHANGES",
    "noGitChangesRequired": true,
    "remoteVerificationSucceeded": true,
    "observedRemoteHeadSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "historicalResponseOnly": false
  }
}
```

---

## Apex revert

`POST /api/merge/apex/sessions/:mergeSessionId/revert`

Request:

```json
{
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "metadataNames": ["AccountService"],
  "expectedRevision": 5
}
```

Response excerpt:

```json
{
  "success": true,
  "revertState": "REVERTED",
  "revertCommitSha": "4f2e8d1c9a0b6e5f4d3c2b1a0f9e8d7c6b5a4f3e2",
  "gitWorkspaceStatus": {
    "mergeKind": "APEX",
    "publishedCommitSha": "4f2e8d1c9a0b6e5f4d3c2b1a0f9e8d7c6b5a4f3e2",
    "remoteVerificationSucceeded": true
  }
}
```

---

## LWC revert

`POST /api/merge/lwc/sessions/:lwcMergeSessionId/revert`

Response excerpt:

```json
{
  "success": true,
  "publication": {
    "revertState": "REVERTED",
    "revertCommitSha": "4f2e8d1c9a0b6e5f4d3c2b1a0f9e8d7c6b5a4f3e2",
    "observedRemoteHeadSha": "4f2e8d1c9a0b6e5f4d3c2b1a0f9e8d7c6b5a4f3e2"
  },
  "gitWorkspaceStatus": {
    "mergeKind": "LWC",
    "publishOutcome": "REVERTED",
    "publishedCommitSha": "4f2e8d1c9a0b6e5f4d3c2b1a0f9e8d7c6b5a4f3e2",
    "remoteVerificationSucceeded": true
  }
}
```

---

## Git operation confirmation (read)

`POST /api/merge/lwc/sessions/:lwcMergeSessionId/read`  
`POST /api/merge/apex/sessions/:mergeSessionId/read`

Request (preferred):

```json
{
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "refreshToken": "<oauth>",
  "instanceUrl": "https://customer.my.salesforce.com",
  "orgId": "00D5g000000AbCdEFG",
  "gitOperationConfirmation": {
    "requested": true,
    "target": "PUBLISH",
    "backendOperationId": "lwc_pub_op_8c4e2f1a-9b3d-4e5f-a6b7-c8d9e0f1a2b3",
    "operationAttempt": 1
  }
}
```

Confirmed response excerpt:

```json
{
  "gitOperationConfirmationResult": {
    "outcomeClassification": "CONFIRMED_PUBLICATION",
    "authoritativeTerminalResolution": true,
    "freshRemoteVerification": true,
    "observedRemoteHeadSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd"
  }
}
```

Uncertain response excerpt:

```json
{
  "gitOperationConfirmationResult": {
    "outcomeClassification": "UNCERTAIN",
    "authoritativeTerminalResolution": false,
    "freshRemoteVerification": false,
    "reason": "MISSING_CANDIDATE_OR_INVENTORY"
  }
}
```

Historical/idempotent POST replay (not read confirmation):

```json
{
  "success": true,
  "idempotent": true,
  "historicalResponseOnly": true,
  "gitWorkspaceStatus": {
    "historicalResponseOnly": true,
    "remoteVerificationSucceeded": true
  }
}
```

Session expiry on read:

```json
{
  "success": false,
  "error": "LWC merge session was not found or has expired.",
  "code": "SESSION_NOT_FOUND"
}
```

---

## Published-file review

Requires **active authorized session** (OAuth + matching `comparisonId` / `deploymentPlanId`). A Salesforce-stored SHA alone does **not** authorize review after session expiry.

List:

```json
{
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "refreshToken": "<oauth>",
  "instanceUrl": "https://customer.my.salesforce.com",
  "orgId": "00D5g000000AbCdEFG",
  "publishedFileReview": {
    "requested": true,
    "mode": "list",
    "target": "PUBLISH"
  }
}
```

List response excerpt:

```json
{
  "publishedFileReview": {
    "mergeKind": "LWC",
    "target": "PUBLISH",
    "commitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
    "mode": "list",
    "fileCount": 1,
    "files": [
      {
        "relativePath": "force-app/main/default/lwc/demo/demo.js",
        "changeStatus": "modified",
        "sha256": "ab12…",
        "bundleIdentity": "demo"
      }
    ]
  }
}
```

Content:

```json
{
  "publishedFileReview": {
    "requested": true,
    "mode": "content",
    "target": "PUBLISH",
    "relativePath": "force-app/main/default/lwc/demo/demo.js",
    "commitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd"
  }
}
```

Content is always `git show <commitSha>:path` — never sealed/proposal bytes.

Restored-file review (revert target):

```json
{
  "publishedFileReview": {
    "requested": true,
    "mode": "content",
    "target": "REVERT",
    "relativePath": "force-app/main/default/lwc/demo/demo.js"
  }
}
```

---

## Final pinned-source deployment package (new workflow)

No `lwcMergePublicationBinding`. Pin the prepared revision:

```json
{
  "deploymentMode": "VALIDATE",
  "repoUrl": "https://github.com/nadish05/New-salesforce-Backup.git",
  "sourceBranch": "Gym",
  "sourceCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "selectedMetadata": [],
  "refreshToken": "<oauth>",
  "instanceUrl": "https://customer.my.salesforce.com",
  "orgId": "00D5g000000AbCdEFG"
}
```

Validation success excerpt:

```json
{
  "success": true,
  "validationId": "val_3f8a2c1d-4e5b-6a7f-8c9d-0e1f2a3b4c5d",
  "validatedSourceCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
  "checkOnlyDeployment": { "success": true, "checkOnlyExecuted": true },
  "deploymentReadiness": { "canDeploy": true }
}
```

Deploy handoff:

```json
{
  "deploymentMode": "DEPLOY",
  "validatedValidationId": "val_3f8a2c1d-4e5b-6a7f-8c9d-0e1f2a3b4c5d",
  "sourceCommitSha": "311df1e8a1b2c3d4e5f6789012345678901234abcd",
  "repoUrl": "https://github.com/nadish05/New-salesforce-Backup.git",
  "sourceBranch": "Gym",
  "comparisonId": "cmp-7f3a2b1c",
  "deploymentPlanId": "plan-9e4d8c7b",
  "selectedMetadata": []
}
```

Mismatch deploy (validate A, deploy B) blocked:

```json
{
  "success": false,
  "lwcValidationBinding": {
    "status": "BLOCKED",
    "code": "LWC_BINDING_VALIDATION_MISMATCH",
    "message": "Requested sourceCommitSha does not match the validated deployment record."
  }
}
```

Legacy LWC-bound workflow: unchanged — full `lwcMergePublicationBinding` + live sealed session + `validatedValidationId` on deploy.

---

## Published-file review after session expiry

**Not supported.** Persist `sourceCommitSha` and manifest digest on the deployment plan at publish success for deployment handoff only. Review APIs return session-not-found when the backend session is gone.