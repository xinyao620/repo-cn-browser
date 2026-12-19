# 仓库中文翻译浏览器

> 给看不懂英文、又被国内网络卡住的人用的 GitHub 浏览器。只打开 GitHub，页面英文自动翻成中文，下载走加速代理。

![主界面](screenshots/改名后首页.png)

## 这是什么

一个基于 Electron 的小浏览器，只做一件事：**让你能顺畅地看懂 GitHub、把上面的软件下载下来**。

- 只允许访问 GitHub，点其他链接会交给系统浏览器，不会乱跑
- 页面上的英文（标题、按钮、说明）自动翻成中文，代码区保持原样
- 国内直连 GitHub 经常卡死，软件会自动把 `github.com` 指到一条实测能通的线路
- 下软件时自动走 `gh-proxy` 加速，并可交给 [Motrix](https://motrix.app/) 多线程下载
- 网页彻底打不开时（线路整体被阻断），可以切到「免墙浏览」：不加载网页，直接读 GitHub 接口，照样搜项目、看中文说明、下安装包

## 界面

翻译后的首页：

![首页](screenshots/首页.png)

搜索页：

![搜索页](screenshots/搜索页.png)

仓库页（代码不翻译）：

![仓库页](screenshots/仓库页.png)

下载交给 Motrix：

![交给 Motrix 下载](screenshots/交给Motrix下载.png)

帮助面板（网络测速、下载助手、加速开关）：

![帮助面板](screenshots/下载加速.png)

网页被封锁时用的「免墙浏览」：

![免墙浏览](screenshots/免墙_正式版.png)

![免墙浏览详情](screenshots/免墙详情.png)

## 用现成的

Windows 上双击 `仓库中文翻译浏览器.exe` 即可，免安装。

1. 地址栏输入 `用户名/仓库名`（如 `torvalds/linux`）直接打开仓库；输入关键词回车则在 GitHub 上搜索
2. 右上角「中文 / EN」可以在译文和原文之间切换
3. 点「?」里面有线路测速、Motrix 开关、下载加速开关
4. 快捷键：`Ctrl+L` 地址栏 · `F5` 刷新 · `Alt+←` 后退 · `Ctrl+=` 放大 · `Ctrl+-` 缩小

## 从源码跑

```bash
npm install --registry=https://registry.npmmirror.com
npm start
```

打包成独立目录（Windows）：

```powershell
pwsh -NoProfile -File build.ps1
```

产物在 `dist/仓库中文翻译浏览器/`，可整个目录拷走直接运行。

## 它是怎么做到的

| 环节 | 做法 |
| --- | --- |
| 外壳 | Electron 33，无边框主窗口 + 上下两个 `WebContentsView`（工具栏 56px / 页面） |
| 翻译 | 先用本地词典（`src/dict.js`，455 条精确 + 25 条规则）命中常见界面词，剩下的批量送必应翻译（在隐藏窗口里取 key/token，同源调用其网页接口），再用 `MutationObserver` 把 React 水合回滚的内容重新译回中文 |
| 不误翻 | 仓库名、分支名、文件名、代码块、提交哈希全部跳过，只翻自然语言 |
| 网络 | 启动时把 `github.com` 映射到实测能通的 IP（`host-resolver-rules`），关闭 QUIC、开启 TCP Fast Open；连续失败会自动换下一条线路并重启 |
| 下载加速 | 在导航阶段截获 `github.com/.../releases/download/...`，把地址拼到 `https://gh-proxy.com/` 后面，再交给下载器 |
| 下载器 | 读取 Motrix 的本地配置拿到 RPC 密钥，通过 `aria2` JSON-RPC 添加任务；Motrix 没开时自动回落到浏览器自带下载 |
| 免墙模式 | 网页整体不可达时，改用 `api.github.com`（通常仍可访问）取仓库信息、README、Release 列表，界面自己渲染并翻译 |

## 已知限制

- 翻译依赖必应网页版接口，微软改接口就可能失效，届时需要调整 `main.js` 里的取 token 逻辑
- 加速代理是第三方公益服务，它能记录你下载了哪个文件；只用于公开安装包，不涉及账号
- 免墙模式只能浏览和下载，不能登录、点星、提交代码
- 目前只在 Windows 10/11 上测过

## 免责声明

- 本项目是个人作品，**与 GitHub、微软、Motrix 均无关联**，也未获得其背书
- 「GitHub」是其所有者的商标，本项目名称与图标均未使用该商标，仅作说明用途
- 翻译功能通过必应网页版接口实现，仅供个人学习使用；如需商用请改用官方翻译 API
- 请遵守你所在地区的法律法规与各服务的用户协议

## 协议

[MIT](LICENSE)
