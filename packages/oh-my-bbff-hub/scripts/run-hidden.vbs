' GUI-subsystem launch; Task Scheduler tracks this action until Node exits.
Option Explicit
Dim shell, env, q, cmd, result, successors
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
env("BBFF_HUB_SWITCH_SUCCESSOR") = ""
successors = 0
Do
  result = shell.Run(cmd, 0, True)
  ' Reserved clean exit: 75 for a switch, 76 for a committed profile setup.
  ' Run waits for the child to exit. The same bounded action owns the relay.
  If (result <> 75 And result <> 76) Or WScript.Arguments.Count <> 7 Or successors >= 2 Then Exit Do
  successors = successors + 1
  If result = 76 Then
    env("BBFF_HUB_SWITCH_SUCCESSOR") = "bootstrap:" & WScript.Arguments(4)
  Else
    env("BBFF_HUB_SWITCH_SUCCESSOR") = WScript.Arguments(4)
  End If
Loop
WScript.Quit result
