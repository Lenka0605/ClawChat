# 安装包携带固定提交、Node.js 和 MinGit。首启不访问 GitHub，也不修改系统 PATH。
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$runtime = (Resolve-Path 'runtime').Path
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((& $node -p "Number(process.versions.node.split('.')[0]) >= 22") -ne 'true') { throw '需要 Node.js 22+' }
Copy-Item -LiteralPath $node -Destination "$runtime/node.exe" -Force
Copy-Item -LiteralPath (Join-Path (Split-Path $node) 'LICENSE') -Destination "$runtime/node-LICENSE.txt" -Force

# 构建时取一次官方头像。校验后编进窗口，用户断网时也能用，不写入用户的图标目录。
$avatar = Join-Path ([IO.Path]::GetTempPath()) ("clawchat-gpt-" + [guid]::NewGuid() + ".png")
try {
    Invoke-WebRequest 'https://avatars.githubusercontent.com/u/14957082?s=256' -OutFile $avatar -TimeoutSec 25 -MaximumRetryCount 2
    if ((Get-FileHash $avatar -Algorithm SHA256).Hash -ne 'a4c36896a019505b19414a21f1c2faa1cbfad20af7df81ad09769040d395a9a5') { throw 'ChatGPT 头像校验失败，请核对官方图标是否更换' }
    [IO.File]::WriteAllText((Join-Path $PWD 'gpt-avatar.b64'), [Convert]::ToBase64String([IO.File]::ReadAllBytes($avatar)), [Text.Encoding]::ASCII)
} finally {
    Remove-Item -LiteralPath $avatar -ErrorAction SilentlyContinue
}

# 保留发行包里的许可文件。来源 https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2
$zip = Join-Path ([IO.Path]::GetTempPath()) ("clawchat-mingit-" + [guid]::NewGuid() + ".zip")
try {
    Invoke-WebRequest 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip' -OutFile $zip
    if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28') { throw 'MinGit 校验失败' }
    Expand-Archive -LiteralPath $zip -DestinationPath "$runtime/git" -Force
} finally {
    Remove-Item -LiteralPath $zip -ErrorAction SilentlyContinue
}
& "$runtime/git/cmd/git.exe" --version
if ($LASTEXITCODE -ne 0) { throw '内置 Git 无法启动' }
if ((git rev-parse --is-shallow-repository) -ne 'false') { throw '打包需要完整 Git 历史' }
$head = git rev-parse HEAD
if ($head -notmatch '^[a-f0-9]{40}$') { throw '无法读取提交编号' }
git bundle create "$runtime/program.bundle" HEAD
if ($LASTEXITCODE -ne 0) { throw '生成离线程序包失败' }
[IO.File]::WriteAllText("$runtime/program.commit", $head, [Text.UTF8Encoding]::new($false))
Write-Host "已打包主程序 $head"
