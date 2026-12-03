Set WshShell = CreateObject("WScript.Shell")
Set FSO = CreateObject("Scripting.FileSystemObject")

ProjectPath = FSO.GetParentFolderName(WScript.ScriptFullName)

WshShell.CurrentDirectory = ProjectPath

WshShell.Run "cmd.exe /c npm run dev", 0, False
