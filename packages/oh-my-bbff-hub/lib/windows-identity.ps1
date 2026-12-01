param([Parameter(Mandatory=$true)][ValidateSet('identity','inventory','census','terminate','terminate-hub','private','listener')][string]$Action,[int]$ProcessId,[string]$Payload)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$own=$identity.User.Value
function Row($p){
  $owner=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
  [ordered]@{pid=[int]$p.ProcessId; creationKey=$p.CreationDate.ToUniversalTime().Ticks.ToString(); executable=$p.ExecutablePath; commandLine=$p.CommandLine; sessionId=[int]$p.SessionId; ownerId=$owner.Sid; parentPid=[int]$p.ParentProcessId; rss=[double]$p.WorkingSetSize}
}
function ProcessRow([int]$n){Get-CimInstance Win32_Process -Filter "ProcessId=$n"}
function Packed { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) }
if($Action -eq 'private') {
  # Only the already verified Hub directory is supplied by the Node bootstrap.
  $path=Packed
  $item=Get-Item -LiteralPath $path -Force
  if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Unsafe Hub directory'}
  $acl=Get-Acl -LiteralPath $path
  $acl.SetAccessRuleProtection($true,$false)
  foreach($rule in @($acl.Access)){[void]$acl.RemoveAccessRuleAll($rule)}
  foreach($sid in @($own,'S-1-5-18')){
    $entry=New-Object Security.Principal.SecurityIdentifier($sid)
    $rule=New-Object Security.AccessControl.FileSystemAccessRule($entry,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $path -AclObject $acl
  'true';return
}
if($Action -eq 'listener'){
  if($ProcessId -lt 1 -or $ProcessId -gt 65535){throw 'Invalid port'}
  $rows=@(Get-NetTCPConnection -ErrorAction Stop | Where-Object {$_.State -eq 'Listen' -and $_.LocalPort -eq $ProcessId -and $_.LocalAddress -in @('127.0.0.1','0.0.0.0','::1','::')} | Select-Object -ExpandProperty OwningProcess -Unique)
  if($rows.Count -gt 1){throw 'Ambiguous port ownership'}
  if($rows.Count -eq 1){[int]$rows[0]}else{'null'}
  return
}
if($ProcessId -lt 1){throw 'Invalid PID'}
if($Action -in @('inventory','census')){
  $caller=ProcessRow $ProcessId
  if(!$caller -or $caller.SessionId -eq 0){throw 'An interactive session is required'}
  $snapshot=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,SessionId,CommandLine,ExecutablePath,WorkingSetSize)
  $nodes=@($snapshot|Where-Object {$_.ProcessId -ne $ProcessId -and $_.Name -in @('node.exe','dsh.exe')})
  $uninspected=@($nodes|Where-Object {!$_.CommandLine -and $_.SessionId -ne 0}|ForEach-Object {[int]$_.ProcessId})
  $items=@($nodes | Where-Object {$_.CommandLine -and $_.CommandLine -notmatch '^[^\r\n]*?\s+"?[^"\r\n]*[\\/]dsh-subprocess-local[\\/][^"\r\n]*[\\/]runner\b' -and (($_.Name -ieq 'dsh.exe' -and $_.CommandLine -match '--port|\bweb\b') -or $_.CommandLine -match '([\\/]bin\.js(["\s]|$)|@deepseek-ai[\\/]dsh)') } | ForEach-Object {try{Row $_}catch{[ordered]@{pid=[int]$_.ProcessId;sessionId=[int]$_.SessionId}}})
  $parents=@($snapshot|Where-Object {$_.CreationDate}|ForEach-Object {@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;creationKey=$_.CreationDate.ToUniversalTime().Ticks.ToString()}})
  $output=[ordered]@{ownerId=$own;sessionId=[int]$caller.SessionId;processes=$items;parents=$parents;uninspectablePids=$uninspected}
  if($Action -eq 'census'){
    $ports=@((Packed|ConvertFrom-Json))
    if($ports.Count -gt 160 -or @($ports|Where-Object {$_ -lt 1 -or $_ -gt 65535}).Count){throw 'Invalid census ports'}
    $listeners=@(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {$_.LocalPort -in $ports -and $_.LocalAddress -in @('127.0.0.1','0.0.0.0','::1','::')})
    $output.self=Row $caller
    $output.listeners=@{}
    foreach($port in $ports){
      $owners=@($listeners|Where-Object {$_.LocalPort -eq $port}|Select-Object -ExpandProperty OwningProcess -Unique)
      $output.listeners[[string]$port]=if($owners.Count -gt 1){-1}elseif($owners.Count -eq 1){[int]$owners[0]}else{$null}
    }
  }
  $output|ConvertTo-Json -Depth 5 -Compress;return
}
$p=ProcessRow $ProcessId
if(!$p){'null';return}
try{ $current=Row $p }
catch{
  # Windows may remove a process between the CIM row and GetOwnerSid. A fresh
  # missing row means gone; an existing row still requires complete identity.
  if($Action -eq 'identity' -and !(ProcessRow $ProcessId)){'null';return}
  throw
}
if($Action -eq 'identity'){$current|ConvertTo-Json -Compress;return}
$expected=Packed | ConvertFrom-Json
foreach($field in @('pid','creationKey','executable','commandLine','sessionId','ownerId')){if($current[$field] -cne $expected.$field){throw 'PID identity changed'}}
if($current.ownerId -ne $own -or $current.sessionId -eq 0 -or $current.sessionId -ne (ProcessRow $PID).SessionId){throw 'Foreign user or login session'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class BbffHubProcessHandle {
  [DllImport("kernel32.dll",SetLastError=true)] static extern SafeWaitHandle OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(SafeWaitHandle h,out long c,out long e,out long k,out long u);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(SafeWaitHandle h,uint exitCode);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(SafeWaitHandle h,uint milliseconds);
  public static bool Stop(int pid,long expectedDotNetTicks) {
    using (var h=OpenProcess(0x101001,false,pid)) {
      if (h.IsInvalid) return false;
      long t,e,k,u;
      if (!GetProcessTimes(h,out t,out e,out k,out u)) return false;
      // WMI timestamps have microsecond precision. Compare the same microsecond.
      if ((t+504911232000000000L)/10 != expectedDotNetTicks/10) return false;
      return TerminateProcess(h,1) && WaitForSingleObject(h,20000)==0;
    }
  }
}
'@
if($Action -eq 'terminate-hub'){
  # A Hub-only drain must never terminate its detached DSH children.
  if([BbffHubProcessHandle]::Stop($ProcessId,[long]::Parse($current.creationKey))){'true'}else{'false'}
  return
}
# Capture exact descendant identities while the attested root still owns its PID.
$tree=@(Get-CimInstance Win32_Process -Filter "SessionId=$($current.sessionId)")
$frontier=[Collections.Generic.Queue[object]]::new();$frontier.Enqueue($current)
$children=[Collections.Generic.List[object]]::new()
$seen=[Collections.Generic.HashSet[int]]::new();[void]$seen.Add($ProcessId)
while($frontier.Count){
  $parent=$frontier.Dequeue()
  foreach($raw in $tree){
    if($raw.ParentProcessId -ne $parent.pid -or !$raw.CreationDate -or $raw.CreationDate.ToUniversalTime().Ticks -lt [long]$parent.creationKey -or !$seen.Add([int]$raw.ProcessId)){continue}
    try{$child=Row $raw}catch{if(ProcessRow $raw.ProcessId){throw 'Could not attest descendant before stop'};continue}
    if($child.ownerId -ne $own -or $child.sessionId -ne $current.sessionId){continue}
    $children.Add($child);$frontier.Enqueue($child)
  }
}
if(![BbffHubProcessHandle]::Stop($ProcessId,[long]::Parse($current.creationKey))){'false';return}
foreach($child in $children){
  $fresh=ProcessRow $child.pid
  if(!$fresh -or $fresh.CreationDate.ToUniversalTime().Ticks.ToString() -cne $child.creationKey){continue}
  try{$fresh=Row $fresh}catch{if(ProcessRow $child.pid){throw 'Could not re-attest descendant during stop'};continue}
  foreach($field in @('pid','creationKey','executable','commandLine','sessionId','ownerId')){if($fresh[$field] -cne $child[$field]){throw 'Descendant PID identity changed'}}
  if(![BbffHubProcessHandle]::Stop($child.pid,[long]::Parse($child.creationKey)) -and (ProcessRow $child.pid)){throw 'Could not stop an attested descendant'}
}
' true '.Trim()
