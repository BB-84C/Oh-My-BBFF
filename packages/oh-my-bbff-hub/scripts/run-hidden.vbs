' GUI-subsystem launch; Task Scheduler tracks this action until Node exits.
Option Explicit
Dim shell, env, q, cmd, result
If WScript.Arguments.Count < 5 Or WScript.Arguments.Count > 7 Then WScript.Quit 64
Set shell = CreateObject("WScript.Shell")
Set env = shell.Environment("PROCESS")
q = Chr(34)
env("DSH_HOME") = WScript.Arguments(0)
cmd = q & WScript.Arguments(1) & q & " " & q & WScript.Arguments(2) & q & " serve --port " & WScript.Arguments(3) & " --service-id " & WScript.Arguments(4)
If WScript.Arguments.Count >= 6 Then cmd = cmd & " --dsh-entry " & q & WScript.Arguments(5) & q
If WScript.Arguments.Count = 7 Then
  cmd = cmd & " --managed-config " & q & WScript.Arguments(6) & q
End If
result = shell.Run(cmd, 0, True)
WScript.Quit result
