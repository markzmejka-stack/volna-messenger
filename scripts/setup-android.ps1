$ErrorActionPreference = 'Stop'
$tools = 'C:\Users\Administrator\android-tools'
$sdk = 'C:\Users\Administrator\android-sdk'
$jdkRoot = 'C:\Users\Administrator\jdk17'

if (-not (Test-Path "$sdk\cmdline-tools\latest\bin\sdkmanager.bat")) {
  New-Item -ItemType Directory -Force "$sdk\cmdline-tools" | Out-Null
  Expand-Archive -Path "$tools\cmdline-tools.zip" -DestinationPath "$sdk\cmdline-tools-extract" -Force
  Move-Item "$sdk\cmdline-tools-extract\cmdline-tools" "$sdk\cmdline-tools\latest"
  Remove-Item "$sdk\cmdline-tools-extract" -Recurse -Force
  Write-Host "cmdline-tools extracted"
}

if (-not (Test-Path $jdkRoot)) {
  Expand-Archive -Path "$tools\jdk17.zip" -DestinationPath "$tools\jdk-extract" -Force
  $inner = Get-ChildItem "$tools\jdk-extract" -Directory | Select-Object -First 1
  Move-Item $inner.FullName $jdkRoot
  Remove-Item "$tools\jdk-extract" -Recurse -Force
  Write-Host "JDK extracted to $jdkRoot"
}

$env:JAVA_HOME = $jdkRoot
$env:PATH = "$jdkRoot\bin;$env:PATH"
& "$jdkRoot\bin\java.exe" -version

$sdkmanager = "$sdk\cmdline-tools\latest\bin\sdkmanager.bat"
$pkgs = @('platform-tools', 'platforms;android-34', 'build-tools;34.0.0')
$answers = (1..40 | ForEach-Object { 'y' }) -join "`n"
$answers | & $sdkmanager "--sdk_root=$sdk" @pkgs
Write-Host "sdkmanager exit: $LASTEXITCODE"
Get-ChildItem $sdk | Select-Object Name
