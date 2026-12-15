' scripts/run_services_hidden.vbs
' Silent background runner for FoodWala WhatsApp AI and Backend Services
' WindowStyle = 0 hides the command window completely.

Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
projectDir = fso.GetParentFolderName(scriptDir)

' Change directory to project root
WshShell.CurrentDirectory = projectDir

' Locate node executable with robust fallbacks
nodeExe = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
    nodeExe = "C:\Program Files\nodejs\node.exe"
ElseIf fso.FileExists("C:\Program Files (x86)\nodejs\node.exe") Then
    nodeExe = "C:\Program Files (x86)\nodejs\node.exe"
End If

' Launch whatsapp_supervisor.js silently
cmd = """" & nodeExe & """ """ & scriptDir & "\whatsapp_supervisor.js"""
WshShell.Run cmd, 0, False
