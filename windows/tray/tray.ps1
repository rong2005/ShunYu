param(
  [string]$Url = "http://127.0.0.1:45889",
  [int]$ServerPid = 0
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$iconBitmap = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($iconBitmap)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(10, 89, 247))
$g.FillEllipse($brush, 1, 1, 30, 30)
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White, 3)
$pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$g.DrawLine($pen, 16, 23, 16, 9)
$g.DrawLine($pen, 10, 15, 16, 9)
$g.DrawLine($pen, 22, 15, 16, 9)
$g.Dispose()

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = [System.Drawing.Icon]::FromHandle($iconBitmap.GetHicon())
$tray.Text = "LanDrop 局传 - 正在运行"
$tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$openItem = $menu.Items.Add("打开 LanDrop 主界面")
$openItem.Add_Click({
  $edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
  if (Test-Path $edge) {
    Start-Process $edge -ArgumentList "--app=$Url", "--window-size=1180,780"
  } else {
    Start-Process $Url
  }
})

$folderItem = $menu.Items.Add("打开接收文件夹")
$folderItem.Add_Click({
  $dir = Join-Path $env:USERPROFILE "Downloads\LanDrop"
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  Start-Process explorer.exe $dir
})

$menu.Items.Add("-") | Out-Null

$exitItem = $menu.Items.Add("退出 LanDrop")
$exitItem.Add_Click({
  $tray.Visible = $false
  $tray.Dispose()
  if ($ServerPid -gt 0) {
    Stop-Process -Id $ServerPid -Force -ErrorAction SilentlyContinue
  }
  [System.Windows.Forms.Application]::Exit()
})

$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({
  $openItem.PerformClick()
})

# Monitor server process and exit tray automatically if server stops
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
  if ($ServerPid -gt 0) {
    $proc = Get-Process -Id $ServerPid -ErrorAction SilentlyContinue
    if (-not $proc) {
      $timer.Stop()
      $tray.Visible = $false
      $tray.Dispose()
      [System.Windows.Forms.Application]::Exit()
    }
  }
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
