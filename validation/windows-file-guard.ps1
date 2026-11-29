$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$guard = $null
try {
    Add-Type -Path (Join-Path $PSScriptRoot 'windows-file-guard.cs')
    $request = [Console]::ReadLine() | ConvertFrom-Json
    $guard = [WindowsFileGuard]::new()
    if ($request.mode -eq 'capture') {
        $value = $guard.Capture([string]$request.root)
        [Console]::WriteLine(($value | ConvertTo-Json -Depth 6 -Compress))
    } elseif ($request.mode -eq 'scoped') {
        if ($request.writableSubdirectory -isnot [string]) {throw 'GUARD_SCOPE_INVALID'}
        $value = $guard.CaptureScoped([string]$request.root, $request.writableSubdirectory)
        [Console]::WriteLine(($value | ConvertTo-Json -Depth 6 -Compress))
    } elseif ($request.mode -eq 'workspace') {
        $value = $guard.CaptureWorkspace([string]$request.root, [string]$request.taskId)
        [Console]::WriteLine(($value | ConvertTo-Json -Depth 6 -Compress))
    } elseif ($request.mode -eq 'dependencies') {
        $value = $guard.CaptureDependencies([string]$request.root)
        [Console]::WriteLine(($value | ConvertTo-Json -Depth 6 -Compress))
    } elseif ($request.mode -eq 'identity') {
        $identity = $guard.RootIdentity([string]$request.root)
        [Console]::WriteLine((@{rootIdentity=$identity} | ConvertTo-Json -Compress))
    } elseif ($request.mode -eq 'apply') {
        $expected = if ($null -eq $request.expected) {$null} else {[string]$request.expected}
        $scopeProperty = $request.PSObject.Properties['expectedScope']
        $rootIdentityProperty = $request.PSObject.Properties['expectedRootIdentity']
        if ($null -ne $scopeProperty) {
            $scope = $request.expectedScope
            if ($scope -isnot [pscustomobject] -or $null -eq $rootIdentityProperty -or $request.expectedRootIdentity -isnot [string]) {throw 'GUARD_SCOPE_INVALID'}
            $fields = @($scope.PSObject.Properties.Name)
            if ($fields.Count -ne 2 -or $fields -cnotcontains 'relative' -or $fields -cnotcontains 'identity' -or
                $scope.relative -isnot [string] -or $scope.identity -isnot [string]) {throw 'GUARD_SCOPE_INVALID'}
            $guard.PrepareScoped([string]$request.root, [string]$request.relative, $expected, $null -eq $request.expected,
                $request.expectedRootIdentity, $scope.relative, $scope.identity)
        } elseif ($null -eq $request.expectedRootIdentity) {
            $guard.Prepare([string]$request.root, [string]$request.relative, $expected, $null -eq $request.expected)
        } else {
            if ($request.expectedRootIdentity -isnot [string]) {throw 'GUARD_APPLY_INVALID'}
            $guard.Prepare([string]$request.root, [string]$request.relative, $expected, $null -eq $request.expected, [string]$request.expectedRootIdentity)
        }
        if ($guard.status -eq 'conflict') {
            [Console]::WriteLine('{"status":"conflict"}')
        } else {
            [Console]::WriteLine('{"status":"locked"}')
            if ([Console]::ReadLine() -ne 'APPLY') {throw 'GUARD_CANCELLED'}
            [byte[]]$bytes = @()
            if ($null -ne $request.base64) {$bytes = [Convert]::FromBase64String([string]$request.base64)}
            $guard.Apply($bytes, $null -eq $request.base64)
            $guard.Dispose(); $guard = $null
            [Console]::WriteLine('{"status":"applied"}')
        }
    } else {throw 'GUARD_MODE_REFUSED'}
} catch {
    # Do not print source paths, source content, requests or runtime stack traces.
    $code = 'GUARD_FAILED'
    $exception = $_.Exception
    while ($null -ne $exception) {
        if ($exception.Message -match '^GUARD_[A-Z_]+$') {$code = $exception.Message; break}
        $exception = $exception.InnerException
    }
    $changed = $null -ne $guard -and $guard.mayHaveChanged
    [Console]::WriteLine((@{status='refused'; code=$code; mayHaveChanged=$changed} | ConvertTo-Json -Compress))
    exit 2
} finally {if ($null -ne $guard) {$guard.Dispose()}}
