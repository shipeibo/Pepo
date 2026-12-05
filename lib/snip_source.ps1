# Pepo 截图来源识别（第一期 B）：给定窗口句柄，返回 进程名 / 软件名 / 窗口标题 /（浏览器时）地址栏网址。
# 只读：不改窗口、不发按键。由 snip_host.js 在后台调用，超时由调用方控制。
param([Parameter(Mandatory = $true)][long]$Hwnd)
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$out = @{ ok = $false; hwnd = $Hwnd; proc = ''; app = ''; title = ''; url = '' }
try {
  Add-Type -Namespace PepoSrc -Name U32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern System.IntPtr GetAncestor(System.IntPtr h, uint flags);
'@
  $h = [System.IntPtr]$Hwnd
  $root = [PepoSrc.U32]::GetAncestor($h, 2)   # GA_ROOT
  if ($root -ne [System.IntPtr]::Zero) { $h = $root }
  $sb = New-Object System.Text.StringBuilder 512
  [void][PepoSrc.U32]::GetWindowText($h, $sb, 512)
  $out.title = $sb.ToString()
  $procId = [uint32]0
  [void][PepoSrc.U32]::GetWindowThreadProcessId($h, [ref]$procId)
  $p = Get-Process -Id $procId
  if ($p) {
    $out.proc = $p.ProcessName
    $desc = ''
    try { $desc = $p.MainModule.FileVersionInfo.FileDescription } catch { }
    $out.app = if ($desc) { $desc } else { $p.ProcessName }
  }
  $browsers = @('chrome', 'msedge', 'firefox', '360se', '360chrome', 'qqbrowser', 'sogouexplorer', 'brave', 'opera', 'vivaldi', 'twinkstar', 'liebao')
  if ($browsers -contains $out.proc.ToLower()) {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    if ($el) {
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
      $edits = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      foreach ($e in $edits) {
        $vp = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $v = [string]$vp.Current.Value
          if ($v -match '^(https?://|file://)?[\w\-]+(\.[\w\-]+)+(:\d+)?(/|\?|#|$)' -or $v -match '^https?://') { $out.url = $v.Trim(); break }
        }
      }
    }
  }
  $out.ok = $true
} catch { $out.err = $_.Exception.Message }
$out | ConvertTo-Json -Compress
