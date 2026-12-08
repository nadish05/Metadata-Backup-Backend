# Phase 6.4.10 — Full backend regression (37 suites, 502 registered tests after Task 1)
# Usage: cd backend; powershell -ExecutionPolicy Bypass -File scripts/phase6410-regression.ps1
# Writes: phase6410-regression-report.txt in backend root

$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$suiteDefs = @(
    @{ Group = 'A'; Path = 'src/services/deployableMetadataNormalizer.service.test.js'; Expected = 10 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMerge.phase1.test.js'; Expected = 44 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergePublish.test.js'; Expected = 17 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeRevertPublish.test.js'; Expected = 16 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationMemberArtifact.service.test.js'; Expected = 4 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/expectedAfterArtifact.service.test.js'; Expected = 12 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/restoreWorkspace.service.test.js'; Expected = 6 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/mixedRollbackWorkspace.p0r9.test.js'; Expected = 15 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationSnapshotCapture.service.test.js'; Expected = 36 }
    @{ Group = 'A'; Path = 'src/services/deploymentSnapshot/destinationSnapshotRestore.manualRollback.test.js'; Expected = 8 }
    @{ Group = 'A'; Path = 'src/services/deploymentValidation.normalizer.phase3.test.js'; Expected = 6 }
    @{ Group = 'A'; Path = 'src/services/deploymentValidation.shapeReadiness.test.js'; Expected = 10 }

    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeInventory.service.test.js'; Expected = 15 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeFile.service.test.js'; Expected = 20 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeJavaScriptParser.service.test.js'; Expected = 8 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeJavaScriptMethod.service.test.js'; Expected = 15 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.service.test.js'; Expected = 8 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeResolution.service.test.js'; Expected = 4 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.phase42.test.js'; Expected = 16 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeManifest.service.test.js'; Expected = 2 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeAuth.util.test.js'; Expected = 5 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeSession.safety.test.js'; Expected = 7 }
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeHttp.contract.test.js'; Expected = 7 }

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
)

$results = [System.Collections.Generic.List[object]]::new()
$swTotal = [System.Diagnostics.Stopwatch]::StartNew()
$failedSuites = [System.Collections.Generic.List[string]]::new()

foreach ($def in $suiteDefs) {
    $fullPath = Join-Path $root $def.Path
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $passed = 0
    $failed = 0
    $exitCode = -1
    $note = ''

    if (-not (Test-Path $fullPath)) {
        $note = 'FILE_NOT_FOUND'
        $failedSuites.Add($def.Path)
    } else {
        $logFile = Join-Path $env:TEMP ("phase6410-{0}.log" -f ([guid]::NewGuid().ToString('N')))
        & node $fullPath 2>&1 | Tee-Object -FilePath $logFile | Out-Null
        $exitCode = $LASTEXITCODE
        $text = Get-Content -Raw $logFile -ErrorAction SilentlyContinue

        if ($text -match '(?m)(\d+)\s+passed') {
            $passed = [int]$Matches[1]
        }
        if ($text -match '(?m)(\d+)\s+failed') {
            $failed = [int]$Matches[1]
        }
        if ($text -match '(\d+)\s+registered') {
            $registeredParsed = [int]$Matches[1]
        } else {
            $registeredParsed = $null
        }

        Remove-Item $logFile -ErrorAction SilentlyContinue

        if ($exitCode -ne 0 -or $failed -gt 0) {
            $failedSuites.Add($def.Path)
        }
    }

    $sw.Stop()
    $results.Add([pscustomobject]@{
        Group = $def.Group
        Path = $def.Path
        Expected = $def.Expected
        Passed = $passed
        Failed = $failed
        ExitCode = $exitCode
        DurationSec = [math]::Round($sw.Elapsed.TotalSeconds, 2)
        Note = $note
    })
}

$swTotal.Stop()

function Sum-ByGroup($group) {
    $items = $results | Where-Object { $_.Group -eq $group }
    $expected = 0
    $passed = 0
    $failed = 0
    foreach ($item in $items) {
        $expected += $item.Expected
        $passed += $item.Passed
        $failed += $item.Failed
    }
    return [pscustomobject]@{
        Group = $group
        SuiteCount = @($items).Count
        Expected = $expected
        Passed = $passed
        Failed = $failed
    }
}

$groupA = Sum-ByGroup 'A'
$groupB = Sum-ByGroup 'B'
$groupC = Sum-ByGroup 'C'
$groupD = Sum-ByGroup 'D'

$totalExpected = 0
$totalPassed = 0
$totalFailed = 0
foreach ($item in $results) {
    $totalExpected += $item.Expected
    $totalPassed += $item.Passed
    $totalFailed += $item.Failed
}

$reportPath = Join-Path $root 'phase6410-regression-report.txt'
$lines = @(
    "Phase 6.4.10 Backend Regression Report"
    "Completed: $(Get-Date -Format o)"
    "Total duration (sec): $([math]::Round($swTotal.Elapsed.TotalSeconds, 2))"
    "Suites: $($results.Count)"
    ""
    "GROUP TOTALS"
    "A: expected=$($groupA.Expected) passed=$($groupA.Passed) failed=$($groupA.Failed) suites=$($groupA.SuiteCount)"
    "B: expected=$($groupB.Expected) passed=$($groupB.Passed) failed=$($groupB.Failed) suites=$($groupB.SuiteCount)"
    "C: expected=$($groupC.Expected) passed=$($groupC.Passed) failed=$($groupC.Failed) suites=$($groupC.SuiteCount)"
    "D: expected=$($groupD.Expected) passed=$($groupD.Passed) failed=$($groupD.Failed) suites=$($groupD.SuiteCount)"
    "OVERALL: expected=$totalExpected passed=$totalPassed failed=$totalFailed"
    ""
    "FAILED SUITES: $(if ($failedSuites.Count) { $failedSuites -join ', ' } else { '(none)' })"
    ""
    "INDIVIDUAL SUITES"
)

foreach ($r in $results) {
    $lines += ("{0} | {1} | expected={2} passed={3} failed={4} exit={5} duration={6}s {7}" -f $r.Group, $r.Path, $r.Expected, $r.Passed, $r.Failed, $r.ExitCode, $r.DurationSec, $r.Note)
}

$lines | Set-Content -Encoding utf8 $reportPath
Write-Host "Wrote $reportPath"
$results | Format-Table Group, Path, Expected, Passed, Failed, ExitCode, DurationSec -AutoSize
Write-Host "OVERALL expected=$totalExpected passed=$totalPassed failed=$totalFailed"

if ($failedSuites.Count -gt 0) { exit 1 } else { exit 0 }