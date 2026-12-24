# Phase 7.5.1 — Full backend regression (40 suites, 627 registered tests: + Phase 4A publication evidence alignment)
# Expected counts match runTest/await runTest registrations per file (reconciled Phase 7.5.1.2).
# Group totals: A=242, B=100, C=209, D=22, E=43.
# Usage: cd backend; powershell -ExecutionPolicy Bypass -File scripts/phase751-regression.ps1
# Writes: phase751-regression-report.txt in backend root
# Plan ~2+ hours for full run (long-running publish/reconcile suites).

$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$suiteDefs = @(
    @{ Group = 'A'; Path = 'src/services/deployableMetadataNormalizer.service.test.js'; Expected = 10 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMerge.phase1.test.js'; Expected = 44 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergePublish.test.js'; Expected = 19 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeRevertPublish.test.js'; Expected = 26 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeCreateInputPins.test.js'; Expected = 2 }
    @{ Group = 'A'; Path = 'src/services/apexMerge/apexMergeSessionRecovery.test.js'; Expected = 63 }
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
    @{ Group = 'B'; Path = 'src/services/lwcMerge/lwcMergeHttp.contract.test.js'; Expected = 10 }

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

    @{ Group = 'E'; Path = 'src/services/deploymentLwcValidationBinding.test.js'; Expected = 43 }
)

function Parse-TestOutput {
    param([string]$Text)

    if ([string]::IsNullOrWhiteSpace($Text)) {
        return @{
            Passed            = 0
            Failed            = 0
            Skipped           = 0
            Registered        = $null
            RegisteredSource  = 'NONE'
            Method            = 'NONE'
        }
    }

    $passed = 0
    $failed = 0
    $skipped = 0
    $registered = $null
    $registeredSource = 'NONE'
    $method = 'NONE'

  # Runtime inventory line (e.g. apexMergeSessionRecovery); prefer over summary text.
    if ($Text -match '(?m)^REGISTERED_TEST_COUNT\s*=\s*(\d+)\s*$') {
        $registered = [int]$Matches[1]
        $registeredSource = 'REGISTERED_TEST_COUNT_LINE'
    }

    $passLines = ([regex]::Matches($Text, '(?m)^PASS:')).Count
    $failLines = ([regex]::Matches($Text, '(?m)^FAIL:')).Count

    if ($passLines -gt 0 -or $failLines -gt 0) {
        $method = 'PASS_FAIL_LINES'
        $passed = $passLines
        $failed = $failLines
    }
    elseif ($Text -match '(?m)(\d+)\s+passed,\s*(\d+)\s+failed') {
        $method = 'SUMMARY_PASSED_FAILED'
        $passed = [int]$Matches[1]
        $failed = [int]$Matches[2]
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
        Passed           = $passed
        Failed           = $failed
        Skipped          = $skipped
        Registered       = $registered
        RegisteredSource = $registeredSource
        Method           = $method
    }
}

function Get-SuiteVerification {
    param(
        [int]$Expected,
        [int]$ExitCode,
        [hashtable]$Parsed,
        [bool]$FileFound
    )

    $reasons = [System.Collections.Generic.List[string]]::new()

    if (-not $FileFound) {
        $reasons.Add('FILE_NOT_FOUND')
        return @{ Ok = $false; Reasons = $reasons; Executed = 0 }
    }

    $executed = $Parsed.Passed + $Parsed.Failed + $Parsed.Skipped

    if ($Expected -gt 0 -and $Parsed.Method -eq 'NONE') {
        $reasons.Add('UNPARSEABLE_OUTPUT')
    }

    if ($ExitCode -ne 0) {
        $reasons.Add("NONZERO_EXIT exit=$ExitCode")
    }

    if ($Expected -gt 0 -and $executed -eq 0) {
        $reasons.Add('ZERO_EXECUTED')
    }

    if ($Parsed.Failed -gt 0) {
        $reasons.Add("FAILED_TESTS count=$($Parsed.Failed)")
    }

    if ($executed -lt $Expected) {
        $reasons.Add("EXECUTED_BELOW_EXPECTED expected=$Expected executed=$executed")
    }
    elseif ($executed -gt $Expected) {
        $reasons.Add("EXECUTED_ABOVE_EXPECTED expected=$Expected executed=$executed")
    }

    if ($Parsed.Passed -ne $Expected) {
        $reasons.Add("PASSED_MISMATCH expected=$Expected passed=$($Parsed.Passed)")
    }

    if ($null -ne $Parsed.Registered -and $Parsed.Registered -ne $Expected) {
        $reasons.Add("REGISTERED_MISMATCH expected=$Expected registered=$($Parsed.Registered) source=$($Parsed.RegisteredSource)")
    }

    return @{
        Ok       = ($reasons.Count -eq 0)
        Reasons  = $reasons
        Executed = $executed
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
    $registered = $null
    $registeredSource = 'NONE'
    $verified = $false
    $fileFound = (Test-Path $fullPath)

    if (-not $fileFound) {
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
        $registered = $parsed.Registered
        $registeredSource = $parsed.RegisteredSource

        $verification = Get-SuiteVerification -Expected $def.Expected -ExitCode $exitCode -Parsed $parsed -FileFound $true
        $executed = $verification.Executed
        $verified = $verification.Ok

        if (-not $verified) {
            $note = ($verification.Reasons -join '; ')
            $failedSuites.Add($def.Path)
        }

        Remove-Item $logFile -ErrorAction SilentlyContinue
    }

    if (-not $fileFound) {
        $verified = $false
    }

    $sw.Stop()
    $results.Add([pscustomobject]@{
            Group            = $def.Group
            Path             = $def.Path
            Expected         = $def.Expected
            Executed         = $executed
            Passed           = $passed
            Failed           = $failed
            Skipped          = $skipped
            Registered       = $registered
            RegisteredSource = $registeredSource
            Verified         = $verified
            ExitCode         = $exitCode
            DurationSec      = [math]::Round($sw.Elapsed.TotalSeconds, 2)
            ParseMethod      = $parseMethod
            Note             = $note
        })
}

$swTotal.Stop()

function Sum-ByGroup($group) {
    $items = $results | Where-Object { $_.Group -eq $group }
    $expected = 0
    $executed = 0
    $passed = 0
    $failed = 0
    $verifiedCount = 0
    foreach ($item in $items) {
        $expected += $item.Expected
        $executed += $item.Executed
        $passed += $item.Passed
        $failed += $item.Failed
        if ($item.Verified) {
            $verifiedCount += 1
        }
    }
    return [pscustomobject]@{
        Group         = $group
        SuiteCount    = @($items).Count
        Expected      = $expected
        Executed      = $executed
        Passed        = $passed
        Failed        = $failed
        VerifiedSuites = $verifiedCount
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
$totalVerifiedSuites = 0
foreach ($item in $results) {
    $totalExpected += $item.Expected
    $totalExecuted += $item.Executed
    $totalPassed += $item.Passed
    $totalFailed += $item.Failed
    if ($item.Verified) {
        $totalVerifiedSuites += 1
    }
}

$reportPath = Join-Path $root 'phase751-regression-report.txt'
$lines = @(
    'Phase 7.5.1 Backend Regression Report'
    "Completed: $(Get-Date -Format o)"
    "Node: $(node -v 2>&1)"
    "Total duration (sec): $([math]::Round($swTotal.Elapsed.TotalSeconds, 2))"
    "Suites: $($results.Count)"
    "Inventory expected tests: $totalExpected"
    ''
    'GROUP TOTALS (Expected = registered inventory per suite; Passed/Failed/Executed from runner output; Verified = full count verification)'
)

foreach ($g in $groups) {
    $gt = $groupTotals[$g]
    $lines += ("{0}: suites={1} verified={5} expected={2} executed={3} passed={4} failed={6}" -f `
            $g, $gt.SuiteCount, $gt.Expected, $gt.Executed, $gt.Passed, $gt.VerifiedSuites, $gt.Failed)
}

$lines += @(
    ''
    "OVERALL: suites=$($results.Count) verified=$totalVerifiedSuites expected=$totalExpected executed=$totalExecuted passed=$totalPassed failed=$totalFailed"
    ''
    "FAILED SUITES: $(if ($failedSuites.Count) { $failedSuites -join '; ' } else { '(none)' })"
    ''
    'INDIVIDUAL SUITES (group | path | expected | executed | passed | failed | registered | exit | verified | parse | note)'
)

foreach ($r in $results) {
    $registeredDisplay = if ($null -eq $r.Registered) { '-' } else { $r.Registered }
    $lines += ("{0} | {1} | expected={2} executed={3} passed={4} failed={5} registered={6} exit={7} verified={8} parse={9} {10}" -f `
            $r.Group, $r.Path, $r.Expected, $r.Executed, $r.Passed, $r.Failed, $registeredDisplay, $r.ExitCode, $r.Verified, $r.ParseMethod, $r.Note)
}

$lines | Set-Content -Encoding utf8 $reportPath
Write-Host "Wrote $reportPath"
$results | Format-Table Group, Path, Expected, Executed, Passed, Failed, Verified, ExitCode, DurationSec -AutoSize
Write-Host "OVERALL suites=$($results.Count) verified=$totalVerifiedSuites expected=$totalExpected executed=$totalExecuted passed=$totalPassed failed=$totalFailed"

if ($failedSuites.Count -gt 0) { exit 1 } else { exit 0 }