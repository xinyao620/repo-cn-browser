# 打包脚本：生成可直接双击运行的独立程序
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path $root "dist\仓库中文翻译浏览器"

if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force -Path $out | Out-Null

# 1. 复制 Electron 运行时
Copy-Item (Join-Path $root "node_modules\electron\dist\*") $out -Recurse -Force
Rename-Item (Join-Path $out "electron.exe") "仓库中文翻译浏览器.exe"
Remove-Item (Join-Path $out "resources\default_app.asar") -Force -ErrorAction SilentlyContinue

# 2. 放应用代码
$app = Join-Path $out "resources\app"
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item (Join-Path $root "main.js") $app -Force
Copy-Item (Join-Path $root "page-preload.js") $app -Force
Copy-Item (Join-Path $root "toolbar-preload.js") $app -Force
Copy-Item (Join-Path $root "api-preload.js") $app -Force
Copy-Item (Join-Path $root "package.json") $app -Force
Copy-Item (Join-Path $root "src") $app -Recurse -Force
Copy-Item (Join-Path $root "ui") $app -Recurse -Force
Copy-Item (Join-Path $root "assets") $app -Recurse -Force

# 3. 说明文件
@"
仓库中文翻译浏览器
=================

双击「仓库中文翻译浏览器.exe」即可使用，无需安装。

· 这个浏览器只能打开 GitHub 网站，其他链接会自动用系统浏览器打开。
· 页面英文会自动翻译成中文，右上角「中文 / EN」按钮可以切回原文。
· 地址栏输入  用户名/仓库名  （例如 torvalds/linux）可直接打开仓库；
  输入关键词回车，会在 GitHub 上搜索项目。
· 代码区域保持原样，不会被翻译。
· 快捷键：Ctrl+L 地址栏 · F5 刷新 · Alt+← 后退 · Ctrl+= 放大 · Ctrl+- 缩小


下载交给 Motrix（下软件专用）
-----------------------------
前提：电脑上开着 Motrix（开始菜单里打开，最小化也可以）。

1. 页面上点软件的下载按钮，下载会自动进 Motrix，不再由浏览器慢慢下。
2. 或者在任意下载链接上点鼠标右键，选「用 Motrix 下载」（加速），
   想从原始地址下就选「用 Motrix 下载（原始地址）」。
3. 文件保存位置就是 Motrix 里设置的目录（默认 D:\360Downloads）。

开关在右上角「?」按钮打开的使用说明窗口底部：
  「下载助手（Motrix）」可以勾选开启/关闭，也可以点「测试连接」看是否连上。
  Motrix 没打开时，下载会自动改由浏览器自己完成，不会卡住。


下载加速（gh-proxy）
--------------------
国内直连 GitHub 下安装包很慢（实测同一个文件 37KB/s），软件默认把下载地址拼到
https://gh-proxy.com/ 前面，由国内中转节点代取，实测能到 800KB/s～1MB/s，快二十倍。
只对 GitHub 的安装包/源码包生效，网页浏览不变；不需要登录，也不涉及账号。
开关同样在「?」窗口里：「Release 下载走 gh-proxy 加速」，想关掉直接取消勾选。

说明：这个浏览器是自己写的，没有扩展商店，所以 Motrix 是直接内置进来的，
不需要去装什么插件，也不用手填密钥（会自动读取 Motrix 的配置）。


网络加速
--------
软件启动时已经把 github.com 指到一条能通的线路（默认新加坡①，实测最快）。
如果哪天又变慢：点右上角「?」→「测速并选最快」，选一条延迟低的线路，
程序会自动重启一次，之后就一直用这条线路。


网页彻底打不开时：免墙浏览
--------------------------
有时候整条网络把 github.com 的网页封住了（换了线路也打不开，重试也没用）。
这种时候点右上角的「天线」小图标，或者点提示页上的「打开免墙浏览」按钮：

  这个窗口不打开网页，而是直接读 GitHub 的官方接口，所以网页被封也能用：
  · 搜索框输入关键词（中文英文都行，英文更准），回车就能搜项目
  · 点开项目看中文简介、中文说明文档
  · 安装包照样能下，自动走加速代理 + Motrix

限制：免墙模式只能看和下载，不能登录账号、不能点星、不能提交代码。

启动时软件会自动探一下线路，如果发现完全不通，会直接把这个窗口打开。


目录说明：
  仓库中文翻译浏览器.exe   主程序
  resources\app          程序代码（修改后重启生效）
  data 保存在 %APPDATA%\repo-cn-browser
"@ | Out-File -Encoding utf8 (Join-Path $out "使用说明.txt")

# 4. 清理体积
Remove-Item (Join-Path $out "LICENSE") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $out "LICENSES.chromium.html") -Force -ErrorAction SilentlyContinue

$size = [Math]::Round(((Get-ChildItem $out -Recurse | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
"打包完成：$out"
"体积：$size MB"

