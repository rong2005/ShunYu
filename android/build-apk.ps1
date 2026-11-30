$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sdkRoot = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "$env:LOCALAPPDATA\Android\Sdk" }
$javaHome = if ($env:JAVA_HOME) { $env:JAVA_HOME } else { "C:\Program Files\Microsoft\jdk-17.0.20.101-hotspot" }

$androidJar = "$sdkRoot\platforms\android-34\android.jar"
$btDir = "$sdkRoot\build-tools\34.0.0"
$aapt2 = "$btDir\aapt2.exe"
$d8 = "$btDir\d8.bat"
$zipalign = "$btDir\zipalign.exe"
$apksigner = "$btDir\apksigner.bat"
$javac = "$javaHome\bin\javac.exe"
$jarExe = "$javaHome\bin\jar.exe"
$keytool = "$javaHome\bin\keytool.exe"

foreach ($req in @($androidJar, $aapt2, $d8, $zipalign, $apksigner, $javac)) {
  if (!(Test-Path $req)) { throw "Missing required build tool: $req" }
}

$env:JAVA_HOME = $javaHome
$appMain = "$root\app\src\main"
$zxingJar = "$root\app\libs\zxing-core-3.5.3.jar"
if (!(Test-Path $zxingJar)) {
  New-Item -ItemType Directory -Force -Path "$root\app\libs" | Out-Null
  Write-Host "[0/6] Downloading zxing-core-3.5.3.jar..."
  & curl.exe -fL "https://repo1.maven.org/maven2/com/google/zxing/core/3.5.3/core-3.5.3.jar" -o $zxingJar
  if ($LASTEXITCODE -ne 0) {
    & curl.exe -fL "https://maven.aliyun.com/repository/public/com/google/zxing/core/3.5.3/core-3.5.3.jar" -o $zxingJar
  }
}
$buildDir = "$root\build\manual"
$distDir = "$root\dist"
if (Test-Path $buildDir) { Remove-Item $buildDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$buildDir\res_flat", "$buildDir\gen", "$buildDir\classes", "$buildDir\dex", $distDir | Out-Null

Write-Host "[1/6] Compiling Android resources (aapt2 compile)..."
& $aapt2 compile --dir "$appMain\res" -o "$buildDir\res_flat\resources.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

Write-Host "[2/6] Linking resources & generating R.java (aapt2 link)..."
& $aapt2 link `
  -I $androidJar `
  --manifest "$appMain\AndroidManifest.xml" `
  --java "$buildDir\gen" `
  --min-sdk-version 24 `
  --target-sdk-version 34 `
  --version-code 3000001 `
  --version-name "3.0.1" `
  -o "$buildDir\unaligned.apk" `
  "$buildDir\res_flat\resources.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[3/6] Compiling Java sources (javac)..."
$javaFiles = @(Get-ChildItem "$appMain\java" -Recurse -Filter "*.java" | Select-Object -ExpandProperty FullName) +
             @(Get-ChildItem "$buildDir\gen" -Recurse -Filter "*.java" | Select-Object -ExpandProperty FullName)
& $javac `
  -encoding UTF-8 `
  -source 11 -target 11 `
  -classpath "$androidJar;$zxingJar" `
  -d "$buildDir\classes" `
  @javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac compilation failed" }

Write-Host "[4/6] Converting bytecode to DEX (d8 --release)..."
$classFiles = Get-ChildItem "$buildDir\classes" -Recurse -Filter "*.class" | Select-Object -ExpandProperty FullName
# Pack our classes into a single jar so d8 handles long paths cleanly
Push-Location "$buildDir\classes"
& $jarExe cf "$buildDir\app-classes.jar" .
Pop-Location
& $d8 --release --min-api 24 --lib $androidJar --output "$buildDir\dex" "$buildDir\app-classes.jar" $zxingJar
if ($LASTEXITCODE -ne 0) { throw "d8 dexing failed" }

Write-Host "[5/6] Packaging & zipaligning APK..."
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$apkZip = [System.IO.Compression.ZipFile]::Open("$buildDir\unaligned.apk", [System.IO.Compression.ZipArchiveMode]::Update)
foreach ($dex in (Get-ChildItem "$buildDir\dex" -Filter "*.dex")) {
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($apkZip, $dex.FullName, $dex.Name, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
}
$apkZip.Dispose()

& $zipalign -f -p 4 "$buildDir\unaligned.apk" "$buildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] Signing & verifying Release APK (apksigner)..."
$ksDir = "$env:USERPROFILE\.android"
New-Item -ItemType Directory -Force -Path $ksDir | Out-Null
$ksPath = "$ksDir\shunyu_release.jks"
$ksPass = "ShunYu@2026Release"
if (!(Test-Path $ksPath)) {
  & $keytool -genkeypair `
    -v -keystore $ksPath `
    -storetype PKCS12 `
    -alias "shunyu" `
    -keyalg RSA -keysize 2048 -validity 9125 `
    -storepass $ksPass -keypass $ksPass `
    -dname "CN=ShunYu, OU=Personal, O=rong2005, L=Shenzhen, ST=Guangdong, C=CN"
  if ($LASTEXITCODE -ne 0) { throw "keytool failed" }
}

$finalApk = "$distDir\ShunYu-Android-3.0.1.apk"
& $apksigner sign `
  --ks $ksPath `
  --ks-key-alias "shunyu" `
  --ks-pass "pass:$ksPass" `
  --key-pass "pass:$ksPass" `
  --v1-signing-enabled true `
  --v2-signing-enabled true `
  --v3-signing-enabled true `
  --out $finalApk `
  "$buildDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "apksigner sign failed" }

& $apksigner verify --verbose $finalApk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

$apkKB = [math]::Round((Get-Item $finalApk).Length / 1KB, 1)
Write-Host ""
Write-Host "=== BUILD SUCCESS: $finalApk ($apkKB KB) ==="
