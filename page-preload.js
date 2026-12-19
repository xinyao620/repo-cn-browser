// 页面注入：把 GitHub 页面上的英文变中文
const { ipcRenderer } = require('electron')
const dict = require('./src/dict.js')

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'PRE', 'CODE', 'KBD', 'SAMP', 'TEXTAREA', 'NOSCRIPT', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'TEMPLATE', 'HEAD', 'TITLE'])
const SKIP_SELECTOR = 'pre, code, kbd, samp, .blob-code, .highlight, .notranslate, [translate="no"], .blob-code-content, input, textarea, .js-quote-selection-container, .blob-wrapper'

// 这些区域永远保持英文原文（仓库名、用户名、文件名、主题标签等）
const NEVER_SELECTOR = [
  'h1 a', '[itemprop="name"]', '.topic-tag', '[data-testid="topic-tag"]',
  '[class*="TopicTag"]', 'a[href*="/topics/"]',
  'a[data-hovercard-type="user"]', 'a[data-hovercard-type="repository"]', 'a[data-hovercard-type="organization"]',
  '.react-directory-filename-column', '.react-directory-filename-cell',
  '[data-testid="anchor-button"]', '[class*="RefSelector"]', '.ref-selector',
  '.commit-author', '.commit-author-name', '.author-name',
  '.branch-name', '.ref-name',
  '.markdown-title[href*="/commit/"]', '.user-mention', '.team-mention',
  '.js-repo-root', '.AppHeader-context-repo', '[data-testid="breadcrumbs"] a', '.prc-Breadcrumbs-Item'
].join(', ')

let enabled = true
let idSeq = 1
const groups = new Map()        // text -> { id, text, targets: [] }
const pendingIds = new Map()    // id -> group
const appliedOrig = new WeakMap() // node/el -> 原文
const appliedZh = new WeakMap()   // node/el -> 我们写入的中文
const seenText = new WeakMap()  // node -> 处理过的文本
let timer = null
let queue = []                  // 待发送的 group

function dbg(m) { try { ipcRenderer.send('page:log', String(m)) } catch (e) { } }

function looksEnglish(t) { return /[A-Za-z]{2,}/.test(t) }

function isIdentifier(t) {
  if (/(https?:\/\/|www\.|@[\w-]+\/)/.test(t)) return true
  if (/\s/.test(t)) return false
  if (/[\/\\_#]/.test(t)) return true
  if (/\.[a-zA-Z0-9]{1,5}$/.test(t)) return true
  if (/[a-z][A-Z]/.test(t)) return true
  if (/^[A-Z0-9-]{2,}$/.test(t)) return true
  return false
}

function localTranslate(text) {
  return dict.exactMatch(text) || dict.patternMatch(text) || null
}

function applyNodeText(node, zh) {
  if (!node || !node.isConnected) return
  const cur = node.nodeValue
  if (cur === null || cur === undefined) return
  if (!appliedOrig.has(node)) appliedOrig.set(node, cur)
  const lead = (cur.match(/^\s*/) || [''])[0]
  const trail = (cur.match(/\s*$/) || [''])[0]
  const next = lead + zh.trim() + trail
  node.nodeValue = next
  appliedZh.set(node, next)
}

function applyAttr(el, attr, zh) {
  if (!el || !el.isConnected) return
  let o = {}
  try { o = JSON.parse(el.getAttribute('data-zhcn-attr') || '{}') } catch (e) { }
  if (!(attr in o)) o[attr] = el.getAttribute(attr)
  el.setAttribute('data-zhcn-attr', JSON.stringify(o))
  el.setAttribute(attr, zh)
  appliedOrig.set(el, true)
  appliedZh.set(el, zh)
}

function restoreAll() {
  for (const el of document.querySelectorAll('h1, h2')) {
    if (el.__zhcnOrigHead) {
      el.textContent = el.__zhcnOrigHead
      delete el.__zhcnOrigHead
      headApplied.delete(el)
    }
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
  let n
  while ((n = walker.nextNode())) {
    if (appliedOrig.has(n) && typeof appliedOrig.get(n) === 'string') n.nodeValue = appliedOrig.get(n)
  }
  for (const el of document.querySelectorAll('[data-zhcn-attr]')) {
    try {
      const o = JSON.parse(el.getAttribute('data-zhcn-attr'))
      for (const k in o) el.setAttribute(k, o[k])
      el.removeAttribute('data-zhcn-attr')
    } catch (e) { }
  }
}

function inViewport(el) {
  try {
    const r = el.getBoundingClientRect()
    return r.bottom > -200 && r.top < (window.innerHeight + 400) && r.right > -200 && r.left < (window.innerWidth + 200)
  } catch (e) { return true }
}

function addTarget(text, target) {
  let g = groups.get(text)
  if (!g) {
    g = { id: idSeq++, text: text, targets: [] }
    groups.set(text, g)
    pendingIds.set(g.id, g)
    queue.push(g)
  }
  g.targets.push(target)
}

// 大标题整句翻译：首页大标题被拆成多个 span，逐段翻会碎成残句，这里按整句替换
const headApplied = new WeakMap()

function setHeadText(el, zh) {
  if (!el.__zhcnOrigHead) el.__zhcnOrigHead = el.textContent
  el.textContent = zh
  headApplied.set(el, zh)
}

function collectHeadlines(root) {
  if (!root.querySelectorAll) return
  let els
  try { els = root.querySelectorAll('h1, h2') } catch (e) { return }
  for (const el of els) {
    if (el.closest(NEVER_SELECTOR)) continue
    if (el.closest('.markdown-body, .blob-wrapper, pre, code')) continue
    if (el.querySelector('a, img, svg, code, button, input, select, textarea')) continue
    const raw = (el.textContent || '').replace(/\s+/g, ' ').trim()
    if (headApplied.get(el) === raw) continue
    if (raw.length < 6 || raw.length > 160) continue
    if (!looksEnglish(raw)) continue
    if (isIdentifier(raw)) continue
    const local = localTranslate(raw)
    if (local) { setHeadText(el, local); continue }
    addTarget(raw, { kind: 'head', node: el })
  }
}

function collect(root) {
  if (!enabled) return
  collectHeadlines(root)
  const localCount = { text: 0, attr: 0 }
  const pathWords = new Set(location.pathname.toLowerCase().split('/').filter(Boolean))
  const skipped = []

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement
      if (!p) return NodeFilter.FILTER_REJECT
      if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT
      if (p.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT
      if (p.closest(NEVER_SELECTOR)) return NodeFilter.FILTER_REJECT
      const t = (node.nodeValue || '').trim()
      if (t.length < 2 || t.length > 2000) return NodeFilter.FILTER_REJECT
      if (!looksEnglish(t)) return NodeFilter.FILTER_REJECT
      if (seenText.get(node) === t) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    }
  })
  let n
  while ((n = walker.nextNode())) {
    const t = n.nodeValue.trim()
    seenText.set(n, t)
    const local = localTranslate(t)
    if (local) { applyNodeText(n, local); localCount.text++; continue }
    // 出现在当前网址路径里的词（仓库名、用户名、分支名）不翻译
    if (!/\s/.test(t) && pathWords.has(t.toLowerCase())) { continue }
    if (isIdentifier(t)) { if (skipped.length < 25) skipped.push(t); continue }
    // 单个全小写单词多半是变量名、分支名、技术名词，保持原样
    if (/^[a-z][a-z0-9_\-\.]{0,24}$/.test(t)) { if (skipped.length < 25) skipped.push(t); continue }
    addTarget(t, { kind: 'text', node: n })
  }

  const els = root.querySelectorAll ? root.querySelectorAll('[title],[aria-label],[placeholder]') : []
  for (const el of els) {
    if (SKIP_TAGS.has(el.tagName)) continue
    if (el.closest(NEVER_SELECTOR)) continue
    if (el.tagName !== 'INPUT' && el.closest(SKIP_SELECTOR)) continue
    for (const a of ['title', 'aria-label', 'placeholder']) {
      const v = el.getAttribute(a)
      if (!v) continue
      const t = v.trim()
      if (t.length < 3 || t.length > 300 || !looksEnglish(t) || isIdentifier(t)) continue
      const local = localTranslate(t)
      if (local) { applyAttr(el, a, local); localCount.attr++; continue }
      addTarget(t, { kind: 'attr', node: el, attr: a })
    }
  }

  if (queue.length) flush()
  dbg('collect +' + localCount.text + 'local/' + queue.length + 'q' + (skipped.length ? ' | skip:' + skipped.join(' ; ') : ''))
}

function sortQueueByViewport() {
  const vis = [], rest = []
  for (const g of queue) {
    const t0 = g.targets[0]
    if (t0 && inViewport(t0.node)) vis.push(g); else rest.push(g)
  }
  queue = vis.concat(rest)
}

let sending = false
let inFlight = 0
const MAX_IN_FLIGHT = 4

async function flush() {
  if (sending) return
  sending = true
  try {
    sortQueueByViewport()
    while (queue.length && enabled) {
      const chunk = queue.splice(0, 80)
      while (inFlight >= MAX_IN_FLIGHT) await new Promise(r => setTimeout(r, 50))
      inFlight++
      const texts = chunk.map(g => g.text)
      const ids = chunk.map(g => g.id)
      ipcRenderer.invoke('page:translate-batch', texts, ids).then(res => {
        if (res) {
          for (const id in res) {
            const zh = res[id]
            if (zh) applyGroup(Number(id), zh)
          }
        }
      }).catch(() => { }).finally(() => { inFlight-- })
    }
  } finally {
    sending = false
  }
}

function applyGroup(id, zh) {
  const g = pendingIds.get(id)
  if (!g) return
  pendingIds.delete(id)
  groups.delete(g.text)
  for (const t of g.targets) {
    if (t.kind === 'text') applyNodeText(t.node, zh)
    else if (t.kind === 'head') setHeadText(t.node, zh)
    else applyAttr(t.node, t.attr, zh)
  }
}

ipcRenderer.on('page:translated', (e, data) => {
  if (!enabled || !data || !data.items) return
  for (const it of data.items) {
    if (it.zh) applyGroup(it.id, it.zh)
    else pendingIds.delete(it.id)
  }
})

ipcRenderer.on('page:set-translate', (e, on) => {
  enabled = !!on
  if (enabled) scheduleScan(80)
  else restoreAll()
})

function scheduleScan(delay) {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    if (!enabled) return
    try { collectAll(document.body) } catch (e) { dbg('collect err ' + e.message) }
  }, delay || 400)
}

// 递归处理 shadow DOM（GitHub 的相对时间等组件把文本渲染在 shadow root 里）
const observedShadows = new WeakSet()
function collectAll(root, depth) {
  collect(root)
  if (depth > 3) return
  let els
  try { els = root.querySelectorAll ? root.querySelectorAll('*') : null } catch (e) { els = null }
  if (!els || !els.length) return
  for (let i = 0; i < els.length; i++) {
    const sr = els[i].shadowRoot
    if (!sr) continue
    if (!observedShadows.has(sr)) {
      observedShadows.add(sr)
      try {
        const ob = new MutationObserver(() => { if (enabled) scheduleScan(500) })
        ob.observe(sr, { childList: true, subtree: true, characterData: true })
      } catch (e) { }
    }
    try { collectAll(sr, (depth || 0) + 1) } catch (e) { }
  }
}

function boot() {
  ipcRenderer.invoke('page:get-config').then(cfg => {
    enabled = !!(cfg && cfg.translate)
    dbg('boot enabled=' + enabled + ' ' + location.pathname)
    if (enabled) {
      scheduleScan(250)
      // 页面在慢网络下会分好几次渲染完，多补几轮扫描，保证最后全部变中文
      for (const t of [1200, 3000, 6000, 9000, 13000, 18000, 24000]) {
        setTimeout(() => scheduleScan(0), t)
      }
    }
  }).catch(e => dbg('cfg err ' + e.message))

  const mo = new MutationObserver(muts => {
    if (!enabled) return
    let hit = false
    for (const m of muts) {
      if (m.type === 'characterData') {
        const cur = m.target.nodeValue || ''
        // 如果我们写入的中文还在，就不用管
        if (appliedZh.get(m.target) === cur) continue
        // 外部（React 重新渲染）改回了英文，清掉记录等待重译
        appliedOrig.delete(m.target)
        appliedZh.delete(m.target)
        seenText.delete(m.target)
        if (cur.trim().length > 1) hit = true
      } else if (m.addedNodes && m.addedNodes.length) {
        hit = true
      }
    }
    if (hit) scheduleScan(450)
  })
  mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true })

  document.addEventListener('turbo:load', () => scheduleScan(300))
  document.addEventListener('turbo:render', () => scheduleScan(300))
  document.addEventListener('pjax:end', () => scheduleScan(300))
  window.addEventListener('popstate', () => scheduleScan(400))
  window.addEventListener('scroll', () => { if (enabled && queue.length) { } }, { passive: true })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot)
} else {
  boot()
}
