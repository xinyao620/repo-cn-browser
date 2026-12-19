// 仓库中文翻译浏览器 - 主进程
const { app, BrowserWindow, WebContentsView, ipcMain, shell, Menu, clipboard } = require('electron')
const path = require('path')
const fs = require('fs')

const ROOT = __dirname
const TOOLBAR_H = 56
const HOME_URL = 'https://github.com/'
const ALLOW_ROOTS = ['github.com']

/* 用户数据目录：沿用原来的（改名后不丢设置）。
   老版本目录名是 github-cn-browser，这里显式指定，并在首次运行时把旧配置搬过来。 */
const DATA_DIR = path.join(app.getPath('appData'), 'repo-cn-browser')
const LEGACY_DIR = path.join(app.getPath('appData'), 'github-cn-browser')
try {
  app.setPath('userData', DATA_DIR)
  if (!fs.existsSync(path.join(DATA_DIR, 'settings.json')) && fs.existsSync(path.join(LEGACY_DIR, 'settings.json'))) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.copyFileSync(path.join(LEGACY_DIR, 'settings.json'), path.join(DATA_DIR, 'settings.json'))
  }
} catch (e) { }

/* GitHub 的文件下载会被转到这些域名（安装包、压缩包、LFS 大文件都在这里）。
   它们必须放行，否则点击下载会被当成「外部链接」甩给系统浏览器，下载就跟 Motrix 无关了。 */
const DOWNLOAD_HOSTS = [
  'release-assets.githubusercontent.com',   // Release 安装包
  'objects.githubusercontent.com',          // 打包产物
  'github-releases.githubusercontent.com',
  'raw.githubusercontent.com',
  'media.githubusercontent.com',            // LFS 大文件
  'codeload.github.com',
  'github-registry-files.githubusercontent.com'
]

function isDownloadHost(url) {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return DOWNLOAD_HOSTS.some(r => h === r || h.endsWith('.' + r))
  } catch (e) { return false }
}

let settings = { translate: true, zoom: 1, firstRun: true, motrix: true, ghProxy: true }
function settingsPath() { return path.join(app.getPath('userData'), 'settings.json') }
function loadSettings() {
  try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))) } catch (e) { }
}
function saveSettings() { try { fs.writeFileSync(settingsPath(), JSON.stringify(settings)) } catch (e) { } }

/* ---------------- 网络加速 ----------------
   国内访问 GitHub 慢，多数时候不是带宽问题，而是 github.com 被解析到一个连不通的地址。
   这里内置一组 GitHub 官方节点，启动时把 github.com 直接指到选定的那条，再关掉在国内经常被限速的 QUIC。 */
const GH_LINES = [
  { id: 'sg1', name: '新加坡 ①', ip: '20.207.73.82' },
  { id: 'sg2', name: '新加坡 ②', ip: '20.233.83.145' },
  { id: 'sg3', name: '新加坡 ③', ip: '20.26.156.215' },
  { id: 'us1', name: '美国 ①', ip: '140.82.113.4' },
  { id: 'us2', name: '美国 ②', ip: '20.29.134.23' },
  { id: 'au1', name: '亚太', ip: '4.237.22.38' },
  { id: 'kr', name: '韩国', ip: '20.200.245.247' },
  { id: 'hk', name: '香港', ip: '20.205.243.166' }
]
const DEFAULT_LINE = 'sg1'

function currentLine() {
  const id = settings.line || DEFAULT_LINE
  return GH_LINES.find(l => l.id === id) || GH_LINES[0]
}

function applyNetworkSwitches() {
  if (settings.accelerate === false) return
  const line = currentLine()
  try {
    app.commandLine.appendSwitch('host-resolver-rules', `MAP github.com ${line.ip}`)
    app.commandLine.appendSwitch('disable-quic')          // 国内 UDP 443 常被限速，走 TCP 更稳
    app.commandLine.appendSwitch('enable-tcp-fast-open')
    app.commandLine.appendSwitch('disk-cache-size', '536870912')  // 512MB 磁盘缓存，二次打开快很多
    if (settings.proxy) app.commandLine.appendSwitch('proxy-server', settings.proxy)
  } catch (e) { }
}

function nextLineId() {
  const cur = settings.line || DEFAULT_LINE
  const i = GH_LINES.findIndex(l => l.id === cur)
  return GH_LINES[(i + 1) % GH_LINES.length].id
}

function restartWithLine(lineId) {
  if (lineId) settings.line = lineId
  if (settings.accelerate === false) settings.accelerate = true
  saveSettings()
  try { app.relaunch(); app.exit(0) } catch (e) { }
}

/* ---------------- 下载助手：Motrix ----------------
   Motrix 自带 aria2 的 RPC 接口（默认 127.0.0.1:16800）。
   这里直接调它的接口把下载任务交过去，下载更快、支持断点续传。 */
const http = require('http')

function readMotrixConf() {
  let port = Number(settings.motrixPort) || 16800
  let secret = settings.motrixSecret || ''
  if (!secret) {
    try {
      const p = path.join(app.getPath('appData'), 'Motrix', 'settings.json')
      const raw = fs.readFileSync(p, 'utf8')
      const m1 = raw.match(/"rpcSecret"\s*:\s*"([^"]*)"/)
      const m2 = raw.match(/"rpcPort"\s*:\s*(\d+)/)
      if (m1 && m1[1]) secret = m1[1]
      if (m2 && m2[1] && !settings.motrixPort) port = Number(m2[1])
    } catch (e) { }
  }
  return { port, secret }
}

function motrixCall(method, params) {
  return new Promise(resolve => {
    const { port, secret } = readMotrixConf()
    const list = Array.isArray(params) ? params : []
    const full = secret ? ['token:' + secret, ...list] : list
    const body = JSON.stringify({ jsonrpc: '2.0', id: 'ghcn', method, params: full })
    let done = false
    const finish = v => { if (!done) { done = true; resolve(v) } }
    try {
      const req = http.request({
        host: '127.0.0.1', port, path: '/jsonrpc', method: 'POST', timeout: 6000,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, res => {
        let d = ''
        res.on('data', c => { d += c })
        res.on('end', () => {
          try { finish(JSON.parse(d)) } catch (e) { finish(null) }
        })
      })
      req.on('timeout', () => { try { req.destroy() } catch (e) { } finish(null) })
      req.on('error', () => finish(null))
      req.write(body)
      req.end()
    } catch (e) { finish(null) }
  })
}

let motrixState = { ok: false, at: 0, version: '' }

async function motrixCheck(force) {
  if (!force && Date.now() - motrixState.at < 20000) return motrixState
  const r = await motrixCall('aria2.getVersion', [])
  const v = r && r.result && r.result.version ? r.result.version : ''
  motrixState = { ok: !!v, at: Date.now(), version: v }
  return motrixState
}

async function motrixAdd(url, name) {
  const opts = {}
  if (name) opts.out = name
  const r = await motrixCall('aria2.addUri', [[url], opts])
  dbg('MTX addUri -> ' + String(JSON.stringify(r)).slice(0, 160))
  const ok = !!(r && r.result)
  if (!ok) motrixState = { ok: false, at: Date.now(), version: '' }
  return ok
}

function motrixAvailableSync() {
  return !!(settings.motrix && motrixState.ok)
}

/* ---------------- 下载加速：gh-proxy ----------------
   国内直连 GitHub 的 Release 很慢（同一文件实测 37KB/s），把原始地址拼在
   https://gh-proxy.com/ 后面走公共代理，实测能到 110KB/s 以上。
   只对 GitHub 的下载地址生效，普通网页链接不动。 */
const GH_PROXY = 'https://gh-proxy.com/'

function isGhDownloadUrl(url) {
  try {
    const u = new URL(url)
    if (u.hostname !== 'github.com') return false
    return /\/(releases\/download|releases\/latest\/download|archive|raw)\//i.test(u.pathname)
  } catch (e) { return false }
}

function proxied(url) {
  if (settings.ghProxy === false) return url
  if (!/^https?:\/\//i.test(url)) return url
  if (url.indexOf(GH_PROXY) === 0) return url
  if (!isGhDownloadUrl(url) && url.indexOf('codeload.github.com') < 0 && url.indexOf('raw.githubusercontent.com') < 0) return url
  return GH_PROXY + url
}

function guessFilename(url) {
  try {
    const u = new URL(url)
    const name = decodeURIComponent((u.pathname.split('/').pop() || ''))
    return /\.\w{2,5}$/.test(name) ? name : ''
  } catch (e) { return '' }
}

const recentSubmit = new Set()
function motrixAddOnce(url, name) {
  if (recentSubmit.has(url)) return Promise.resolve(true)
  recentSubmit.add(url)
  setTimeout(() => recentSubmit.delete(url), 8000)
  return motrixAdd(url, name)
}

// 下载一个 GitHub 文件：优先交给 Motrix，没有 Motrix 就用浏览器；默认走加速代理
function downloadGithubFile(ctx, wc, url, forceRaw) {
  const useProxy = !forceRaw && settings.ghProxy !== false
  const target = useProxy ? proxied(url) : url
  const name = guessFilename(url)
  const tag = useProxy && target !== url ? '（走加速代理）' : ''
  const fallback = () => { try { wc.downloadURL(target) } catch (e) { } }
  if (motrixAvailableSync()) {
    motrixAddOnce(target, name).then(ok => {
      if (ok) send(ctx, 'tb-toast', '已交给 Motrix 下载' + tag + (name ? '：' + name : ''))
      else { send(ctx, 'tb-toast', 'Motrix 没响应，改用浏览器下载'); fallback() }
    }).catch(() => { send(ctx, 'tb-toast', 'Motrix 没响应，改用浏览器下载'); fallback() })
  } else if (settings.motrix) {
    send(ctx, 'tb-toast', 'Motrix 没运行，这次用浏览器下载' + tag)
    fallback()
  } else {
    fallback()
  }
}

const windows = new Map()   // pageViewId -> ctx
const toolbars = new Map()  // toolbarViewId -> ctx

function isGithub(url) {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return ALLOW_ROOTS.some(r => h === r || h.endsWith('.' + r))
  } catch (e) { return false }
}

/* ---------------- 必应翻译服务 ---------------- */
let trWin = null
let trReadyAt = 0
let trKey = null
let trToken = null
let trIG = ''
let trIID = 'translator.5028'
let trLoading = null

function translatorPageReady() {
  return trWin && !trWin.webContents.isDestroyed() && trKey && (Date.now() - trReadyAt < 50 * 60 * 1000)
}

async function initTranslator() {
  if (trLoading) return trLoading
  trLoading = (async () => {
    try {
      if (trWin && !trWin.webContents.isDestroyed()) { try { trWin.webContents.stop() } catch (e) { } trWin.destroy() }
      trWin = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { contextIsolation: true, sandbox: true } })
      trWin.webContents.setAudioMuted(true)
      await trWin.loadURL('https://www.bing.com/translator')
      await new Promise(r => setTimeout(r, 2500))
      const info = await trWin.webContents.executeJavaScript(`(function(){
        try {
          var ab = window.params_AbusePreventionHelper;
          var g = window._G || {};
          return { key: ab ? ab[0] : null, token: ab ? ab[1] : null, ig: g.IG || '', iid: g.IID || 'translator.5028', host: location.host };
        } catch(e) { return { err: e.message }; }
      })()`)
      if (!info || !info.key) return { ok: false, reason: 'NO_TOKEN' }
      trKey = info.key; trToken = info.token; trIG = info.ig; trIID = info.iid; trReadyAt = Date.now()
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: e.message }
    } finally {
      trLoading = null
    }
  })()
  return trLoading
}

async function translateRaw(texts) {
  if (!translatorPageReady()) {
    const r = await initTranslator()
    if (!r.ok) return null
  }
  const js = `(async function(){
    var texts = ${JSON.stringify(texts)};
    var host = location.host.indexOf('bing.com') >= 0 ? location.host : 'cn.bing.com';
    var base = 'https://' + host + '/ttranslatev3?isVertical=1&IG=' + encodeURIComponent(${JSON.stringify(trIG)}) + '&IID=' + encodeURIComponent(${JSON.stringify(trIID)}) + '.1';
    var KEY = ${JSON.stringify(trKey)}, TOKEN = ${JSON.stringify(trToken)};
    async function one(t){
      try {
        var body = new URLSearchParams({ fromLang: 'en', text: t, to: 'zh-Hans', token: TOKEN, key: KEY });
        var r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body });
        if (!r.ok) return null;
        var j = await r.json();
        return (j && j[0] && j[0].translations && j[0].translations[0]) ? j[0].translations[0].text : null;
      } catch (e) { return null; }
    }
    var groups = [], cur = [], len = 0;
    for (var i = 0; i < texts.length; i++) {
      var t = texts[i];
      if (t.indexOf(String.fromCharCode(10)) >= 0) { groups.push([t]); continue; }
      if (cur.length && (len + t.length > 900 || cur.length >= 5)) { groups.push(cur); cur = []; len = 0; }
      cur.push(t); len += t.length + 1;
    }
    if (cur.length) groups.push(cur);
    var out = new Array(texts.length).fill(null);
    var map = [], k = 0;
    for (var g = 0; g < groups.length; g++) { map[g] = []; for (var x = 0; x < groups[g].length; x++) { map[g].push(k++); } }
    var NL = String.fromCharCode(10);
    async function doGroup(gi) {
      var g = groups[gi];
      if (g.length === 1) { out[map[gi][0]] = await one(g[0]); return; }
      var r = await one(g.join(NL));
      if (r) {
        var lines = r.split(NL).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
        if (lines.length === g.length) { for (var i = 0; i < g.length; i++) out[map[gi][i]] = lines[i]; return; }
      }
      for (var j = 0; j < g.length; j++) { out[map[gi][j]] = await one(g[j]); }
    }
    var idx = 0;
    async function worker() { while (idx < groups.length) { var my = idx++; try { await doGroup(my); } catch (e) { } } }
    var ws = []; for (var i = 0; i < 3; i++) ws.push(worker());
    await Promise.all(ws);
    return out;
  })()`
  try {
    const r = await trWin.webContents.executeJavaScript(js, true)
    return Array.isArray(r) ? r : null
  } catch (e) {
    dbg('translateRaw ERR ' + e.message)
    trKey = null
    return null
  }
}

const trCache = new Map()
let trQueue = []
let trRunning = false

function looksEnglish(s) { return /[A-Za-z]{2,}/.test(s) }

async function handleBatch(batch) {
  const texts = batch.map(b => b.text)
  let res = await translateRaw(texts)
  if (!res) {
    trKey = null
    await initTranslator()
    res = await translateRaw(texts)
  }
  for (let i = 0; i < batch.length; i++) {
    const zh = res && res[i]
    if (zh && zh.trim() && zh.trim() !== texts[i].trim()) {
      trCache.set(batch[i].text, zh)
      sendToPage(batch[i].ctx, 'page:translated', { items: [{ id: batch[i].id, zh: zh }] })
    } else {
      sendToPage(batch[i].ctx, 'page:translated', { items: [{ id: batch[i].id, zh: null }] })
    }
  }
  dbg('batch ' + batch.length + ' -> got ' + (res ? res.filter(Boolean).length : 0))
}

async function processQueue() {
  if (trRunning) return
  trRunning = true
  try {
    while (trQueue.length) {
      const b1 = trQueue.splice(0, 50)
      const b2 = trQueue.length ? trQueue.splice(0, 50) : null
      const jobs = [handleBatch(b1)]
      if (b2) jobs.push(handleBatch(b2))
      await Promise.all(jobs)
      await new Promise(r => setTimeout(r, 30))
    }
  } finally {
    trRunning = false
  }
}

/* ---------------- 窗口 ---------------- */
function send(ctx, channel, payload) {
  if (ctx && ctx.toolbarView && !ctx.toolbarView.webContents.isDestroyed()) {
    ctx.toolbarView.webContents.send(channel, payload)
  }
}

function sendToPage(ctx, channel, payload) {
  if (ctx && ctx.pageView && !ctx.pageView.webContents.isDestroyed()) {
    ctx.pageView.webContents.send(channel, payload)
  }
}

const DEBUG = !!process.env.GHCN_DEBUG
function dbg(msg) {
  if (!DEBUG) return
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'debug.log'), new Date().toISOString() + '  ' + msg + '\n') } catch (e) { }
}

function pushState(ctx) {
  if (!ctx || !ctx.pageView || ctx.pageView.webContents.isDestroyed()) return
  const wc = ctx.pageView.webContents
  send(ctx, 'tb-state', {
    url: wc.getURL(),
    title: wc.getTitle(),
    canBack: wc.navigationHistory.canGoBack(),
    canForward: wc.navigationHistory.canGoForward(),
    loading: ctx.loading === true,
    translate: settings.translate,
    maximized: ctx.win.isMaximized(),
    zoom: settings.zoom
  })
}

function createBrowserWindow(initialUrl) {
  const win = new BrowserWindow({
    width: 1320, height: 880, minWidth: 860, minHeight: 560,
    frame: false, show: false, backgroundColor: '#0d1117',
    title: '仓库中文翻译浏览器',
    icon: path.join(ROOT, 'assets', 'icon256.png'),
    webPreferences: { contextIsolation: true, sandbox: true }
  })

  const toolbarView = new WebContentsView({
    webPreferences: { preload: path.join(ROOT, 'toolbar-preload.js'), contextIsolation: true, sandbox: false }
  })
  const pageView = new WebContentsView({
    webPreferences: {
      preload: path.join(ROOT, 'page-preload.js'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  const ctx = { win, toolbarView, pageView, loading: false }
  windows.set(pageView.webContents.id, ctx)
  toolbars.set(toolbarView.webContents.id, ctx)

  toolbarView.webContents.loadFile(path.join(ROOT, 'ui', 'toolbar.html'))
  pageView.webContents.loadURL(initialUrl || HOME_URL)

  win.contentView.addChildView(toolbarView)
  win.contentView.addChildView(pageView)

  const layout = () => {
    const [w, h] = win.getContentSize()
    toolbarView.setBounds({ x: 0, y: 0, width: w, height: TOOLBAR_H })
    pageView.setBounds({ x: 0, y: TOOLBAR_H, width: w, height: Math.max(1, h - TOOLBAR_H) })
  }
  layout()
  win.on('resize', layout)
  win.on('maximize', () => { layout(); pushState(ctx) })
  win.on('unmaximize', () => { layout(); pushState(ctx) })
  win.on('enter-full-screen', () => { setTimeout(layout, 60); })
  win.on('leave-full-screen', () => { setTimeout(layout, 60); })

  const wc = pageView.webContents

  // 加载超时兜底：网络卡住时页面会一直白屏，30 秒后给中文提示，避免用户干等
  let loadWatch = null
  const clearLoadWatch = () => { if (loadWatch) { clearTimeout(loadWatch); loadWatch = null } }
  const armLoadWatch = () => {
    clearLoadWatch()
    loadWatch = setTimeout(() => {
      loadWatch = null
      // 30 秒后仍在加载 = 页面基本卡死了，给中文提示，别让用户对着白屏干等
      dbg('loadwatch fire loading=' + ctx.loading)
      if (!ctx.loading) return
      let cur = ''
      try { cur = wc.getURL() } catch (e) { return }
      if (!/^https?:/i.test(cur)) return
      ctx.loading = false
      pushState(ctx)
      try { wc.loadFile(path.join(ROOT, 'ui', 'stuck.html'), { query: { url: cur } }) } catch (e) { }
    }, 30000)
  }

  wc.on('did-start-loading', () => { ctx.loading = true; pushState(ctx); armLoadWatch(); dbg('start-loading ' + (wc.getURL() || '')) })
  wc.on('did-stop-loading', () => {
    ctx.loading = false; pushState(ctx); clearLoadWatch(); dbg('stop-loading ' + (wc.getURL() || ''))
    // 有些“加载完成”其实是连接被重置，页面一片空白：这种情况也给中文提示
    setTimeout(() => {
      try {
        const cur = wc.getURL()
        if (!/^https?:/i.test(cur)) return
        wc.executeJavaScript('(document.body ? (document.body.innerText.trim().length + document.body.querySelectorAll("*").length) : 0)', true)
          .then(n => { if (n < 5) wc.loadFile(path.join(ROOT, 'ui', 'stuck.html'), { query: { url: cur } }) })
          .catch(() => { })
      } catch (e) { }
    }, 1500)
  })
  wc.on('did-navigate', () => pushState(ctx))
  wc.on('did-navigate-in-page', () => pushState(ctx))
  wc.on('page-title-updated', () => pushState(ctx))
  wc.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return
    if ((code === -101 || code === -105 || code === -7 || code === -118) && (ctx.retry = (ctx.retry || 0) + 1) <= 2) {
      setTimeout(() => { try { wc.loadURL(url || HOME_URL) } catch (err) { } }, 1200 * ctx.retry)
      return
    }
    // 重试也失败：多半是这条线路的 IP 已经失效了，自动换一条（2 分钟内只换一次，避免来回折腾）
    const nowTs = Date.now()
    const lastAuto = Number(settings.autoSwitchAt) || 0
    if (settings.accelerate !== false && nowTs - lastAuto > 120000) {
      settings.autoSwitchAt = nowTs
      settings.line = nextLineId()
      saveSettings()
      dbg('AUTO-SWITCH -> ' + settings.line)
      send(ctx, 'tb-toast', '这条线路连不通，正在自动换一条…')
      setTimeout(() => { try { app.relaunch(); app.exit(0) } catch (e) { } }, 900)
      return
    }
    const html = `<html><head><meta charset="utf-8"></head><body style="font-family:'Microsoft YaHei',sans-serif;background:#0d1117;color:#c9d1d9;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
      <div style="text-align:center"><h2>页面加载失败</h2><p style="color:#8b949e">${desc}（错误码 ${code}）</p>
      <p style="color:#8b949e;font-size:13px">${url || ''}</p>
      <p style="margin-top:20px;color:#8b949e;font-size:13px">网络到 GitHub 的线路不稳定，点右上角刷新按钮可以重试</p>
      <p style="margin-top:16px"><a href="${HOME_URL}" style="color:#58a6ff">返回 GitHub 首页</a></p></div></body></html>`
    try { wc.loadFile(path.join(ROOT, 'ui', 'stuck.html'), { query: { url: url || HOME_URL, msg: `${desc}（错误码 ${code}）` } }) } catch (err) { }
  })

  wc.on('did-finish-load', () => { ctx.retry = 0 })

  // 右键菜单：下载链接可以直接丢给 Motrix
  wc.on('context-menu', (e, params) => {
    const items = []
    const link = params.linkURL || ''
    if (/^https?:/i.test(link)) {
      const isGh = isGhDownloadUrl(link)
      items.push({
        label: isGh ? '用 Motrix 下载（加速）' : '用 Motrix 下载此链接',
        click: async () => {
          const target = isGh ? proxied(link) : link
          const ok = await motrixAddOnce(target, guessFilename(link))
          send(ctx, 'tb-toast', ok ? ('已交给 Motrix 下载' + (target !== link ? '（走加速代理）' : '')) : 'Motrix 没响应，请先打开 Motrix')
        }
      })
      if (isGh && settings.ghProxy !== false) {
        items.push({
          label: '用 Motrix 下载（原始地址）',
          click: async () => {
            const ok = await motrixAddOnce(link, guessFilename(link))
            send(ctx, 'tb-toast', ok ? '已交给 Motrix 下载（原始地址）' : 'Motrix 没响应，请先打开 Motrix')
          }
        })
      }
      items.push({ label: '复制链接地址', click: () => { try { clipboard.writeText(link) } catch (e) { } } })
      items.push({ type: 'separator' })
    }
    if (params.selectionText) items.push({ label: '复制', role: 'copy' })
    if (params.isEditable) items.push({ label: '粘贴', role: 'paste' })
    items.push({ label: '刷新', click: () => wc.reload() })
    try { Menu.buildFromTemplate(items).popup({ window: ctx.win }) } catch (e) { }
  })

  wc.on('will-navigate', (e, url) => {
    dbg('NAV ' + url)
    // 提示页上的「换一条线路」等按钮
    if (/^ghcn:\/\//i.test(url)) {
      e.preventDefault()
      const act = url.replace(/^ghcn:\/\//i, '').split('?')[0].replace(/\/$/, '')
      if (act === 'switch') restartWithLine(nextLineId())
      else if (act === 'api') openApiWindow()
      else if (act === 'disable') { settings.accelerate = false; saveSettings(); try { app.relaunch(); app.exit(0) } catch (err) { } }
      return
    }
    if (/^(file|data):/i.test(url)) return
    // GitHub 的 Release / 源码包：不打开页面，直接下载（默认走 gh-proxy 加速）
    if (isGhDownloadUrl(url)) {
      e.preventDefault()
      downloadGithubFile(ctx, wc, url)
      return
    }
    if (isDownloadHost(url)) return   // 下载域名放行，后面交给下载流程（可能再交给 Motrix）
    if (!isGithub(url)) {
      e.preventDefault()
      shell.openExternal(url)
      send(ctx, 'tb-toast', '该链接不属于 GitHub，已用系统默认浏览器打开')
    }
  })

  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (isDownloadHost(url)) {
      if (motrixAvailableSync()) {
        motrixAdd(url, '').then(ok => send(ctx, 'tb-toast', ok ? '已交给 Motrix 下载' : 'Motrix 没响应'))
        return { action: 'deny' }
      }
      return { action: 'allow' }
    }
    if (isGithub(url)) {
      if (disposition === 'new-window' || disposition === 'foreground-tab' || disposition === 'background-tab') {
        createBrowserWindow(url)
      } else {
        wc.loadURL(url)
      }
      return { action: 'deny' }
    }
    if (/^https?:/i.test(url)) {
      shell.openExternal(url)
      send(ctx, 'tb-toast', '外部链接已用系统默认浏览器打开')
    }
    return { action: 'deny' }
  })

  // 快捷键
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return
    const ctrl = input.control || input.meta
    if (input.key === 'F5' || (ctrl && input.key.toLowerCase() === 'r')) { wc.reload(); e.preventDefault() }
    else if (input.key === 'F12') { wc.toggleDevTools(); e.preventDefault() }
    else if (ctrl && input.key.toLowerCase() === 'l') { toolbarView.webContents.send('tb-focus-addr'); e.preventDefault() }
    else if (ctrl && ['+', '=', '-', '0'].includes(input.key)) {
      const next = input.key === '0' ? 1 : Math.min(2.5, Math.max(0.6, settings.zoom + (input.key === '-' ? -0.1 : 0.1)))
      settings.zoom = Math.round(next * 10) / 10; saveSettings()
      applyZoom(ctx); pushState(ctx); e.preventDefault()
    }
    else if (input.alt && input.key === 'ArrowLeft') { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); e.preventDefault() }
    else if (input.alt && input.key === 'ArrowRight') { if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); e.preventDefault() }
  })

  win.on('closed', () => {
    windows.delete(pageView.webContents.id)
    toolbars.delete(toolbarView.webContents.id)
    try { pageView.webContents.close() } catch (e) { }
    try { toolbarView.webContents.close() } catch (e) { }
  })

  win.center()
  win.show()
  setTimeout(() => {
    try {
      const b = win.getBounds()
      if (b.width < 800 || b.height < 500) {
        win.setBounds({ width: 1320, height: 880 })
        win.center()
      }
      win.show()
      win.focus()
      layout()
      dbg('win bounds ' + JSON.stringify(win.getBounds()))
    } catch (e) { }
  }, 300)

  applyZoom(ctx)
  if (process.env.GHCN_DEBUG_DOM) {
    setTimeout(async () => {
      try {
        const r = await wc.executeJavaScript(`(function(){
          var out = { url: location.href, htmlLen: document.body.innerHTML.length, iframes: document.querySelectorAll('iframe').length, rt: document.querySelectorAll('relative-time').length, tags: document.body.querySelectorAll('*').length };
          out.hasAgoInText = document.body.innerText.indexOf('months ago') >= 0;
          out.hasAgoInHtml = document.body.innerHTML.indexOf('months ago') >= 0;
          out.textSample = document.body.innerText.replace(/\s+/g, ' ').slice(0, 260);
          var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
          var n;
          while ((n = w.nextNode())) {
            var t = (n.nodeValue || '').trim();
            if (/ago$/i.test(t) || /^last (year|month|week)$/i.test(t)) {
              var p = n.parentElement;
              out.found.push(p.tagName + '|' + (typeof p.className === 'string' ? p.className.slice(0,80) : '') + '|' + t);
              if (out.found.length > 4) break;
            }
          }
          var rows = document.querySelectorAll('[role="row"]');
          var last = rows[rows.length - 1];
          out.lastRow = last ? last.outerHTML.slice(0, 1200) : 'none';
          return JSON.stringify(out);
        })()`)
        dbg('DOMDEBUG ' + r)
      } catch (e) { dbg('DOMDEBUG ERR ' + e.message) }
    }, 22000)
  }
  return ctx
}

function applyZoom(ctx) {
  try { ctx.pageView.webContents.setZoomFactor(settings.zoom) } catch (e) { }
}

/* ---------------- IPC：工具栏 ---------------- */
ipcMain.on('tb:cmd', (event, name, arg) => {
  dbg('tb:cmd ' + name + ' sender=' + event.sender.id + ' known=' + toolbars.has(event.sender.id))
  const ctx = toolbars.get(event.sender.id)
  if (!ctx) return
  const wc = ctx.pageView.webContents
  switch (name) {
    case 'back': if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break
    case 'forward': if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break
    case 'reload': wc.reload(); break
    case 'home': wc.loadURL(HOME_URL); break
    case 'go': if (arg && isGithub(arg)) wc.loadURL(arg); break
    case 'toggleTranslate':
      settings.translate = !settings.translate; saveSettings()
      wc.send('page:set-translate', settings.translate)
      pushState(ctx); break
    case 'minimize': ctx.win.minimize(); break
    case 'maximize': ctx.win.isMaximized() ? ctx.win.unmaximize() : ctx.win.maximize(); break
    case 'close': ctx.win.close(); break
    case 'newWindow': createBrowserWindow(HOME_URL); break
    case 'zoomIn': settings.zoom = Math.min(2.5, Math.round((settings.zoom + 0.1) * 10) / 10); saveSettings(); applyZoom(ctx); pushState(ctx); break
    case 'zoomOut': settings.zoom = Math.max(0.6, Math.round((settings.zoom - 0.1) * 10) / 10); saveSettings(); applyZoom(ctx); pushState(ctx); break
    case 'ready': pushState(ctx); break
    case 'help': openHelpWindow(ctx.win); break
    case 'api': openApiWindow(); break
  }
})

/* ---------------- 帮助窗口 ---------------- */
let helpWin = null
function openHelpWindow(parent) {
  try {
    dbg('openHelp start')
    if (helpWin && !helpWin.isDestroyed()) { helpWin.focus(); return helpWin }
    helpWin = new BrowserWindow({
      parent: parent || undefined,
      width: 640,
      height: 780,
      resizable: true,
      minimizable: false,
      maximizable: false,
      frame: false,
      show: false,
      backgroundColor: '#0d1117',
      webPreferences: {
        preload: path.join(ROOT, 'toolbar-preload.js'),
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false
      }
    })
    dbg('help created ' + JSON.stringify(helpWin.getBounds()))
    helpWin.loadFile(path.join(ROOT, 'ui', 'help.html'))
    // 直接显示：这个环境下 ready-to-show 不一定触发
    helpWin.center()
    helpWin.show()
    dbg('help shown visible=' + helpWin.isVisible() + ' ' + JSON.stringify(helpWin.getBounds()))
    helpWin.webContents.once('did-finish-load', () => { try { helpWin.show(); helpWin.focus() } catch (e) { } })
    helpWin.on('closed', () => { helpWin = null })
    return helpWin
  } catch (e) {
    dbg('help ERR ' + e.message)
    return null
  }
}

/* ---------------- IPC：页面 ---------------- */
ipcMain.on('page:state', (event, s) => {
  const ctx = windows.get(event.sender.id)
  if (!ctx) return
  if (typeof s.translate === 'boolean') { settings.translate = s.translate; saveSettings() }
  pushState(ctx)
})

ipcMain.handle('page:get-config', (event) => {
  return { translate: settings.translate }
})

ipcMain.on('page:log', (event, m) => { dbg('PAGE ' + m) })

ipcMain.handle('page:translate-batch', async (event, texts, ids) => {
  const ctx = windows.get(event.sender.id)
  const result = {}
  const missing = []
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]
    if (trCache.has(t)) result[ids[i]] = trCache.get(t)
    else if (looksEnglish(t)) missing.push({ id: ids[i], text: t, ctx })
    else result[ids[i]] = null
  }
  for (const m of missing) trQueue.push(m)
  processQueue()
  return result
})

/* ---------------- 启动 ---------------- */
loadSettings()
applyNetworkSwitches()

/* ---------------- 网络加速：测速与切换 ---------------- */
const net = require('net')
function tcpPing(ip, port, timeout) {
  return new Promise(resolve => {
    const t0 = Date.now()
    const sock = new net.Socket()
    let done = false
    const finish = v => { if (done) return; done = true; try { sock.destroy() } catch (e) { } resolve(v) }
    sock.setTimeout(timeout || 2600)
    sock.once('connect', () => finish(Date.now() - t0))
    sock.once('timeout', () => finish(-1))
    sock.once('error', () => finish(-1))
    try { sock.connect(port || 443, ip) } catch (e) { finish(-1) }
  })
}

ipcMain.handle('net:info', () => ({
  lines: GH_LINES,
  current: settings.line || DEFAULT_LINE,
  accelerate: settings.accelerate !== false,
  proxy: settings.proxy || ''
}))

ipcMain.handle('net:test', async () => {
  const results = await Promise.all(GH_LINES.map(async l => {
    const [a, b] = await Promise.all([tcpPing(l.ip), tcpPing(l.ip)])
    const ok = [a, b].filter(x => x > 0).sort((x, y) => x - y)
    return { id: l.id, name: l.name, ip: l.ip, ms: ok.length ? ok[0] : -1, ok: ok.length > 0 }
  }))
  return { lines: results, current: settings.line || DEFAULT_LINE }
})

ipcMain.handle('net:apply', (e, opt) => {
  opt = opt || {}
  if (opt.line) settings.line = opt.line
  if (typeof opt.accelerate === 'boolean') settings.accelerate = opt.accelerate
  if (typeof opt.proxy === 'string') settings.proxy = opt.proxy.trim()
  saveSettings()
  restartWithLine(settings.line)
  return { ok: true }
})

/* ---------------- 下载助手 IPC ---------------- */
ipcMain.handle('motrix:info', async () => {
  const st = await motrixCheck()
  const conf = readMotrixConf()
  return {
    enabled: !!settings.motrix,
    ok: st.ok,
    version: st.version,
    port: conf.port,
    secretFound: !!conf.secret,
    ghProxy: settings.ghProxy !== false
  }
})

ipcMain.handle('motrix:test', async () => {
  const st = await motrixCheck(true)
  return { ok: st.ok, version: st.version }
})

ipcMain.handle('motrix:set', (e, opt) => {
  opt = opt || {}
  if (typeof opt.enabled === 'boolean') settings.motrix = opt.enabled
  if (typeof opt.ghProxy === 'boolean') settings.ghProxy = opt.ghProxy
  if (typeof opt.secret === 'string') settings.motrixSecret = opt.secret.trim()
  if (opt.port) settings.motrixPort = Number(opt.port) || 16800
  saveSettings()
  motrixCheck(true)
  return { ok: true }
})

app.on('window-all-closed', () => { app.quit() })

/* ---------------- 免墙浏览：直接读 GitHub 接口 ----------------
   国内线路被整体阻断时（github.com 完全连不上），网页版没有任何办法，
   但 api.github.com 通常还能通。这个窗口只问接口要数据，照样能搜项目、
   看中文说明、下安装包（下载仍然走 gh-proxy + Motrix）。 */
const httpsLib = require('https')

function apiGet(pathq) {
  return new Promise(resolve => {
    const opts = {
      host: 'api.github.com',
      path: pathq,
      method: 'GET',
      headers: {
        'User-Agent': 'repo-cn-browser',
        'Accept': 'application/vnd.github+json'
      }
    }
    if (settings.ghToken) opts.headers.Authorization = 'Bearer ' + settings.ghToken
    let done = false
    const finish = v => { if (done) return; done = true; resolve(v) }
    const req = httpsLib.request(opts, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => finish({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', () => finish(null))
    })
    req.setTimeout(15000, () => { try { req.destroy() } catch (e) { } finish(null) })
    req.on('error', () => finish(null))
    req.end()
  })
}

let apiWin = null
function openApiWindow() {
  if (apiWin && !apiWin.isDestroyed()) { try { apiWin.show(); apiWin.focus() } catch (e) { } return apiWin }
  apiWin = new BrowserWindow({
    width: 1180, height: 860, minWidth: 820, minHeight: 560,
    backgroundColor: '#0d1117',
    title: '仓库浏览（免墙模式）',
    icon: path.join(ROOT, 'assets', 'icon256.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'api-preload.js'),
      contextIsolation: true,
      sandbox: false,
      spellcheck: false
    }
  })
  apiWin.setMenuBarVisibility(false)
  apiWin.loadFile(path.join(ROOT, 'ui', 'api.html'))
  apiWin.on('closed', () => { apiWin = null })
  apiWin.webContents.on('will-navigate', (e, url) => {
    if (/^https?:/i.test(url)) { e.preventDefault(); shell.openExternal(url) }
  })
  apiWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  return apiWin
}

ipcMain.handle('api:get', async (e, p) => await apiGet(String(p || '/')))

ipcMain.handle('tr:zh', async (e, texts) => {
  const arr = Array.isArray(texts) ? texts : []
  const out = new Array(arr.length).fill(null)
  const todo = []
  arr.forEach((t, i) => {
    const s = String(t || '')
    if (!s) return
    if (trCache.has(s)) out[i] = trCache.get(s)
    else if (looksEnglish(s)) todo.push(i)
  })
  for (let i = 0; i < todo.length; i += 8) {
    const idxs = todo.slice(i, i + 8)
    const src = idxs.map(k => String(arr[k]))
    let res = await translateRaw(src)
    if (!res) {
      trKey = null
      await initTranslator()
      res = await translateRaw(src)
    }
    if (!res) continue
    idxs.forEach((k, j) => {
      const zh = res[j]
      if (zh && zh.trim() && zh.trim() !== String(arr[k]).trim()) {
        trCache.set(String(arr[k]), zh)
        out[k] = zh
      }
    })
  }
  return out
})

ipcMain.handle('dl:url', (e, url) => {
  const ctx = windows.values().next().value
  if (!ctx) return { ok: false, proxy: false }
  const u = String(url || '')
  if (!/^https?:/i.test(u)) return { ok: false, proxy: false }
  downloadGithubFile(ctx, ctx.pageView.webContents, u)
  return { ok: true, proxy: settings.ghProxy !== false }
})

ipcMain.handle('api:open-web', () => {
  const ctx = windows.values().next().value
  if (ctx) {
    try { ctx.win.show(); ctx.win.focus(); ctx.pageView.webContents.loadURL(HOME_URL) } catch (e) { }
  }
  return { ok: true }
})


app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)

  /* ---- 下载助手：把下载任务交给 Motrix ---- */
  const { session } = require('electron')
  const anyCtx = () => windows.values().next().value
  const say = msg => { const c = anyCtx(); if (c) send(c, 'tb-toast', msg) }

  session.defaultSession.on('will-download', (event, item) => {
    dbg('DL ' + item.getFilename() + ' enabled=' + settings.motrix + ' alive=' + motrixState.ok)
    if (!settings.motrix) return
    const url = item.getURL()
    if (!/^https?:/i.test(url)) return
    if (!motrixState.ok) {
      say('Motrix 没有运行，这次用浏览器自己下载（打开 Motrix 后会自动改用它）')
      motrixCheck(true)
      return
    }
    const name = item.getFilename()
    event.preventDefault()
    // GitHub 的 Release 会 302 到签名地址（拼代理无效），这里对能从原始地址加速的才加前缀
    motrixAddOnce(proxied(url), name).then(ok => {
      say(ok ? '已交给 Motrix 下载：' + name : 'Motrix 没响应，请在 Motrix 里确认已启动')
    }).catch(() => say('Motrix 没响应'))
  })

  motrixCheck(true)
  setInterval(() => { if (settings.motrix) motrixCheck().catch(() => { }) }, 30000)

  let startUrl = HOME_URL
  let blocked = false
  if (process.env.GHCN_START && isGithub(process.env.GHCN_START)) {
    startUrl = process.env.GHCN_START
  } else if (settings.firstRun) {
    startUrl = 'file://' + path.join(ROOT, 'ui', 'welcome.html').replace(/\\/g, '/')
  } else {
    // 启动先试试当前线路能不能连上；连不上就别让人对着白屏干等，直接进免墙模式
    let ping = -1
    for (let i = 0; i < 3 && ping < 0; i++) {
      ping = await tcpPing(currentLine().ip, 443, 3000)
      if (ping < 0) await new Promise(r => setTimeout(r, 800))
    }
    if (ping < 0) {
      blocked = true
      startUrl = 'file://' + path.join(ROOT, 'ui', 'stuck.html').replace(/\\/g, '/') + '?reason=blocked'
      dbg('start: github 连不上，进入免墙模式')
    }
  }
  createBrowserWindow(startUrl)
  if (blocked) setTimeout(() => { try { openApiWindow() } catch (e) { } }, 900)
  if (settings.firstRun) { settings.firstRun = false; saveSettings() }
})

app.on('before-quit', () => {
  if (trWin && !trWin.webContents.isDestroyed()) { try { trWin.destroy() } catch (e) { } }
})
