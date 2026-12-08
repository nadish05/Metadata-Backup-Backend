# Phase 7.5.1.1 — Supplementary deployment / profile / review regression (excludes the 38-suite runner)
# Usage: cd backend; powershell -ExecutionPolicy Bypass -File scripts/phase7511-supplementary.ps1

$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

$suites = @(
    @{ Path = 'src/services/deploymentValidation.profileOnlyMinimal.test.js'; Area = 'Profile-only minimal validate/deploy via deploymentValidation.service + workspace/status mocks' }
    @{ Path = 'src/services/deploymentBoundDeploy.service.test.js'; Area = 'Profile-only bound artifact + deploymentValidationStatus.store' }
    @{ Path = 'src/services/deploymentPackage.profileOnlyMinimalPackage.test.js'; Area = 'Profile-only package generation path' }
    @{ Path = 'src/services/profileWorkspaceCanonicalContent.service.test.js'; Area = 'Profile workspace materialization (deploymentWorkspace consumer)' }
    @{ Path = 'src/services/deploymentReview.normalizer.phase2.test.js'; Area = 'Deployment Review normalization' }
    @{ Path = 'src/services/deploymentReview/customObjectOriginAware.review.test.js'; Area = 'Deployment Review custom object behavior' }
    @{ Path = 'src/services/deploymentValidationDiagnostic.service.test.js'; Area = 'Validation diagnostics / scope reporting' }
    @{ Path = 'src/services/deploymentFailureClassification/safeSkip.service.test.js'; Area = 'Safe-skip regeneration uses buildDeploymentWorkspace (mocked)' }
)

$failed = [System.Collections.Generic.List[string]]::new()
$swTotal = [System.Diagnostics.Stopwatch]::StartNew()

foreach ($suite in $suites) {
    $fullPath = Join-Path $root $suite.Path
    if (-not (Test-Path $fullPath)) {
        Write-Host "SKIP FILE_NOT_FOUND: $($suite.Path)"
        $failed.Add($suite.Path)
        continue
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    & node $fullPath
    $exitCode = $LASTEXITCODE
    $sw.Stop()

    $status = if ($exitCode -eq 0) { 'OK' } else { 'FAIL' }
    Write-Host ("{0} exit={1} duration={2}s — {3}" -f $suite.Path, $exitCode, [math]::Round($sw.Elapsed.TotalSeconds, 2), $suite.Area)

    if ($exitCode -ne 0) {
        $failed.Add($suite.Path)
    }
}

$swTotal.Stop()
Write-Host "Supplementary complete in $([math]::Round($swTotal.Elapsed.TotalSeconds, 2))s"
if ($failed.Count) {
    Write-Host "FAILED: $($failed -join ', ')"
    exit 1
}
exit 0