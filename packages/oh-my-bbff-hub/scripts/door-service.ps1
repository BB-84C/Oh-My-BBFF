[CmdletBinding()]
param(
  [Parameter(Mandatory,Position=0)][ValidateSet('validate','check-empty','install','start','disable','stop','status','uninstall')][string]$Action,
  [Parameter(Mandatory)][ValidatePattern('^Oh-My-BBFF-Door-[a-f0-9]{16}$')][string]$TaskName,
  [ValidateRange(1,65535)][int]$Port=3079,
  [Alias('Home')][string]$DshHome,
  [string]$Node=(Get-Command node.exe -ErrorAction Stop).Source,
  [string]$Cli,
  [string]$DshEntry,
  [string]$ManagedConfig
)
$ErrorActionPreference='Stop'
function Item($path){ $i=Get-Item -LiteralPath $path; if($i.PSIsContainer){throw 'Expected a file'}; $i.FullName }
function Q($s){if($s -match '["%\r\n]' -or $s.EndsWith('\')){throw 'Unsupported path in scheduled action'}; '"'+$s+'"'}
function X($s){[Security.SecurityElement]::Escape([string]$s)}
$oldHome=$env:DSH_HOME
$phase='TASK_PATHS'
try{
  if($Action -eq 'check-empty'){
    $phase='TASK_OWNERSHIP'
    if(!$TaskName.StartsWith('Oh-My-BBFF-Door-') -or (Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue)){throw 'Unregistered door task name is not available'}
    @{installed=$false}|ConvertTo-Json -Compress
    return
  }
  # On Windows PowerShell 5.1 -File, $PSScriptRoot may be empty during parameter binding.
  if(!$Cli){$Cli=Join-Path $PSScriptRoot '..\bin\bbff-door.mjs'}
  $wrapper='run-door-hidden.vbs'
  $Node=Item $Node; $Cli=Item $Cli; $vbs=Item (Join-Path $PSScriptRoot $wrapper); $wscript=Item (Join-Path $env:SystemRoot 'System32\wscript.exe')
  if($DshEntry){$DshEntry=Item $DshEntry}
  if($ManagedConfig){if(!$DshEntry){throw 'DSH entry required with managed settings'};$ManagedConfig=Item $ManagedConfig}
  $phase='TASK_HOME'
  if($DshHome){$env:DSH_HOME=$DshHome}
  $text=& $Node $Cli service-home
  if($LASTEXITCODE -ne 0){throw 'Cannot resolve DSH_HOME'}
  $homePath=$text | ConvertFrom-Json
  if(![IO.Path]::IsPathRooted($homePath) -or [IO.Path]::GetPathRoot($homePath).TrimEnd('\') -eq $homePath.TrimEnd('\')){throw 'Invalid service home'}
  $env:DSH_HOME=$homePath
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $hash=[Security.Cryptography.SHA256]::Create(); try{$bytes=$hash.ComputeHash([Text.Encoding]::UTF8.GetBytes("$sid|$TaskName|$homePath|$Port|$Node|$Cli|$DshEntry$(if($ManagedConfig){'|'+$ManagedConfig})"))}finally{$hash.Dispose()}
  $id=([BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant()).Substring(0,32)
  $description="Oh-My-BBFF Hub registration $id"
  $arguments='//B //Nologo '+(Q $vbs)+' '+(Q $homePath)+' '+(Q $Node)+' '+(Q $Cli)+' '+$Port+' '+$id
  if($DshEntry){$arguments+=' '+(Q $DshEntry)}
  if($ManagedConfig){$arguments+=' '+(Q $ManagedConfig)}
  $legacyCwd=Split-Path -Parent $Cli
  # The dedicated command-profile directory survives bundle replacement.
  $cwd=if($ManagedConfig){Split-Path -Parent $ManagedConfig}else{$homePath}
  if((Get-Item -LiteralPath $cwd).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unsafe Hub task working directory'}
  function Lookup { Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue }
  function Owned {
    $task=Lookup
    if(!$task){return $null}
    $actualSid=$task.Principal.UserId
    if($actualSid -notmatch '^S-\d-'){ $actualSid=([Security.Principal.NTAccount]::new($actualSid)).Translate([Security.Principal.SecurityIdentifier]).Value }
    if($task.Description -cne $description -or @($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ine $wscript -or $task.Actions[0].Arguments -cne $arguments -or ($task.Actions[0].WorkingDirectory -ine $cwd -and $task.Actions[0].WorkingDirectory -ine $legacyCwd) -or $actualSid -ine $sid -or $task.Principal.LogonType.ToString() -notin @('Interactive','InteractiveToken')){throw 'Refusing foreign or modified scheduled task'}
    return $task
  }
  function Control($method){
    $s=& $Node $Cli service-control $method $id $Port
    if($LASTEXITCODE -ne 0){throw "Hub service $method did not verify"}
    $s | ConvertFrom-Json
  }
  function DisableOwned {
    if(!(Owned)){throw 'Hub task not installed'}
    Disable-ScheduledTask -TaskName $TaskName -TaskPath '\' | Out-Null
    if((Owned).Settings.Enabled){throw 'Could not verify task disabled; no drain sent'}
  }
  function StopOwned {
    DisableOwned
    Control 'drain'
    # Scheduler wrapper can still be associated with a terminated Node action briefly.
    # /End is not used for the Hub or child lifecycle.
  }
  if($Action -in @('validate','install')){
      $phase='TASK_OWNERSHIP'
      $task=Owned
      if(!$task -or $Action -eq 'validate'){
        $start=(Get-Date).AddSeconds(20).ToString('yyyy-MM-ddTHH:mm:sszzz')
        $xml=@"
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
 <RegistrationInfo><Description>$(X $description)</Description></RegistrationInfo>
 <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>$(X $sid)</UserId></LogonTrigger>
 <TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>$start</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers>
 <Principals><Principal id="Author"><UserId>$(X $sid)</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
 <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>false</Enabled><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>5</Priority></Settings>
 <Actions Context="Author"><Exec><Command>$(X $wscript)</Command><Arguments>$(X $arguments)</Arguments><WorkingDirectory>$(X $cwd)</WorkingDirectory></Exec></Actions>
</Task>
"@
        $phase='TASK_XML_VALIDATE'
        $scheduler=New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $folder=$scheduler.GetFolder('\')
        $definition=$scheduler.NewTask(0)
        $definition.XmlText=$xml
        # TASK_VALIDATE_ONLY (1) cannot register or update the task.
        $null=$folder.RegisterTaskDefinition($TaskName,$definition,1,$sid,$null,3,$null)
        if($Action -eq 'validate'){
          [ordered]@{validated=$true;taskName=$TaskName;serviceId=$id;sessionId=(Get-Process -Id $PID).SessionId} | ConvertTo-Json -Compress
          return
        }
        $phase='TASK_CREATE'
        # Keep the established P1 registration path. Never force replacement.
        Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Xml $xml | Out-Null
        $phase='TASK_READBACK'
        $task=Owned
        if(!$task -or $task.Settings.Enabled){throw 'Cannot verify newly registered task is disabled'}
      }
      [ordered]@{installed=[bool]$task;enabled=[bool]$task.Settings.Enabled;taskName=$TaskName;serviceId=$id} | ConvertTo-Json -Compress
      return
  }
  $phase=('TASK_'+$Action.ToUpperInvariant())
  switch($Action){
    'status' {
      $task=Owned
      if(!$task){[ordered]@{installed=$false;taskName=$TaskName}|ConvertTo-Json -Compress;break}
      $running=Control 'status'
      [ordered]@{installed=$true;enabled=[bool]$task.Settings.Enabled;taskName=$TaskName;serviceId=$id;runtime=$running} | ConvertTo-Json -Depth 4 -Compress
    }
    'start' {
      if(!(Owned)){throw 'Hub task not installed'}
      Enable-ScheduledTask -TaskName $TaskName -TaskPath '\' | Out-Null
      if(!(Owned).Settings.Enabled){throw 'Could not verify task enabled'}
      Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
      $end=(Get-Date).AddSeconds(30)
      do {try{$runtime=Control 'status';if($runtime.running){$runtime|ConvertTo-Json -Compress;return}}catch{};Start-Sleep -Milliseconds 500}while((Get-Date) -lt $end)
      throw 'Scheduled Hub listener did not verify in time'
    }
    'disable' { if(!(Owned)){@{installed=$false;enabled=$false}|ConvertTo-Json -Compress;break}; DisableOwned; @{installed=$true;enabled=$false}|ConvertTo-Json -Compress }
    'stop' { StopOwned | ConvertTo-Json -Compress }
    'uninstall' {
      if(Owned){$null=StopOwned; Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false}
      if(Lookup){throw 'Task still registered'}
      [ordered]@{installed=$false;taskName=$TaskName} | ConvertTo-Json -Compress
    }
  }
}catch{
  $nativeCode=$_.Exception.HResult
  if($_.Exception.InnerException){$nativeCode=$_.Exception.InnerException.HResult}
  [Console]::Error.WriteLine(('BBFF_SERVICE_CHECK {0} 0x{1:X8}' -f $phase,$nativeCode))
  exit 1
}finally{$env:DSH_HOME=$oldHome}
