#!/usr/bin/env node
/**
 * Maya・Board 每日抓取器
 * ------------------------------------------------------------------
 * 抓取四个版块(图霸天下 / 网友自拍 / 亚洲电影 / 作品转载),
 * 渲染"玛雅社区"页面:点击卡片页内弹层阅读,不跳原网页。
 *
 * 跨天策略:
 *   首次运行  每个版块抓列表第 1~7 页(每页 25 条)作为种子
 *   之后每天  只抓第 1 页,与上次结果按帖子 ID 去重合并(新数据优先)
 *   旧帖的正文/配图直接复用,不重复抓取
 *   每版块上限 THREADS_MAX(默认 600),页面首屏 12 条,其余「加载更多」
 *
 * 本地运行:  node scripts/scrape.mjs
 * 环境变量:
 *   FORUM_BASE  论坛地址,默认 http://www.mexhuge.com
 *   FORUM_USER / FORUM_PASS  登录账号(私密版块需要),或 config.local.json
 *   THREADS_PER_BOARD  首屏展开条数(默认 12)
 *   THREADS_MAX        每版块累积上限(默认 600)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'site');
const BASE = process.env.FORUM_BASE || 'http://www.mexhuge.com';
const FIRST_BATCH = Number(process.env.THREADS_PER_BOARD || 12);
const MAX_PER_BOARD = Number(process.env.THREADS_MAX || 600);
const SEED_PAGES = 7;

// 本地配置:config.local.json 里的 forumUser / forumPass(环境变量优先)
function loadLocalConfig() {
  try {
    const c = JSON.parse(readFileSync(join(ROOT, 'config.local.json'), 'utf8'));
    return { user: c.forumUser || '', pass: c.forumPass || '' };
  } catch {
    return { user: '', pass: '' };
  }
}
const LOCAL = loadLocalConfig();
const FORUM_USER = process.env.FORUM_USER || LOCAL.user;
const FORUM_PASS = process.env.FORUM_PASS || LOCAL.pass;

const BOARDS = [
  { fid: 5, name: '图霸天下', en: 'GALLERY', desc: '论坛更新最新贴图专用板块', priv: true, slug: 'tuba' },
  { fid: 59, name: '网友自拍', en: 'SELFIES', desc: '网友实拍,分享生活瞬间', priv: false, slug: 'zipai' },
  { fid: 41, name: '亚洲电影', en: 'CINEMA', desc: '论坛更新最新影视专用板块', priv: true, slug: 'dianying' },
  { fid: 11, name: '作品转载', en: 'LITERATURE', desc: '文学精选,转载佳作', priv: false, slug: 'zhuanzai', layout: 'list' },
];

/* ---------------- 基础工具 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decoder = (() => {
  try { return new TextDecoder('gbk'); } catch { return new TextDecoder('gb18030'); }
})();

const cookieJar = new Map();
function cookieHeader() {
  return cookieJar.size ? [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ') : '';
}
function saveCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of list) {
    const pair = line.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) cookieJar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}

async function fetchText(url, { method = 'GET', body, headers = {} } = {}) {
  const hdr = { ...headers };
  if (cookieJar.size) hdr['cookie'] = cookieHeader();
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    try {
      const res = await fetch(url, { method, body, signal: ac.signal, headers: hdr, redirect: 'follow' });
      saveCookies(res);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      return decoder.decode(buf);
    } catch (e) {
      lastErr = e;
      await sleep(1200 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function bjStamp() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/* ---------------- 登录(私密版块) ---------------- */

async function login(user, pass) {
  const page = await fetchText(`${BASE}/logging.php?action=login`);
  const m = page.match(/name="formhash"[^>]*value="([a-f0-9]+)"/i);
  const formhash = m ? m[1] : '';
  const body = new URLSearchParams({
    formhash, referer: '', cookietime: '2592000',
    loginfield: 'username', username: user, password: pass,
    questionid: '0', answer: '', loginsubmit: '会员登录',
  });
  const html = await fetchText(`${BASE}/logging.php?action=login`, { method: 'POST', body });
  const ok = /退出|控制面板/.test(html);
  console.log(ok ? `[login] 成功: ${user}` : `[login] 失败: ${user}(私密版块可能无内容)`);
  return ok;
}

/* ---------------- 解析版块列表页 ---------------- */

function parseForum(html) {
  const threads = [];
  const rows = html.split(/<table[^>]*class="row"/).slice(1);
  for (const row of rows) {
    const block = row.slice(0, row.indexOf('</table>'));
    const ti = block.indexOf('<td class="f_title">');
    const ai = block.indexOf('<td class="f_author">');
    const vi = block.indexOf('<td class="f_views">');
    const li = block.indexOf('<td class="f_last">');
    if ([ti, ai, vi, li].some((x) => x < 0)) continue;

    const titleHtml = block.slice(ti, ai);
    const tm = titleHtml.match(/<a href="viewthread\.php\?tid=(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    if (!tm) continue;
    const tid = tm[1];
    const title = decodeEntities(tm[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const badges = [];
    const right = titleHtml.match(/<div class="right">([\s\S]*?)<\/div>/);
    if (right) {
      for (const am of right[1].matchAll(/alt="([^"]*)"/g)) {
        if (/置顶/.test(am[1]) && !badges.includes('置顶')) badges.push('置顶');
        else if (/精华/.test(am[1]) && !badges.includes('精华')) badges.push('精华');
      }
    }

    const authorHtml = block.slice(ai, vi);
    const am = authorHtml.match(/<a[^>]*>([\s\S]*?)<\/a>/);
    const author = (am ? am[1] : authorHtml.replace(/<[^>]+>/g, '').split('<br')[0]).trim();
    const pm = authorHtml.match(/lighttxt">\s*([\d-]+)/) || authorHtml.match(/(\d{4}-\d{1,2}-\d{1,2})/);
    const postDate = pm ? padDate(pm[1]) : '';

    const vm = block.slice(vi, li).match(/<td class="f_views">\s*([\d,]+)\s*<\/td>/);
    const replies = vm ? Number(vm[1].replace(/,/g, '')) : 0;

    const lastHtml = block.slice(li);
    const dm = lastHtml.match(/redirect\.php\?tid=\d+[^>]*>([\s\S]*?)<\/a>/);
    const lastDate = dm ? padDate(decodeEntities(dm[1])) : '';
    const bm = lastHtml.match(/by\s*(?:<a[^>]*>)?\s*([^<]+)/);
    const lastBy = bm ? bm[1].trim() : '';

    threads.push({
      tid, title,
      url: `${BASE}/viewthread.php?tid=${tid}`,
      author, postDate, replies, lastDate, lastBy, badges,
      image: null,
      content: { images: [], text: '' },
      fetched: false,
    });
  }
  return threads;
}

/* ---------------- 帖子页:正文摘录 + 配图 ---------------- */

function extractContent(html) {
  const m = html.match(/<div id="message\d+" class="t_msgfont">([\s\S]*?)<\/div>/);
  const scope = m ? m[1] : html;
  const images = [...scope.matchAll(/<img[^>]+src="(https?:\/\/[^"\s]+\.(?:jpe?g|png|gif|webp))"/gi)]
    .map((x) => x[1]).slice(0, 24);
  // 下载链接:ed2k(含空格文件名,到 |/ 为止)/ 迅雷 / 磁链,结构化提取,模态里单独成行换行
  const links = [];
  const push = (u) => { if (u && !links.includes(u)) links.push(u); };
  for (const mm of scope.matchAll(/ed2k:\/\/[\s\S]*?\|\/(?=\s|<|$)/g)) push(mm[0]);
  for (const mm of scope.matchAll(/thunder:\/\/[A-Za-z0-9+/=]+/g)) push(mm[0]);
  for (const mm of scope.matchAll(/magnet:[^\s<]+/g)) push(mm[0]);
  // 去标签:属性值里可能含 '>'(如 onload="if(a>b)"),引号感知地消费整个标签
  const TAG = /<(?:"[^"]*"|'[^']*'|[^>])*>/g;
  let text = decodeEntities(scope.replace(/<br\s*\/?>/gi, '\n').replace(TAG, ''))
    .replace(/\s+/g, ' ').trim();
  // 链接已单独成行,正文里去掉,避免长 base64 撑出横向滚动条
  for (const u of links) text = text.split(u).join(' ');
  text = text.replace(/\s{2,}/g, ' ').trim();
  const clipped = text.length > 4000 ? text.slice(0, 4000) + '…' : text;
  return { images, links, text: clipped, v: 2 };
}

/* ---------------- 渲染 ---------------- */

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function cardHtml(t, bi, i) {
  const badges = t.badges.map((b) => `<span class="badge ${b === '置顶' ? 'pin' : 'dig'}">${b}</span>`).join('');
  const media = t.image
    ? `<div class="media"><img src="${esc(t.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('noimg')"><span class="veil"></span></div>`
    : `<div class="media glyph-media" aria-hidden="true"><span>观</span></div>`;
  const hidden = i >= FIRST_BATCH ? ' more' : '';
  return `<article class="card${t.image ? ' has-media' : ''}${hidden}" data-b="${bi}" data-i="${i}" style="--d:${Math.min(i, 24)}" tabindex="0" role="button" aria-label="${esc(t.title)}">
  ${media}
  <div class="body">
    <h3>${esc(t.title)}</h3>
    <ul class="meta">
      ${badges ? `<li class="badges">${badges}</li>` : ''}
      <li class="author">${esc(t.author || '匿名')}</li>
      ${t.postDate ? `<li>${esc(t.postDate)}</li>` : ''}
      <li>回复 ${t.replies}</li>
    </ul>
    ${t.lastBy || t.lastDate ? `<p class="last">最后回复 ${esc(t.lastBy || '—')}${t.lastDate ? ' · ' + esc(t.lastDate) : ''}</p>` : ''}
  </div>
</article>`;
}

function rowHtml(t, bi, i) {
  const hidden = i >= FIRST_BATCH ? ' more' : '';
  const excerpt = t.content && t.content.text
    ? `<p class="row-ex">${esc(t.content.text.slice(0, 90))}</p>`
    : '';
  return `<article class="row-item${hidden}" data-b="${bi}" data-i="${i}" tabindex="0" role="button" aria-label="${esc(t.title)}">
  <span class="row-idx">${String(i + 1).padStart(2, '0')}</span>
  <div class="row-main">
    <h3>${esc(t.title)}</h3>
    <p class="row-meta">
      <span class="author">${esc(t.author || '匿名')}</span>
      ${t.postDate ? `<span>${esc(t.postDate)}</span>` : ''}
      <span>回复 ${t.replies}</span>
      ${t.lastDate ? `<span class="last">最后 ${esc(t.lastDate)}</span>` : ''}
    </p>
    ${excerpt}
  </div>
</article>`;
}

function boardSection(b, idx, isCat) {
  const threads = b.threads;
  const isList = b.layout === 'list';
  const cards = isList
    ? threads.map((t, i) => rowHtml(t, idx, i)).join('\n')
    : threads.map((t, i) => cardHtml(t, idx, i)).join('\n');
  // 按钮阈值取首屏较小值(手机 9 宫格),页面加载时 JS 会按设备重算文案
  const rest = threads.length - Math.min(FIRST_BATCH, 9);
  const more = rest > 0
    ? `<div class="more-wrap"><button class="load-more" data-b="${idx}" type="button">加载更多 · 余 ${rest} 条</button></div>`
    : '';
  const catLink = isCat
    ? `<a class="board-cat" href="index.html">回主页 ↩</a>`
    : `<a class="board-cat" href="${b.slug}.html">分类页 ↗</a>`;
  return `<section class="board" id="fid-${b.fid}">
  <header class="board-head">
    <span class="board-idx">${String(idx + 1).padStart(2, '0')}</span>
    <div class="board-titles">
      <h2>『${esc(b.name)}』${catLink}</h2>
      <p class="board-sub"><span class="en">${esc(b.en)}</span><span class="desc">${esc(b.desc)}</span></p>
    </div>
    <span class="board-count">${threads.length} 条</span>
  </header>
  <div class="${isList ? 'list' : 'grid'}" data-grid="${idx}">${cards}</div>
  ${more}
</section>`;
}

const escapeInline = (s) => JSON.stringify(s)
  .replace(/</g, '\\u003c')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');

function navHome(data) {
  return data.boards.map((b) => `<a href="${b.slug}.html">${esc(b.name)}</a>`).join('\n        ');
}
function navCat(data, board) {
  const links = [`<a href="index.html">主页</a>`];
  for (const b of data.boards) {
    if (b.fid !== board.fid) links.push(`<a href="${b.slug}.html">${esc(b.name)}</a>`);
  }
  return links.join('\n        ');
}

/** 渲染一页:board 为 null = 主页;否则为该版块的分类页 */
function renderPage(data, board) {
  const template = readFileSync(join(ROOT, 'scripts', 'template.html'), 'utf8');
  const isHome = !board;
  const nav = isHome ? navHome(data) : navCat(data, board);
  const boardsHtml = isHome
    ? data.boards.map((b, i) => boardSection(b, i, false)).join('\n')
    : boardSection(board, 0, true);
  const total = isHome
    ? data.boards.reduce((n, b) => n + b.threads.length, 0)
    : board.threads.length;
  const payload = isHome
    ? data
    : { updated: data.updated, source: data.source, seeded: true, boards: [board] };
  // 数据全部外置(defer 异步):主页 data.js,分类页 data-<slug>.js,HTML 只留结构
  const dataScript = isHome
    ? `<script src="data.js" defer></script>`
    : `<script src="data-${board.slug}.js" defer></script>`;
  const kicker = isHome ? 'Maya・Board &nbsp;·&nbsp; Daily Panorama' : 'MAYA・BOARD &nbsp;·&nbsp; CATEGORY';
  const title = isHome ? '玛雅社区' : `玛雅社区 · 『${board.name}』`;
  const hSub = isHome
    ? '图霸天下 · 网友自拍 · 亚洲电影 · 作品转载'
    : `${esc(board.desc)} · 共 ${total} 条`;
  return template
    .replaceAll('{{TITLE}}', isHome ? '玛雅社区' : `${title} · ${bjStamp()}`)
    .replaceAll('{{UPDATED}}', data.updated)
    .replaceAll('{{TOTAL}}', String(total))
    .replaceAll('{{NAV}}', nav)
    .replaceAll('{{BOARDS}}', boardsHtml)
    .replaceAll('{{HERO_KICKER}}', kicker)
    .replaceAll('{{HERO_TITLE}}', title)
    .replaceAll('{{HERO_SUB}}', hSub)
    .replaceAll('{{DATA_SCRIPT}}', dataScript)
    .replaceAll('{{YEAR}}', data.updated.slice(0, 4));
}

/* ---------------- 主流程 ---------------- */

async function fetchBoardList(b, pages) {
  const map = new Map();
  for (let p = 1; p <= pages; p++) {
    const url = `${BASE}/forumdisplay.php?fid=${b.fid}` + (p > 1 ? `&page=${p}` : '');
    const html = await fetchText(url);
    if (/您无权进行当前操作/.test(html)) break;
    let n = 0;
    for (const t of parseForum(html)) { if (!map.has(t.tid)) n++; map.set(t.tid, t); }
    if (n === 0) break;
    await sleep(150);
  }
  return [...map.values()];
}

/* 简单并发池 */
async function pool(items, worker, size = 8) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await worker(items[i++]);
  }));
}

// 论坛日期不补零(2026-12-9),字符串排序会乱(12-25 < 12-9);统一补零
const padDate = (s) => String(s || '').trim().replace(/\s+/g, ' ').replace(
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/,
  (m, y, mo, d, h, mi) =>
    `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}` +
    (h !== undefined ? ` ${h.padStart(2, '0')}:${mi}` : '')
);

const activeKey = (t) => t.lastDate || t.postDate || '';
function sortThreads(arr) {
  return arr.sort((a, b) => {
    const c = activeKey(b).localeCompare(activeKey(a));
    return c !== 0 ? c : (Number(b.tid) || 0) - (Number(a.tid) || 0);
  });
}

async function main() {
  if (FORUM_USER && FORUM_PASS) {
    try { await login(FORUM_USER, FORUM_PASS); }
    catch (e) { console.log(`[login] 失败,按游客继续: ${e.message}`); }
  } else {
    console.log('[login] 未配置 FORUM_USER / FORUM_PASS,私密版块将按游客处理');
  }

  let prev = null;
  try { prev = JSON.parse(readFileSync(join(OUT, 'data.json'), 'utf8')); } catch { /* 首次运行 */ }
  const seeding = !prev || !prev.seeded;
  const prevByFid = new Map((prev?.boards || []).map((b) => [b.fid, b]));
  console.log(seeding ? `[seed] 首次运行,每版块抓 ${SEED_PAGES} 页` : `[daily] 增量抓取第 1 页,按 tid 去重合并`);

  const out = [];
  for (const b of BOARDS) {
    let fresh = [];
    try {
      fresh = await fetchBoardList(b, seeding ? SEED_PAGES : 1);
    } catch (e) {
      console.log(`[board] ${b.name}: 列表页抓取失败,沿用上次数据 (${e.message})`);
    }
    console.log(`[board] ${b.name} (fid=${b.fid}): 本次抓 ${fresh.length} 条`);

    const map = new Map();
    for (const t of prevByFid.get(b.fid)?.threads || []) {
      t.fetched = true;
      t.postDate = padDate(t.postDate); t.lastDate = padDate(t.lastDate);
      map.set(t.tid, t);
    }
    for (const t of fresh) {
      const old = map.get(t.tid);
      // 老帖沿用已抓的正文/配图,避免每天重复抓
      if (old && old.fetched) { t.content = old.content; t.image = old.image; t.fetched = true; }
      map.set(t.tid, t);
    }

    let threads = sortThreads([...map.values()]).slice(0, MAX_PER_BOARD);
    console.log(`[board] ${b.name}: 合并去重后 ${threads.length} 条`);

    const todo = threads.filter((t) => !t.fetched || !t.content.v);
    console.log(`[board] ${b.name}: 补抓正文/配图 ${todo.length} 条(并发 8)`);
    await pool(todo, async (t) => {
      try {
        t.content = extractContent(await fetchText(t.url));
        t.image = t.content.images[0] || null;
        t.fetched = true;
      } catch { /* 降级:无图文字卡,次日重试 */ }
    }, 8);
    out.push({ ...b, threads });
  }

  const updated = bjStamp();
  const data = { updated, source: BASE, seeded: true, boards: out };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'data.json'), JSON.stringify(data), 'utf8');
  const pages = [['index.html', renderPage(data, null)]];
  for (const b of out) pages.push([`${b.slug}.html`, renderPage(data, b)]);
  for (const [file, html] of pages) writeFileSync(join(OUT, file), html, 'utf8');
  writeFileSync(join(OUT, 'data.js'), `window.__MAYA__ = ${escapeInline(data)};`, 'utf8');
  for (const b of out) {
    const one = { updated: data.updated, source: data.source, seeded: true, boards: [b] };
    writeFileSync(join(OUT, `data-${b.slug}.js`), `window.__MAYA__ = ${escapeInline(one)};`, 'utf8');
  }
  const total = out.reduce((n, b) => n + b.threads.length, 0);
  console.log(`[done] site/ ${pages.length + 1} 个文件(index + ${pages.length - 1} 分类页 + data.json)· 共 ${total} 条(${updated} 北京时间)`);
}

main().catch((e) => { console.error(e); process.exit(1); });