// Service worker (MV3, module). Orchestrates: open Boss, wait for login,
// search, paginate, scrape, screenshot, salary-filter, write XLSX + log.

import { buildXlsx } from "../lib/xlsx-writer.js";

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const randSleep = (a, b) => sleep(a + Math.random() * (b - a));

// ---------- keepalive: prevent MV3 service worker from being evicted mid-task ----------
// Two-layer defense:
//   1) chrome.alarms ticking every ~24s wakes the SW if it idled out
//   2) long-lived port from the content script (boss-keepalive) keeps the SW
//      alive as long as the Boss tab is open
const keepAlivePorts = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "boss-keepalive") return;
  keepAlivePorts.add(port);
  port.onDisconnect.addListener(() => keepAlivePorts.delete(port));
  port.onMessage.addListener(() => {}); // traffic = liveness
});

try {
  chrome.alarms.create("boss-keepalive", { periodInMinutes: 0.4 });
  chrome.alarms.onAlarm.addListener(() => { /* no-op wake */ });
} catch (_) {}

// ---------- runtime state ----------
const state = {
  running: false,
  paused: false,
  pausedReason: "",
  phase: "",
  target: 0,
  collected: 0,
  tabId: null,
  windowId: null,
  options: null,
  results: [],
  recentLogs: [],
  lastError: "",
  lastFinishedAt: null,
  stopRequested: false,
  resumeWaiters: [],
};

function log(line) {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const full = `[${time}] ${line}`;
  state.recentLogs.push(full);
  if (state.recentLogs.length > 200) state.recentLogs.shift();
  chrome.runtime.sendMessage({ type: "LOG", line }).catch(() => {});
}

function notifyState() {
  chrome.runtime.sendMessage({ type: "STATE_UPDATE" }).catch(() => {});
}

// snapshot to chrome.storage.session so partial progress survives an unexpected
// service-worker eviction (results / logs can still be recovered).
async function persistState() {
  try {
    await chrome.storage.session.set({
      bossSnapshot: {
        phase: state.phase,
        running: state.running,
        collected: state.collected,
        target: state.target,
        results: state.results,
        recentLogs: state.recentLogs,
        folder: state.folder,
        options: state.options,
        ts: Date.now(),
      },
    });
  } catch (_) {}
}

// ---------- messaging helpers ----------
async function sendToTab(tabId, msg, opts = {}) {
  const { timeoutMs = 30000 } = opts;
  return await Promise.race([
    chrome.tabs.sendMessage(tabId, msg),
    sleep(timeoutMs).then(() => { throw new Error("content script 无响应"); }),
  ]);
}

async function ensureContentReady(tabId) {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { type: "PING" });
      if (r && r.ok) return true;
    } catch (_) {}
    await sleep(500);
  }
  throw new Error("content script 未注入，请确认页面已加载完成");
}

async function waitTabComplete(tabId, timeoutMs = 60000) {
  // Poll the tab status instead of relying on the 'complete' event. Events can
  // be missed for SPA navigations or if the service worker briefly suspends
  // between addListener calls. Polling is dumb but reliable.
  const startedAt = Date.now();
  await sleep(250); // let the navigation start
  let consecutiveComplete = 0;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.status === "complete") {
        consecutiveComplete++;
        if (consecutiveComplete >= 2) return; // require 2 stable reads
      } else {
        consecutiveComplete = 0;
      }
    } catch (_) { /* tab might be transitioning */ }
    await sleep(400);
  }
}

async function navigateTab(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await waitTabComplete(tabId);
  await sleep(800);
}

// ---------- risk / pause handling ----------
async function pauseForUser(reason) {
  state.paused = true;
  state.pausedReason = reason;
  notifyState();
  log("⏸ 暂停：" + reason);
  try {
    await sendToTab(state.tabId, { type: "SHOW_PAUSE", reason });
  } catch (_) {}
  await new Promise(resolve => state.resumeWaiters.push(resolve));
  state.paused = false;
  state.pausedReason = "";
  notifyState();
  log("▶ 已恢复");
}

function resumeAll() {
  const waiters = state.resumeWaiters.slice();
  state.resumeWaiters.length = 0;
  waiters.forEach(r => r());
}

async function checkRisk() {
  try {
    const r = await sendToTab(state.tabId, { type: "CHECK_RISK" });
    return r && r.risk;
  } catch (_) { return null; }
}

async function guardRisk() {
  const risk = await checkRisk();
  if (risk) await pauseForUser(risk);
}

// ---------- salary filter ----------
function parseSalaryRangeK(salaryText) {
  if (!salaryText) return null;
  const s = String(salaryText).replace(/\s/g, "");
  let m = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*[Kk千]/);
  if (m) return { lo: parseFloat(m[1]), hi: parseFloat(m[2]) };
  m = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*[万w]/);
  if (m) return { lo: parseFloat(m[1]) * 10, hi: parseFloat(m[2]) * 10 };
  m = s.match(/(\d+(?:\.\d+)?)\s*[Kk千]/);
  if (m) return { lo: parseFloat(m[1]), hi: parseFloat(m[1]) };
  return null;
}

// 用户语义：岗位薪资上限不能超过用户写的上限（避免被高薪期待绑架的压力岗位）；
// 同时岗位上限不能低于用户写的下限（否则整个岗位都在用户接受范围之下，没意义）。
// 例：用户写 9-15K，12-24K 拒（hi=24>15），5-10K 收（hi=10 在 [9,15]），5-8K 拒（hi=8<9）。
//
// LENIENT 版本：拿不到薪资时保留到详情阶段复检，避免列表 selector 失效就全军覆没。
function salaryOverlaps(salaryText, minK, maxK) {
  if (!minK && !maxK) return true;
  const parsed = parseSalaryRangeK(salaryText);
  if (!parsed) return true;
  const userLo = minK || 0;
  const userHi = maxK || Number.POSITIVE_INFINITY;
  return parsed.hi >= userLo && parsed.hi <= userHi;
}

// STRICT 版本：拿不到薪资时直接判失败（详情阶段已能拿到全字段）。
function salaryOverlapsStrict(salaryText, minK, maxK) {
  if (!minK && !maxK) return true;
  const parsed = parseSalaryRangeK(salaryText);
  if (!parsed) return false;
  const userLo = minK || 0;
  const userHi = maxK || Number.POSITIVE_INFINITY;
  return parsed.hi >= userLo && parsed.hi <= userHi;
}

// ---------- search URL ----------
const CITY_CODES = {
  "全国": "100010000", "北京": "101010100", "上海": "101020100", "广州": "101280100",
  "深圳": "101280600", "杭州": "101210100", "成都": "101270100", "南京": "101190100",
  "武汉": "101200100", "西安": "101110100", "苏州": "101190400", "天津": "101030100",
  "重庆": "101040100", "长沙": "101250100", "郑州": "101180100", "济南": "101120100",
  "青岛": "101120200", "合肥": "101220100", "厦门": "101230200", "福州": "101230100",
  "宁波": "101210400", "无锡": "101190200", "东莞": "101281600", "沈阳": "101070100",
  "大连": "101070200", "哈尔滨": "101050100", "长春": "101060101", "石家庄": "101090100",
  "南昌": "101240100", "昆明": "101290100", "贵阳": "101260101", "南宁": "101300100",
  "佛山": "101280800", "珠海": "101280700", "海口": "101310101", "兰州": "101160101",
};
function buildSearchUrl(query, cityName) {
  const q = encodeURIComponent(query);
  const code = CITY_CODES[(cityName || "").trim()] || (cityName || "").trim();
  return `https://www.zhipin.com/web/geek/job?query=${q}&city=${encodeURIComponent(code)}`;
}

// ---------- title keyword matcher ----------
// 不走严格 substring，因为 Boss 标题千变万化（"数据标注（医学背景）"、"数据 标注 实习生"、
// "Agent数据标注师"、甚至倒装的"标注数据集"）。规则：
//   1) 标题和关键词都先归一化：去掉空白/标点/全角括号
//   2) 关键词拆词：
//        - 含空格 → 按空格切（用户主动分词）
//        - 4 字纯中文 → 拆成前后两段（"数据标注" → "数据" + "标注"）
//        - 其他 → 整体当一段
//   3) 标题命中**任一**分段就算通过（OR 语义，对应"标注项目经理 / 数据专家"这类相关岗位）
function titleMatchesKeyword(title, keyword) {
  if (!keyword) return true;
  const norm = (s) => String(s || "")
    .replace(/[\s·,，、|/\\\-（）()【】《》［］\[\]'"·]+/g, "")
    .toLowerCase();
  const t = norm(title);
  if (!t) return true; // 标题取不到时不阻拦，详情阶段会再核对

  let segments;
  if (/\s/.test(keyword)) {
    segments = keyword.split(/\s+/).map(s => norm(s)).filter(Boolean);
  } else {
    const k = norm(keyword);
    if (!k) return true;
    if (k.length === 4 && /^[一-鿿]+$/.test(k)) {
      // 典型四字组合：拆成两段都要在
      segments = [k.slice(0, 2), k.slice(2, 4)];
    } else {
      segments = [k];
    }
  }
  return segments.some(seg => t.includes(seg));
}

// 给外部诊断用：返回拆出来的分词，方便日志说清楚
function explainKeywordSegments(keyword) {
  if (!keyword) return "";
  const norm = (s) => String(s || "")
    .replace(/[\s·,，、|/\\\-（）()【】《》［］\[\]'"·]+/g, "")
    .toLowerCase();
  let segments;
  if (/\s/.test(keyword)) {
    segments = keyword.split(/\s+/).map(s => norm(s)).filter(Boolean);
  } else {
    const k = norm(keyword);
    if (k.length === 4 && /^[一-鿿]+$/.test(k)) {
      segments = [k.slice(0, 2), k.slice(2, 4)];
    } else {
      segments = [k];
    }
  }
  return segments.join(" + ");
}

// ---------- company filter ----------
// 公司名归一化：去公司后缀 + 空白 + 标点，便于"智谱华章" vs "智谱华章科技有限公司"匹配
function normCompany(s) {
  return String(s || "")
    .replace(/(股份)?有限(责任)?公司$/g, "")
    .replace(/(集团|科技|信息|网络|文化|传媒|教育|医疗|金融)$/g, "")
    .replace(/[\s·,，、|/\\\-（）()]+/g, "")
    .toLowerCase();
}
// strict=true：抓不到 company 视为不匹配（详情阶段，已能拿到全字段）
// strict=false：抓不到 company 视为"未知，留到详情复检"（列表阶段宽松）
function companyMatches(itemCompany, wantCompany, strict = false) {
  if (!wantCompany) return true;
  const a = normCompany(itemCompany);
  const b = normCompany(wantCompany);
  if (!b) return true;
  if (!a) return !strict;
  return a.includes(b) || b.includes(a);
}

// ---------- city filter ----------
// Boss 列表里卡片 city 字段长这样："北京·朝阳区·望京" / "上海 浦东新区" / "杭州·西湖区"。
// 搜索结果下方的"猜你喜欢/推荐岗位"不受 city= URL 参数约束，会把外地岗位带进来，
// 所以我们必须自己按 city 前缀过滤。
function normCity(s) {
  return String(s || "")
    .replace(/[\s·,，、|/\\\-]+/g, "")
    .replace(/市$/, "")
    .toLowerCase();
}
// strict=true: 抓不到 city 视为不匹配（用在详情阶段，已经能拿到全字段）
// strict=false: 抓不到 city 视为「未知，留着复检」（用在列表阶段，避免 Boss 改 DOM 时全军覆没）
function cityMatches(itemCity, wantCity, strict = false) {
  if (!wantCity || wantCity === "全国") return true;
  const a = normCity(itemCity);
  const b = normCity(wantCity);
  if (!b) return true;
  if (!a) return !strict;
  return a.startsWith(b) || a.includes(b);
}

// ---------- screenshot capture (called from content script) ----------
chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (msg.type === "CAPTURE_VISIBLE") {
    (async () => {
      try {
        // Make sure the right tab is foregrounded so we capture the right content.
        await chrome.tabs.update(sender.tab.id, { active: true });
        await new Promise(r => setTimeout(r, 80));
        const dataUrl = await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" });
        send({ dataUrl });
      } catch (err) {
        send({ error: String(err) });
      }
    })();
    return true;
  }
  if (msg.type === "USER_RESUMED") {
    resumeAll();
    send({ ok: true });
    return false;
  }
  if (msg.type === "CONTENT_LOG") {
    // Log lines emitted from the content script — record + relay to popup.
    log("[页面] " + msg.line);
    send && send({ ok: true });
    return false;
  }
  if (msg.type === "GET_STATE") {
    send({ state });
    return false;
  }
  if (msg.type === "STOP") {
    state.stopRequested = true;
    resumeAll();
    send({ ok: true });
    return false;
  }
  if (msg.type === "START") {
    if (state.running) {
      send({ ok: false, error: "已有任务在进行" });
      return false;
    }
    // ack immediately, run task in background
    send({ ok: true });
    start(msg.payload).catch(err => {
      state.lastError = String(err && err.message || err);
      log("❌ 任务异常：" + state.lastError);
      state.running = false;
      notifyState();
    });
    return false;
  }
});

// ---------- download helper ----------
function sanitizeFilename(s) {
  return String(s || "").replace(/[\\/:*?"<>|\r\n\t]+/g, "_").slice(0, 80);
}

async function download(folder, filename, dataUrlOrBlobUrl) {
  return await chrome.downloads.download({
    url: dataUrlOrBlobUrl,
    filename: `${folder}/${filename}`,
    conflictAction: "uniquify",
    saveAs: false,
  });
}

function uint8ToDataUrl(bytes, mime) {
  // MV3 service workers don't expose URL.createObjectURL, so we hand
  // chrome.downloads a base64 data URL instead.
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(bin)}`;
}

function textToDataUrl(text, mime = "text/plain;charset=utf-8") {
  // chrome.downloads accepts data: URLs
  const enc = encodeURIComponent(text);
  return `data:${mime},${enc}`;
}

// ---------- main flow ----------
async function start(opts) {
  if (state.running) throw new Error("已有任务在进行");
  Object.assign(state, {
    running: true,
    paused: false,
    pausedReason: "",
    stopRequested: false,
    options: opts,
    results: [],
    collected: 0,
    target: opts.maxCount,
    phase: "启动",
    lastError: "",
    lastFinishedAt: null,
    recentLogs: [],
  });
  notifyState();

  const folderBase = opts.folder
    ? sanitizeFilename(opts.folder)
    : `${sanitizeFilename(opts.keyword)}_${sanitizeFilename(opts.city)}_${ymdhms()}`;
  const folder = `boss-collector/${folderBase}`;
  state.folder = folder;
  log(`任务启动：关键词=${opts.keyword} 城市=${opts.city} 上限=${opts.maxCount}`);
  log(`保存目录：Downloads/${folder}/`);

  try {
    // 1. open Boss tab
    state.phase = "打开 Boss 直聘";
    notifyState();
    const tab = await chrome.tabs.create({ url: "https://www.zhipin.com/", active: true });
    state.tabId = tab.id;
    state.windowId = tab.windowId;
    await waitTabComplete(tab.id);
    await ensureContentReady(tab.id);

    // 2. wait for user login
    state.phase = "等待登录";
    notifyState();
    log("请在打开的页面中手动登录…");
    while (true) {
      if (state.stopRequested) throw new Error("用户已停止");
      const html = await sendToTab(tab.id, { type: "CHECK_RISK" }).catch(() => ({}));
      // We can't reliably detect logged-in state from content alone; use a
      // heuristic: navigate to user center cookie check via a probe URL.
      const loggedIn = await probeLoggedIn(tab.id);
      if (loggedIn) break;
      await sendToTab(tab.id, { type: "SHOW_STATUS", text: "请登录 Boss 直聘以继续采集", cls: "paused" }).catch(() => {});
      await sleep(2000);
    }
    await sendToTab(tab.id, { type: "HIDE_BANNER" }).catch(() => {});
    log("✅ 检测到已登录");

    // 3. navigate to search ——
    // 关键：实测发现 Boss 多词搜索（如 "智谱华章 数据标注"）不是严格 AND，
    // 反而会把"智谱华章"稀释掉，返回其他公司的"数据标注"岗位。
    // 所以填了公司就只搜公司名，让 Boss 拉出该公司全量岗位，再在客户端按关键词筛标题。
    state.phase = "搜索岗位";
    notifyState();
    const searchQuery = opts.company || opts.keyword;
    const searchUrl = buildSearchUrl(searchQuery, opts.city);
    log(`搜索查询词：「${searchQuery}」${opts.company ? "（只搜公司名，避免 Boss 多词稀释；关键词留到客户端筛标题）" : ""}`);
    log(`跳转搜索页：${searchUrl}`);
    await chrome.tabs.update(tab.id, { url: searchUrl });
    await waitTabComplete(tab.id);
    log(`搜索页已加载，等待列表渲染…`);
    await randSleep(2500, 4500);
    await guardRisk();
    await persistState();

    // 4. scrape list (with slow scroll) — request more than target to cover salary filter loss
    state.phase = "浏览列表";
    notifyState();
    let items = [];
    while (true) {
      if (state.stopRequested) throw new Error("用户已停止");
      // 填了公司时，搜索词是公司名 → 客户端要筛标题，需要捞到尽可能多的卡片才有命中机会
      // 没填公司时，Boss 已经按关键词筛过，2× 上限就够
      const maxNeeded = opts.company
        ? 300                                          // 公司视图：尽量翻满
        : Math.max(opts.maxCount * 2, 30);
      // 关键优化：让 content 在累积到 maxCount + 备份后立刻停止翻页，
      // 不再傻乎乎滚完全部 300 条才返回。备份 +3 是给详情阶段（薪资/城市）可能失败留余地。
      const minMatches = opts.maxCount + 3;
      const matchKeyword = opts.company ? (opts.keyword || "") : ""; // 没填公司时 Boss 已经按关键词搜过，不用客户端再筛
      const listResp = await sendToTab(tab.id, {
        type: "SCRAPE_LIST",
        maxNeeded,
        fallbackQuery: searchQuery,
        matchCompany: opts.company || "",
        matchKeyword,
        minMatches,
      }, { timeoutMs: 240000 });
      if (!listResp || !listResp.ok) throw new Error("列表抓取失败：" + (listResp && listResp.error));
      items = listResp.items || [];
      log(`列表抓取：${items.length} 条`);
      if (items.length > 0) break;
      // empty list = either page hasn't rendered, structure changed, or login wall.
      // Don't silently finish — pause and let the user check.
      const risk = await checkRisk();
      await pauseForUser(risk || "未抓到岗位卡片，请检查页面是否已正确加载（可能登录失效 / 城市错误 / Boss 改了页面结构），处理后点继续重试");
      if (state.stopRequested) throw new Error("用户已停止");
    }

    // local pre-filter using list-card salary text
    const wantMin = opts.salaryMin || 0;
    const wantMax = opts.salaryMax || 0;
    // diagnostic: sample salary + city texts so we can see what selectors actually returned
    const sample = items.slice(0, 5).map(it => `"${it.salaryText || "<空>"}"`).join(" | ");
    log(`薪资样本（前 5）：${sample}`);
    const citySample = items.slice(0, 5).map(it => `"${it.city || "<空>"}"`).join(" | ");
    log(`城市样本（前 5）：${citySample}`);

    // 保留原始 items 一份用于诊断
    const itemsBeforeFilter = items.slice();

    // 公司过滤：填了公司名时按公司过滤一遍（列表 company 字段为空时保留至详情复检）
    if (opts.company) {
      const beforeCo = items.length;
      const droppedCo = [];
      items = items.filter(it => {
        const ok = companyMatches(it.company, opts.company, false);
        if (!ok && droppedCo.length < 6) droppedCo.push(`${it.company || "<空>"}|${it.title || ""}`);
        return ok;
      });
      log(`公司过滤后：${items.length} 条（丢 ${beforeCo - items.length} 条非"${opts.company}"卡片）`);
      if (droppedCo.length) log(`  被剔除样本：${droppedCo.join(" / ")}`);
    }

    // 岗位关键词过滤（仅在搜索词用的是公司名时启用——此时 Boss 没按关键词筛过，要客户端补一刀）
    if (opts.company && opts.keyword) {
      const beforeK = items.length;
      const droppedK = [];
      const segs = explainKeywordSegments(opts.keyword);
      items = items.filter(it => {
        const ok = titleMatchesKeyword(it.title, opts.keyword);
        if (!ok && droppedK.length < 6) droppedK.push(it.title);
        return ok;
      });
      log(`岗位关键词过滤后：${items.length} 条（关键词"${opts.keyword}"拆成【${segs}】，命中任一分词即通过，丢 ${beforeK - items.length} 条）`);
      if (droppedK.length) log(`  被剔除样本：${droppedK.join(" / ")}`);

      // 精准诊断：对剔掉的卡片说明原因
      const segArr = segs.split(" + ").filter(Boolean);
      const finalUrls = new Set(items.map(it => it.url));
      const droppedDiag = itemsBeforeFilter.filter(it => !finalUrls.has(it.url));
      if (droppedDiag.length) {
        // 统计：标题完全不含任一分词 vs 公司不匹配
        const noKw = droppedDiag.filter(it => {
          if (!it.title) return false;
          return !segArr.some(s => it.title.includes(s));
        });
        if (noKw.length === droppedDiag.length) {
          log(`🔍 诊断：剔掉的 ${droppedDiag.length} 条全部因为「标题里一个分词都没有」，没有被误杀。`);
        } else {
          log(`🔍 诊断：剔掉的 ${droppedDiag.length} 条里，${droppedDiag.length - noKw.length} 条本身含有关键词分词但还是被剔了——可能是其他过滤导致。`);
        }
      }
    }

    // 城市过滤：Boss 搜索结果末尾常追加「猜你喜欢/推荐岗位」，不受 city URL 参数限制，
    // 会把外地公司（武汉/杭州/宁波 等）混进来。这里按卡片 city 前缀严格过滤掉。
    if (opts.city && opts.city !== "全国") {
      const beforeC = items.length;
      const emptyCityCount = items.filter(it => !it.city).length;
      const dropped = [];
      items = items.filter(it => {
        const ok = cityMatches(it.city, opts.city, false); // lenient: 未取到 city 时保留到详情复检
        if (!ok && dropped.length < 6) dropped.push(`${it.city || "<空>"}|${it.title || ""}`);
        return ok;
      });
      log(`城市过滤后：${items.length} 条（丢 ${beforeC - items.length} 条非"${opts.city}"卡片；其中 ${emptyCityCount} 条 city 字段为空，已保留至详情复检）`);
      if (dropped.length) log(`  被剔除样本：${dropped.join(" / ")}`);
      if (emptyCityCount === beforeC) {
        log(`⚠ 列表卡片的城市字段全部为空，可能 Boss 改了 DOM，已跳过列表城市过滤，全部进入详情阶段。`);
      }
    }

    if (wantMin || wantMax) {
      const before = items.length;
      items = items.filter(it => salaryOverlaps(it.salaryText, wantMin, wantMax));
      log(`列表卡片初筛后：${items.length} 条（前 ${before} 条，丢 ${before - items.length} 条；未取到薪资的已保留至详情复检）`);
    }
    items = items.slice(0, Math.max(opts.maxCount * 2, opts.maxCount));

    // 5. iterate detail pages
    state.phase = "逐条采集";
    notifyState();
    for (let i = 0; i < items.length && state.collected < opts.maxCount; i++) {
      if (state.stopRequested) { log("用户已停止"); break; }
      const it = items[i];
      log(`(${i + 1}/${items.length}) 进入详情：${it.title || it.url}`);
      try {
        await navigateTab(tab.id, it.url);
        await ensureContentReady(tab.id);

        let risk = await checkRisk();
        if (risk) await pauseForUser(risk);

        const detailResp = await sendToTab(tab.id, { type: "SCRAPE_DETAIL" }, { timeoutMs: 60000 });
        if (!detailResp || !detailResp.ok) throw new Error("详情抓取失败：" + (detailResp && detailResp.error));
        const detail = detailResp.data;

        // strict at detail stage: we have full info, so missing salary = skip
        if (!salaryOverlapsStrict(detail.salary || it.salaryText, wantMin, wantMax)) {
          log(`  · 薪资 "${detail.salary || it.salaryText || "<空>"}" 不在范围 [${wantMin || 0}-${wantMax || "∞"}]K，跳过`);
          await randSleep(1500, 3000);
          continue;
        }

        // 公司兜底校验：列表/详情任一端拿到的公司命中即可；两端都没拿到则放行
        // （避免列表 company 字段为空就误杀整批）。任一端明确指向其他公司就跳过。
        if (opts.company) {
          const knownCompanies = [detail.company, it.company].filter(Boolean);
          const companyOk =
            knownCompanies.length === 0 ||
            knownCompanies.some(c => companyMatches(c, opts.company, true));
          if (!companyOk) {
            log(`  · 公司 "${detail.company || it.company || "<空>"}" 与 "${opts.company}" 不符，跳过`);
            await randSleep(1500, 3000);
            continue;
          }
        }

        // 岗位关键词兜底校验：填了公司+关键词时，详情标题必须命中所有拆分词
        if (opts.company && opts.keyword) {
          const detailTitle = detail.title || it.title || "";
          if (detailTitle && !titleMatchesKeyword(detailTitle, opts.keyword)) {
            log(`  · 标题 "${detailTitle}" 不含关键词 "${opts.keyword}"（拆词：${explainKeywordSegments(opts.keyword)}），跳过`);
            await randSleep(1500, 3000);
            continue;
          }
        }

        // 城市兜底校验：列表/详情任一端拿到的 city 命中即可；两端都没拿到则放行
        // （避免 Boss 改 DOM 时全军覆没）。任一边明确指向其他城市就跳过。
        const knownCities = [detail.city, it.city].filter(Boolean);
        const detailCityOk =
          (!opts.city || opts.city === "全国") ||
          knownCities.length === 0 ||
          knownCities.some(c => cityMatches(c, opts.city, true));
        if (!detailCityOk) {
          log(`  · 城市 "${detail.city || it.city || "<空>"}" 与 "${opts.city}" 不符，跳过`);
          await randSleep(1500, 3000);
          continue;
        }

        // screenshot
        const shotResp = await sendToTab(tab.id, { type: "CAPTURE_FULL_PAGE" }, { timeoutMs: 120000 });
        if (!shotResp || !shotResp.ok) throw new Error("截图失败：" + (shotResp && shotResp.error));
        const filename = `${String(state.collected + 1).padStart(3, "0")}_${sanitizeFilename(detail.company)}_${sanitizeFilename(detail.title)}.png`;
        const screenshotRel = `screenshots/${filename}`;
        await download(folder, screenshotRel, shotResp.dataUrl);

        state.results.push({
          ...detail,
          salaryListText: it.salaryText,
          screenshotPath: `${folder}/${screenshotRel}`,
          capturedAt: new Date().toISOString(),
        });
        state.collected++;
        notifyState();
        await persistState();
        log(`  ✓ 已采集（${state.collected}/${opts.maxCount}）：${detail.title} @ ${detail.company}${detail.hrName ? `  · HR ${detail.hrName}` : ""}`);

        await randSleep(5000, 9000);
      } catch (err) {
        log(`  ⚠ 跳过：${err.message || err}`);
        await randSleep(2000, 4000);
      }
    }

    // 6. write XLSX
    state.phase = "生成 Excel";
    notifyState();
    const xlsxBytes = buildXlsx({
      sheetName: "岗位列表",
      columns: [
        { key: "title", header: "岗位名称", width: 28 },
        { key: "company", header: "公司名称", width: 28 },
        { key: "salary", header: "薪资", width: 14 },
        { key: "city", header: "城市", width: 12 },
        { key: "experience", header: "经验", width: 12 },
        { key: "education", header: "学历", width: 12 },
        { key: "hrName", header: "招聘人", width: 14 },
        { key: "hrStatus", header: "HR 状态", width: 14 },
        { key: "jd", header: "岗位 JD", width: 60 },
        { key: "companyInfo", header: "公司信息", width: 40 },
        { key: "url", header: "岗位链接", width: 50 },
        { key: "screenshotPath", header: "截图路径", width: 50 },
        { key: "capturedAt", header: "采集时间", width: 22 },
      ],
      rows: state.results.map(r => ({
        title: r.title,
        company: r.company,
        salary: r.salary,
        city: r.city,
        experience: r.experience,
        education: r.education,
        hrName: r.hrName,
        hrStatus: r.hrStatus,
        jd: r.jd,
        companyInfo: r.companyInfo,
        url: { text: r.url, hyperlink: r.url },
        screenshotPath: r.screenshotPath,
        capturedAt: r.capturedAt,
      })),
    });
    const xlsxUrl = uint8ToDataUrl(xlsxBytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    await download(folder, `boss_${sanitizeFilename(opts.keyword)}_${ymdhms()}.xlsx`, xlsxUrl);

    // 7. write log
    const logText = state.recentLogs.join("\n");
    await download(folder, `collection.log`, textToDataUrl(logText));

    state.phase = "完成";
    state.lastFinishedAt = Date.now();
    log(`✅ 任务完成，共采集 ${state.collected} 条`);
  } catch (err) {
    state.lastError = err && err.message || String(err);
    log("❌ 错误：" + state.lastError);
  } finally {
    state.running = false;
    state.paused = false;
    notifyState();
    if (state.tabId) {
      try { await sendToTab(state.tabId, { type: "HIDE_BANNER" }); } catch (_) {}
    }
  }
}

function ymdhms() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function probeLoggedIn(tabId) {
  // Check via cookies: Boss sets `bst` / `wt2` / `geek_zp_token` etc. after login.
  try {
    const cookies = await chrome.cookies.getAll({ domain: ".zhipin.com" });
    const names = new Set(cookies.map(c => c.name));
    return names.has("geek_zp_token") || names.has("wt2") || names.has("bst");
  } catch (_) {
    return false;
  }
}
