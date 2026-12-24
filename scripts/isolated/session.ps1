# Restrict command resolution and workflow data to this process tree.
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('codex','agy','claude','gemini','opencode','copilot','kiro-cli','cursor-agent','qwen')]
    [string]$Client,
    [Parameter(ValueFromRemainingArguments)]
    [string[]]$ClientArguments
)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath "$PSScriptRoot\..\..\dist\agent-workflow-swarm.exe")) {
    throw 'Missing local engine. Build the copy with npm run build:swarm.'
}
$oldPath = $env:Path
try {
    $env:Path = "$PSScriptRoot;$oldPath"
    & $Client @ClientArguments
} finally {
    $env:Path = $oldPath
}
