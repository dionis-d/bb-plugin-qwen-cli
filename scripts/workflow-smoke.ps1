# Run inside a bb parent thread on the host/environment under test.
# Creates two Qwen children. They remain available for timeline inspection.
[CmdletBinding()]
param([int]$TimeoutSeconds = 180, [string]$Model = 'qwen3.8-flash(openai)', [string]$Provider = 'qwen-cli')
$ErrorActionPreference = 'Stop'
if (!$env:BB_THREAD_ID -or !$env:BB_ENVIRONMENT_ID -or !$env:BB_PROJECT_ID) {
    throw 'Run this script from a bb thread with a project and environment.'
}

function Invoke-BbJson([string[]]$Arguments) {
    $result = & bb @Arguments --json
    if ($LASTEXITCODE -ne 0) { throw "bb failed: $result" }
    return ($result -join "`n" | ConvertFrom-Json)
}

function Wait-Output([string]$Id, [string]$Expected) {
    $until = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        $state = (Invoke-BbJson @('thread','show',$Id)).thread
        if ($state.status -in @('error','failed','interrupted') -or $state.failedTurn) {
            throw "Child $Id failed while waiting for $Expected"
        }
        $events = Invoke-BbJson @('thread','log',$Id,'--all')
        $message = $events | Where-Object {
            $_.type -eq 'item/completed' -and $_.data.item.type -eq 'agentMessage'
        } | Select-Object -Last 1
        if ($message -and $message.data.item.text.Contains($Expected)) {
            $finished = $events | Where-Object {
                $_.type -eq 'turn/completed' -and $_.scope.turnId -eq $message.scope.turnId -and
                $_.data.status -eq 'completed' -and $_.seq -gt $message.seq
            }
            if ($finished) { return }
        }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $until)
    throw "Child $Id timed out waiting for $Expected (last status $($state.status))"
}

$models = Invoke-BbJson @('provider','models',$Provider,'--environment',$env:BB_ENVIRONMENT_ID)
if (!$models) { throw 'Qwen model discovery returned no models on the target host.' }
if ($Model -notin $models.id) { throw "Selected smoke model is unavailable: $Model" }
foreach ($restart in @($false,$true)) {
    $token = [guid]::NewGuid().ToString('N')
    $child = Invoke-BbJson @('thread','spawn','--parent-self','--project',$env:BB_PROJECT_ID,
        '--environment',$env:BB_ENVIRONMENT_ID,'--provider',$Provider,'--plan',
        '--model',$Model,'--permission-mode','accept-edits','--parent-notifications','auto',
        '--prompt',"Plan a one-line greeting in a single sentence containing PLAN_READY. The conversation receipt is $token. Use plain text for every reply. Never use tools or save anything to disk during this test.")
    $id = $child.id
    if (!$id) { throw 'Spawn returned no child ID.' }
    Write-Host "parent=$env:BB_THREAD_ID child=$id restart=$restart"
    try {
        $state = (Invoke-BbJson @('thread','show',$id)).thread
        if ($state.parentThreadId -ne $env:BB_THREAD_ID -or $state.providerId -ne $Provider) {
            throw 'Unexpected child provider or parent.'
        }
        Wait-Output $id 'PLAN_READY'
        if ($restart) { $null = Invoke-BbJson @('thread','stop',$id) }
        $null = Invoke-BbJson @('thread','tell',$id,'Reply in plain text with the single line: NAME_NEEDED Which name should I use? Use no tools.')
        Wait-Output $id 'NAME_NEEDED'
        $null = Invoke-BbJson @('thread','tell',$id,'Use Ada. Reply with Hello Ada followed by the original receipt on the same line, separated by a space.')
        Wait-Output $id "Hello Ada $token"
        $events = Invoke-BbJson @('thread','log',$id,'--all')
        $sessions = @($events | Where-Object type -eq 'thread/identity' |
            ForEach-Object { $_.data.providerThreadId } | Where-Object { $_ } | Select-Object -Unique)
        if (!$sessions.Count) { throw "No provider session identity was recorded for $id" }
        Write-Host "child=$id providerSessions=$($sessions -join ',') receipt=verified"
    } finally {
        $stopped = Invoke-BbJson @('thread','stop',$id)
        Write-Host "child=$id terminalStatus=$($stopped.status)"
    }
}
