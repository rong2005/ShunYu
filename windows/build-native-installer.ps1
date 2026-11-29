$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$makensis = Get-ChildItem "$env:LOCALAPPDATA\electron-builder\Cache\nsis" -Recurse -Filter "makensis.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName

if (-not (Test-Path $csc)) { throw "未找到 .NET Framework 4.8 csc.exe" }
if (-not $makensis) { throw "未找到 makensis.exe" }

$nativeOut = Join-Path $root "dist\native"
New-Item -ItemType Directory -Force -Path $nativeOut | Out-Null

Write-Host "[1/2] 编译超轻量原生 C# LanDrop.exe ..."
& $csc /nologo /nowarn:4014 /target:winexe /optimize+ /platform:anycpu `
  /win32icon:"$root\build\icon.ico" `
  /out:"$nativeOut\LanDrop.exe" `
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Net.Http.dll /r:System.Web.Extensions.dll `
  "$root\native\*.cs"

if ($LASTEXITCODE -ne 0) { throw "csc 编译失败" }

$exeSize = [math]::Round((Get-Item "$nativeOut\LanDrop.exe").Length / 1KB, 1)
Write-Host "    -> LanDrop.exe 编译完成: $exeSize KB"

Write-Host "[2/2] 使用 NSIS LZMA 打包安装程序 ..."
& $makensis /INPUTCHARSET UTF8 /V2 "$root\installer\landrop.nsi"
if ($LASTEXITCODE -ne 0) { throw "NSIS 打包失败" }

$setupPath = Join-Path $root "dist\LanDrop-Setup-3.0.0.exe"
$setupSize = [math]::Round((Get-Item $setupPath).Length / 1KB, 1)
Write-Host "[完成] 安装包已生成: $setupPath ($setupSize KB)"
