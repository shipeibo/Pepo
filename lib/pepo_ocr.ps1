# Pepo 文字识别助手(K.73 / 1.5.17):Windows 自带 Windows.Media.Ocr,无需下载模型。
# 常驻:每行 stdin 一个 JSON 请求 {"id":1,"path":"C:\\..\\x.png","lang":"auto"},stdout 每行一个 JSON 结果。
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(-1); $task.Result }
$langs = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
$engines = @{}
function Eng([string]$tag) {
  if ($engines.ContainsKey($tag)) { return $engines[$tag] }
  $e = $null
  if ($tag -eq 'profile') { $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  else { $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language($tag))) }
  $engines[$tag] = $e; return $e
}
function Pick([string]$pref) {
  if ($pref -and $pref -ne 'auto') { $m = $langs | Where-Object { $_ -like "$pref*" } | Select-Object -First 1; if ($m) { return $m } }
  foreach ($p in @('zh-Hans', 'zh-CN', 'zh')) { $m = $langs | Where-Object { $_ -like "$p*" } | Select-Object -First 1; if ($m) { return $m } }
  foreach ($p in @('en')) { $m = $langs | Where-Object { $_ -like "$p*" } | Select-Object -First 1; if ($m) { return $m } }
  if ($langs.Count) { return $langs[0] }
  return 'profile'
}
function Run($bmp, [string]$tag) {
  $e = Eng $tag; if (-not $e) { return $null }
  $r = Await ($e.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($l in $r.Lines) {
    $ws = @(); foreach ($w in $l.Words) { $b = $w.BoundingRect; $ws += , @($w.Text, [math]::Round($b.X, 1), [math]::Round($b.Y, 1), [math]::Round($b.Width, 1), [math]::Round($b.Height, 1)) }
    $lines += , @{ t = $l.Text; w = $ws }
  }
  return @{ lang = $e.RecognizerLanguage.LanguageTag; angle = $r.TextAngle; lines = $lines }
}
[Console]::Out.WriteLine((ConvertTo-Json -Compress @{ ready = $true; langs = $langs; max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension }))
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $id = 0
  try {
    $q = ConvertFrom-Json $line; $id = $q.id
    if ($q.quit) { break }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $f = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$q.path)) ([Windows.Storage.StorageFile])
    $s = Await ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
      $d = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bmp = Await ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $tag = Pick ([string]$q.lang)
      $res = Run $bmp $tag
      if (-not $res) { throw 'EOCRLANG' }
      # 中文引擎没认出任何中文、而系统也装了英文 OCR:换英文引擎再认一次(英文单词间距更准)
      $txt = ($res.lines | ForEach-Object { $_.t }) -join ''
      if ($txt -and $txt -notmatch '[\u3400-\u9fff]' -and $tag -like 'zh*') {
        $en = $langs | Where-Object { $_ -like 'en*' } | Select-Object -First 1
        if ($en) { $r2 = Run $bmp $en; if ($r2 -and $r2.lines.Count) { $res = $r2 } }
      }
      $bmp.Dispose()
    } finally { $s.Dispose() }
    $res.id = $id; $res.ok = $true; $res.ms = $sw.ElapsedMilliseconds; $res.w = $d.PixelWidth; $res.h = $d.PixelHeight
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 6 $res))
  } catch {
    [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ id = $id; ok = $false; error = [string]$_.Exception.Message; langs = $langs }))
  }
}
