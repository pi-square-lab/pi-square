#requires -Version 7.0
# 在获准快照中手动打开已核对摘要的 G0 安装包，选好语言后，传入实际向导窗口 PID。
# 只测试安装前控件；本脚本不启动进程、不点击安装、不创建或删除文件。
param(
    [switch]$GuestConfirmed,
    [int]$WizardProcessId,
    [string]$TestParent
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or !$GuestConfirmed -or $WizardProcessId -le 0 -or !$TestParent) {
    throw '仅限已确认的独立 Windows 客体，需要 -GuestConfirmed、-WizardProcessId 和 -TestParent。'
}
if ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '请使用客体普通用户。'
}
if ($TestParent -notmatch '^[A-Za-z]:\\[^:]+$' -or !(Test-Path -LiteralPath $TestParent -PathType Container)) {
    throw '需要客体内已准备的本地测试父目录。'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$process = Get-Process -Id $WizardProcessId
if ($process.MainWindowHandle -eq 0 -or $process.MainWindowTitle -notmatch 'pi-square \d+\.\d+\.\d+' -or
    $process.SessionId -ne (Get-Process -Id $PID).SessionId) { throw '未找到指定的 pi-square 安装向导。' }
$window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
if ($window.Current.ClassName -ne 'TWizardForm' -or $window.Current.ProcessId -ne $WizardProcessId) { throw '窗口身份不匹配。' }
$controls = $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
function Control([string]$Pattern) {
    $matchesFound = @($controls | Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name.Replace('&','') -match $Pattern })
    if ($matchesFound.Count -ne 1) { throw "未唯一匹配控件：$Pattern" }
    return $matchesFound[0]
}
function Expect([bool]$Ok, [string]$Reason) { if (!$Ok) { throw $Reason } }
$inputs = @($controls | Where-Object { !$_.Current.IsOffscreen -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit })
Expect ($inputs.Count -eq 1) '安装位置输入框缺失或不唯一。'
$edit = $inputs[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
$install = Control '^(立即安装(\(I\))?|Install now)$'
$reset = (Control '^(恢复默认(\(D\))?|Restore default)$').GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
$desktop = (Control '^(创建桌面快捷方式|Create a desktop shortcut)$').GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
$menu = (Control '^(创建开始菜单快捷方式|Create a Start menu shortcut)$').GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
$default = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs/pi-square'
Expect ($edit.Current.Value -eq $default -and $install.Current.IsEnabled) '干净客体的默认安装位置应当可用。'
function Check-Options([int]$DesktopState, [int]$MenuState) {
    Expect ([int]$desktop.Current.ToggleState -eq $DesktopState -and [int]$menu.Current.ToggleState -eq $MenuState) '快捷方式选择不符合预期。'
}
Check-Options 0 0
$valid = Join-Path $TestParent '中文 Apps/pi-square'
Expect (!(Test-Path -LiteralPath $valid)) '需要未使用的测试位置。'
foreach ($invalid in @('D:\', 'relative\pi-square', 'D:\..\pi-square', 'D:\Tengen\pi-square', 'D:\.pi-square\pi-square',
    'D:\sandbox-state\pi-square', 'D:\CON\pi-square', 'D:\WrongName', ('D:\' + ('a' * 100) + '\pi-square'))) {
    $edit.SetValue($invalid)
    Expect (!$install.Current.IsEnabled) '危险或过长的安装位置不应允许继续。'
}
$edit.SetValue($valid)
Expect ($install.Current.IsEnabled -and $edit.Current.Value -eq $valid) '中文和空格路径应可安装。'
$desktop.Toggle(); Check-Options 1 0
$menu.Toggle(); Check-Options 1 1
$desktop.Toggle(); Check-Options 0 1
$menu.Toggle(); Check-Options 0 0
$reset.Invoke()
$timer = [Diagnostics.Stopwatch]::StartNew()
while ($edit.Current.Value -ne $default -and $timer.ElapsedMilliseconds -lt 3000) { Start-Sleep -Milliseconds 50 }
Expect ($edit.Current.Value -eq $default -and $install.Current.IsEnabled) '恢复默认位置失败。'
Expect (!(Test-Path -LiteralPath $valid)) '选择目录时不应写入目标。'
Check-Options 0 0
Write-Output 'G0：安装前控件检查通过。未执行安装或卸载。'
