# Phase 7.5.1 — Full backend regression (40 suites, 591 registered tests: + Phase 4A METHOD/partial recovery)
# Expected counts match runTest/await runTest registrations per file (reconciled Phase 7.5.1.1).
# Usage: cd backend; powershell -ExecutionPolicy Bypass -File scripts/phase751-regression.ps1
# Writes: phase751-regression-report.txt in backend root
# Plan ~2+ hours for full run (long-running publish/reconcile suites).

$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$suiteDefs = @(
    @{ Group = 'A'; Path = 'src/services/deployableMetadataNormalizer.service.test.js'; Expected = 10 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMerge.phase1.test.js'; Expected = 44 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergePublish.test.js'; Expected = 17 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeRevertPublish.test.js'; Expected = 15 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeCreateInputPins.test.js'; Expected = 2 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeSessionRecovery.test.js'; Expected = 52 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationMemberArtifact.service.test.js'; Expected = 3 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/expectedAfterArtifact.service.test.js'; Expected = 11 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/restoreWorkspace.service.test.js'; Expected = 5 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/mixedRollbackWorkspace.p0r9.test.js'; Expected = 14 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationSnapshotCapture.service.test.js'; Expected = 35 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationSnapshotRestore.manualRollback.test.js'; Expected = 7 }
    @{ Group = 'A'; Path = 'src/services/deploymentValidation.normalizer.phase3.test.js'; Expected = 5 }
    @{ Group = 'A'; Path = 'src/services/deploymentValidation.shapeReadiness.test.js'; Expected = 9 }

    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeInventory.service.test.js'; Expected = 14 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeFile.service.test.js'; Expected = 19 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeJavaScriptParser.service.test.js'; Expected = 7 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeJavaScriptMethod.service.test.js'; Expected = 14 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.service.test.js'; Expected = 7 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeResolution.service.test.js'; Expected = 3 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.phase42.test.js'; Expected = 15 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeManifest.service.test.js'; Expected = 1 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeAuth.util.test.js'; Expected = 4 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.safety.test.js'; Expected = 6 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeHttp.contract.test.js'; Expected = 6 }

    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublishGit.test.js'; Expected = 47 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublishTreeIntegrity.test.js'; Expected = 16 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublishAuth.test.js'; Expected = 33 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublishStaging.test.js'; Expected = 17 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.test.js'; Expected = 13 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.hardening.test.js'; Expected = 5 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.state.test.js'; Expected = 12 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.noChanges.test.js'; Expected = 7 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.multibundle.test.js'; Expected = 10 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.reconcile.test.js'; Expected = 17 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.reconcile.coverage.test.js'; Expected = 13 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.concurrency.test.js'; Expected = 10 }
    @{ Group = 'C'; Path = 'src/services/lwcMerge/lwcMergePublish.lifecycle.test.js'; Expected = 9 }

    @{ Group = 'D'; Path = 'src/services/lwcMerge/lwcMergePublish.phase622.http.test.js'; Expected = 22 }

    @{ Group = 'E'; Path = 'src/services/deploymentLwcValidationBinding.test.js'; Expected = 35 }
)

function Parse-TestOutput {
    param([string]$Text)

    $passed = 0
    $failed = 0
    $skipped = 0
    $registered = $null
    $method = 'NONE'

    if ($Text -match 'REGISTERED_TEST_COUNT\s*=\s*(\d+)') {
        $registered = [int]$Matches[1]
    }
    if ($Text -match '(\d+)\s+registered') {
        $registered = [int]$Matches[1]
    }

    $passLines = ([regex]::Matches($Text, '(?m)^PASS:')).Count
    $failLines = ([regex]::Matches($Text, '(?m)^FAIL:')).Count

    if ($passLines -gt 0 -or $failLines -gt 0) {
        $method = 'PASS_FAIL_LINES'
        $passed = $passLines
        $failed = $failLines
    }
    elseif ($Text -match '(?i)Passed:\s*(\d+)') {
        $method = 'SUMMARY_PASSED'
        $passed = [int]$Matches[1]
        if ($Text -match '(?i)Failed:\s*(\d+)') {
            $failed = [int]$Matches[1]
        }
    }
    elseif ($Text -match '(\d+)\s+passed') {
        $method = 'SUMMARY_N_PASSED'
        $passed = [int]$Matches[1]
        if ($Text -match '(\d+)\s+failed') {
            $failed = [int]$Matches[1]
        }
    }

    return @{
        Passed = $passed
        Failed = $failed
        Skipped = $skipped
        Registered = $registered
        Method = $method
    }
}

$results = [System.Collections.Generic.List[object]]::new()
$swTotal = [System.Diagnostics.Stopwatch]::StartNew()
$failedSuites = [System.Collections.Generic.List[string]]::new()

foreach ($def in $suiteDefs) {
    $fullPath = Join-Path $root $def.Path
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $passed = 0
    $failed = 0
    $skipped = 0
    $executed = 0
    $exitCode = -1
    $note = ''
    $parseMethod = ''

    if (-not (Test-Path $fullPath)) {
        $note = 'FILE_NOT_FOUND'
        $failedSuites.Add($def.Path)
    }
    else {
        $logFile = Join-Path $env:TEMP ("phase751-{0}.log" -f ([guid]::NewGuid().ToString('N')))
        & node $fullPath 2>&1 | Tee-Object -FilePath $logFile | Out-Null
        $exitCode = $LASTEXITCODE
        $text = Get-Content -Raw $logFile -ErrorAction SilentlyContinue

        $parsed = Parse-TestOutput $text
        $passed = $parsed.Passed
        $failed = $parsed.Failed
        $skipped = $parsed.Skipped
        $parseMethod = $parsed.Method
        $executed = $passed + $failed + $skipped

        Remove-Item $logFile -ErrorAction SilentlyContinue

        if ($exitCode -ne 0 -or $failed -gt 0) {
            $failedSuites.Add($def.Path)
        }
        elseif ($executed -gt 0 -and $executed -lt $def.Expected) {
            $note = "LOW_EXECUTED expected=$($def.Expected) got=$executed parse=$parseMethod"
        }
    }

    $sw.Stop()
    $results.Add([pscustomobject]@{
            Group          = $def.Group
            Path           = $def.Path
            Expected       = $def.Expected
            Executed       = $executed
            Passed         = $passed
            Failed         = $failed
            Skipped        = $skipped
            ExitCode       = $exitCode
            DurationSec    = [math]::Round($sw.Elapsed.TotalSeconds, 2)
            ParseMethod    = $parseMethod
            Note           = $note
        })
}

$swTotal.Stop()

function Sum-ByGroup($group) {
    $items = $results | Where-Object { $_.Group -eq $group }
    $expected = 0
    $executed = 0
    $passed = 0
    $failed = 0
    foreach ($item in $items) {
        $expected += $item.Expected
        $executed += $item.Executed
        $passed += $item.Passed
        $failed += $item.Failed
    }
    return [pscustomobject]@{
        Group    = $group
        SuiteCount = @($items).Count
        Expected = $expected
        Executed = $executed
        Passed   = $passed
        Failed   = $failed
    }
}

$groups = @('A', 'B', 'C', 'D', 'E')
$groupTotals = @{}
foreach ($g in $groups) {
    $groupTotals[$g] = Sum-ByGroup $g
}

$totalExpected = 0
$totalExecuted = 0
$totalPassed = 0
$totalFailed = 0
foreach ($item in $results) {
    $totalExpected += $item.Expected
    $totalExecuted += $item.Executed
    $totalPassed += $item.Passed
    $totalFailed += $item.Failed
}

$reportPath = Join-Path $root 'phase751-regression-report.txt'
$lines = @(
    'Phase 7.5.1 Backend Regression Report'
    "Completed: $(Get-Date -Format o)"
    "Node: $(node -v 2>&1)"
    "Total duration (sec): $([math]::Round($swTotal.Elapsed.TotalSeconds, 2))"
    "Suites: $($results.Count)"
    ''
    'GROUP TOTALS (Expected = registered inventory per suite; Passed/Failed from runner output)'
)

foreach ($g in $groups) {
    $gt = $groupTotals[$g]
    $lines += ("{0}: suites={1} expected={2} executed={3} passed={4} failed={5}" -f $g, $gt.SuiteCount, $gt.Expected, $gt.Executed, $gt.Passed, $gt.Failed)
}

$lines += @(
    ''
    "OVERALL: expected=$totalExpected executed=$totalExecuted passed=$totalPassed failed=$totalFailed"
    ''
    "FAILED SUITES: $(if ($failedSuites.Count) { $failedSuites -join ', ' } else { '(none)' })"
    ''
    'INDIVIDUAL SUITES (group | path | expected | executed | passed | failed | skipped | exit | duration | parse | note)'
)

foreach ($r in $results) {
    $lines += ("{0} | {1} | expected={2} executed={3} passed={4} failed={5} skipped={6} exit={7} duration={8}s parse={9} {10}" -f `
            $r.Group, $r.Path, $r.Expected, $r.Executed, $r.Passed, $r.Failed, $r.Skipped, $r.ExitCode, $r.DurationSec, $r.ParseMethod, $r.Note)
}

$lines | Set-Content -Encoding utf8 $reportPath
Write-Host "Wrote $reportPath"
$results | Format-Table Group, Path, Expected, Executed, Passed, Failed, ExitCode, DurationSec -AutoSize
Write-Host "OVERALL expected=$totalExpected executed=$totalExecuted passed=$totalPassed failed=$totalFailed"

if ($failedSuites.Count -gt 0) { exit 1 } else { exit 0 }