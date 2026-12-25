# Install Trae Auto Continue (v2.1.0) into local Trae CN extensions directory.
$ErrorActionPreference = "Stop"
$PkgSrc = Join-Path $PSScriptRoot "package"
$ExtRoot = Join-Path $env:USERPROFILE ".trae-cn\extensions"
$Dst = Join-Path $ExtRoot "trae-auto-continue"

New-Item -ItemType Directory -Force -Path $Dst | Out-Null
Copy-Item -Path (Join-Path $PkgSrc "*") -Destination $Dst -Recurse -Force

$node = "%USERPROFILE%/.trae-cn/trae-purge/node.exe"
if (-not (Test-Path $node)) { $node = "C:/Program Files/nodejs/node.exe" }

# Safely register in extensions.json as a proper JSON array via Node (avoids PS 5.1 ConvertTo-Json array unwrapping)
& $node (Join-Path $PSScriptRoot "tools\manage_extensions_json.js") install $ExtRoot "trae-auto-continue"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Merge relay hooks into ~/.trae-cn/hooks.json via Node helper
& $node (Join-Path $PSScriptRoot "tools\manage_hooks.js") install (Join-Path $Dst "hook-relay.cjs")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "INSTALLED_TO=$Dst"
Write-Output "Next: in Trae press Ctrl+Shift+P -> Developer: Reload Window (first install / manifest update) so commands appear in Command Palette."
Write-Output "Note: Direct API auto-continue v2.1.0 installed. Toggle via status bar or command palette (traeAutoContinue.toggle)."
