param([Parameter(Mandatory=$true)][string]$OutputDirectory,
      [ValidateSet('anycpu','x86','x64')][string]$Platform='anycpu',
      [switch]$TestBuild)
$ErrorActionPreference='Stop'
$destination=[IO.Path]::GetFullPath($OutputDirectory)
[IO.Directory]::CreateDirectory($destination) | Out-Null
$version='1.0.4370.26'
$package=Join-Path $env:TEMP "lm-webview2-$version.zip"
if (!(Test-Path -LiteralPath $package)) {
    Invoke-WebRequest -UseBasicParsing "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg" -OutFile $package
}
if ((Get-FileHash -LiteralPath $package).Hash -ne '1C0DACAC84B70109B3FD42F90C53A0BA942ABC3A87590D7A4E0CCD86E4A06CF4') {
    throw 'Unexpected SDK package digest'
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$stage=Join-Path $env:TEMP ('LabelModBuild-'+[guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stage)
$files=@{
    'Microsoft.Web.WebView2.Core.dll'='lib/net462/Microsoft.Web.WebView2.Core.dll'
    'Microsoft.Web.WebView2.WinForms.dll'='lib/net462/Microsoft.Web.WebView2.WinForms.dll'
    'x64'='runtimes/win-x64/native/WebView2Loader.dll'
    'x86'='runtimes/win-x86/native/WebView2Loader.dll'
    'license'='LICENSE.txt'
}
try {
    $archive=[IO.Compression.ZipFile]::OpenRead($package)
    try {
        $resources=foreach($name in $files.Keys) {
            $entry=$archive.GetEntry($files[$name])
            $file=Join-Path $stage $name
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$file)
            "/resource:$file,$name"
        }
    } finally { $archive.Dispose() }
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe'
    $sources=@((Join-Path $PSScriptRoot 'Launcher.cs'),(Join-Path $PSScriptRoot 'ReceiptStation.cs'))
    $target=@('/target:winexe',"/out:$destination/LabelModPrint.exe")
    if ($TestBuild) {
        $sources+=Join-Path $PSScriptRoot 'StationTests.cs'
        $target=@('/target:exe','/main:StationTests','/define:STATION_TEST',"/out:$destination/StationTests.exe")
    }
    & $compiler /nologo /optimize+ "/platform:$Platform" /codepage:65001 @target @resources `
        /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:System.Net.Http.dll /r:System.Web.Extensions.dll `
        "/r:$stage/Microsoft.Web.WebView2.Core.dll" "/r:$stage/Microsoft.Web.WebView2.WinForms.dll" @sources
    if ($LASTEXITCODE -ne 0) {throw 'Windows print station build failed'}
} finally {
    foreach ($name in $files.Keys) {
        $file=Join-Path $stage $name
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    [IO.Directory]::Delete($stage)
}
