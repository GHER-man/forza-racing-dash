' 极限竞速8 遥测网关 — 后台静默启动
' 由开机自启使用: 不显示控制台窗口, 不打扰用户
' 若网关已在运行, 新实例会自行检测并退出, 不会重复占用端口

Option Explicit

Dim fso, sh, base, nodeExe, script

Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

base = fso.GetParentFolderName(WScript.ScriptFullName)
script = base & "\forza-gateway.js"

If Not fso.FileExists(script) Then
  WScript.Quit 1
End If

sh.CurrentDirectory = base

' 优先用绝对路径的 node, 找不到则退回 PATH 里的 node
nodeExe = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  nodeExe = """C:\Program Files\nodejs\node.exe"""
End If

' 第二个参数 0 = 隐藏窗口, 第三个参数 False = 不等待退出
sh.Run nodeExe & " """ & script & """", 0, False
