# 只在 GitHub Windows runner 的临时目录里试装，不调用 AI、不碰用户的记录。
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:RUNNER_TEMP 'clawchat-tauri-smoke'
$install = Join-Path $base 'app'
$data = Join-Path $base 'data'
New-Item -ItemType Directory -Force -Path $base, $data, 'ci-evidence' | Out-Null
$version = (Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$installer = Get-Item -LiteralPath "src-tauri/target/release/bundle/nsis/ClawChat_${version}_x64-setup.exe" -ErrorAction Stop
$setup = Start-Process -FilePath $installer.FullName -ArgumentList @('/S', "/D=$install") -PassThru -Wait
if ($setup.ExitCode -ne 0) { throw "安装失败：$($setup.ExitCode)" }
$exe = Get-ChildItem $install -Filter 'clawchat.exe' -Recurse | Select-Object -First 1
if (-not $exe) { throw '安装后找不到程序' }
$env:CLAWCHAT_HOME = $data
# 不指定源码和 Node，验证用户实际拿到的安装包。
Remove-Item Env:CLAWCHAT_TAURI_ROOT, Env:CLAWCHAT_TAURI_NODE -ErrorAction SilentlyContinue
foreach ($file in @('node.exe', 'git/cmd/git.exe', 'program.bundle', 'program.commit')) {
    if (-not (Test-Path -LiteralPath (Join-Path $exe.Directory.FullName "runtime/$file"))) { throw "安装包缺少 $file" }
}
# 只在本 CI 子进程开启调试端口，用真实 WebView2 核对 IPC、通知和加载。
# GitHub Windows runner 以管理员提权运行，WebView2 会忽略环境变量和 HKCU 策略，
# 因此同时写入临时 HKLM 策略并在 finally 中清理，不在正式安装包里留任何调试开关。
$wv2Policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9944'
New-Item -Path $wv2Policy -Force | Out-Null
New-ItemProperty -Path $wv2Policy -Name $exe.Name -Value '--remote-debugging-port=9944' -PropertyType String -Force | Out-Null
$app = $null
try {
    $oldPath = $env:Path
    try {
        $env:Path = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
        $app = Start-Process -FilePath $exe.FullName -WorkingDirectory $exe.Directory.FullName -PassThru
    } finally { $env:Path = $oldPath }
    $env:TAURI_SMOKE_PID = "$($app.Id)"
    $env:TAURI_SMOKE_EXE = $exe.FullName
    node ci/native-smoke.cjs
    if ($LASTEXITCODE -ne 0) { throw 'Windows 原生冒烟测试失败' }
} finally {
    Remove-ItemProperty -Path $wv2Policy -Name $exe.Name -ErrorAction SilentlyContinue
    foreach ($f in @('server.log','tauri-shell.log','update.log')) {
        $src = Join-Path $data $f
        if (Test-Path $src) { Copy-Item $src (Join-Path 'ci-evidence' $f) -Force }
    }
    if ($app) {
        $app.Refresh()
        if (-not $app.HasExited) {
            try {
                $info = Invoke-RestMethod -Uri 'http://127.0.0.1:7317/api/app' -TimeoutSec 2
                if ($info.dataDir -and [string]::Equals([IO.Path]::GetFullPath($info.dataDir), [IO.Path]::GetFullPath($data), [StringComparison]::OrdinalIgnoreCase)) {
                    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:7317/api/app/quit' -Headers @{ 'X-ClawChat' = '1' } -TimeoutSec 2 | Out-Null
                }
            } catch {}
            if (-not $app.WaitForExit(15000)) { Stop-Process -Id $app.Id -Force }
        }
    }
}
