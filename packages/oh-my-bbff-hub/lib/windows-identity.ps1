param([Parameter(Mandatory=$true)][ValidateSet('identity','inventory','terminate','private','listener')][string]$Action,[int]$ProcessId,[string]$Payload)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$own=$identity.User.Value
function Row($p){
  $owner=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid
  [ordered]@{pid=[int]$p.ProcessId; creationKey=$p.CreationDate.ToUniversalTime().Ticks.ToString(); executable=$p.ExecutablePath; commandLine=$p.CommandLine; sessionId=[int]$p.SessionId; ownerId=$owner.Sid; rss=[double]$p.WorkingSetSize}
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
  $rows=@(Get-NetTCPConnection -LocalAddress 127.0.0.1 -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $ProcessId)
  if($rows.Count -gt 1){throw 'Ambiguous loopback port ownership'}
  if($rows.Count -eq 1){[int]$rows[0].OwningProcess}else{'null'}
  return
}
if($ProcessId -lt 1){throw 'Invalid PID'}
if($Action -eq 'inventory'){
  $caller=ProcessRow $ProcessId
  if(!$caller -or $caller.SessionId -eq 0){throw 'An interactive session is required'}
  $items=@(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='dsh.exe'" | Where-Object {$_.ProcessId -ne $ProcessId -and $_.CommandLine -notmatch '^[^\r\n]*?\s+"?[^"\r\n]*[\\/]dsh-subprocess-local[\\/][^"\r\n]*[\\/]runner\b' -and (($_.Name -ieq 'dsh.exe' -and $_.CommandLine -match '--port|\bweb\b') -or $_.CommandLine -match '([\\/]bin\.js["\s]|@deepseek-ai[\\/]dsh)') } | ForEach-Object {try{Row $_}catch{[ordered]@{pid=[int]$_.ProcessId;sessionId=[int]$_.SessionId}}})
  [ordered]@{ownerId=$own;sessionId=[int]$caller.SessionId;processes=$items}|ConvertTo-Json -Depth 5 -Compress;return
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
      return TerminateProcess(h,1) && WaitForSingleObject(h,3500)==0;
    }
  }
}
'@
if([BbffHubProcessHandle]::Stop($ProcessId,[long]::Parse($current.creationKey))){'true'}else{'false'}
