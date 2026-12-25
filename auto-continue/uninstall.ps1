# Cleanly uninstall Trae Auto Continue hooks & extension registration (keeps other plugins untouched).
$ErrorActionPreference = "Continue"
$ExtRoot = Join-Path $env:USERPROFILE ".trae-cn\extensions"
$Dst = Join-Path $ExtRoot "trae-auto-continue"

$node = "%USERPROFILE%/.trae-cn/trae-purge/node.exe"
if (-not (Test-Path $node)) { $node = "C:/Program Files/nodejs/node.exe" }

& $node (Join-Path $PSScriptRoot "tools\manage_hooks.js") uninstall
& $node (Join-Path $PSScriptRoot "tools\manage_extensions_json.js") uninstall $ExtRoot "yg-tools.trae-auto-continue"

# Disable setting so any running instance stops auto-sending immediately via onDidChangeConfiguration
$stFile = Join-Path $env:APPDATA "Trae CN\User\settings.json"
if (Test-Path $stFile) {
  try {
    $st = Get-Content $stFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $st | Add-Member -NotePropertyName "traeAutoContinue.enabled" -NotePropertyValue $false -Force
    [System.IO.File]::WriteAllText($stFile, ($st | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
  } catch {}
}

Write-Output "Hooks & registration removed. Delete folder manually if desired: $Dst"
Write-Output "Run Developer: Reload Window to unload running code."
