// Content script: runs on www.zhipin.com pages. Receives instructions from
// the service worker and operates the DOM (search, scroll, scrape, stitch
// screenshots). Stays defensive: Boss frequently changes selectors, so every
// extraction tries multiple candidates and falls back to text mining.

(() => {
  if (window.__bossCollectorInjected) return;
  window.__bossCollectorInjected = true;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const randSleep = (min, max) => sleep(min + Math.random() * (max - min));

  // ---------- keepalive: hold a long-lived port to the SW so it isn't evicted ----------
  // Chrome >=110 keeps the SW alive while a port is open. We also reconnect
  // every ~4 min as a safety net against older quirks.
  let keepAlivePort = null;
  function connectKeepAlive() {
    try {
      keepAlivePort = chrome.runtime.connect({ name: "boss-keepalive" });
      keepAlivePort.onDisconnect.addListener(() => {
        keepAlivePort = null;
        setTimeout(connectKeepAlive, 500);
      });
    } catch (_) {
      setTimeout(connectKeepAlive, 1000);
    }
  }
  connectKeepAlive();
  setInterval(() => {
    try { keepAlivePort && keepAlivePort.disconnect(); } catch (_) {}
    keepAlivePort = null;
    connectKeepAlive();
  }, 4 * 60 * 1000);

  function logBg(line) {
    try { chrome.runtime.sendMessage({ type: "CONTENT_LOG", line }).catch(() => {}); } catch (_) {}
  }

  // ---------- banner / risk detection ----------
  function ensureBanner() {
    let el = document.getElementById("boss-collector-banner");
    if (!el) {
      el = document.createElement("div");
      el.id = "boss-collector-banner";
      document.documentElement.appendChild(el);
    }
    return el;
  }
  function showBanner(text, cls = "") {
    const el = ensureBanner();
    el.className = cls;
    el.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = text;
    el.appendChild(span);
  }
  function showBannerWithResume(text) {
    const el = ensureBanner();
    el.className = "paused";
    el.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = text;
    const btn = document.createElement("button");
    btn.textContent = "已处理，继续";
    btn.onclick = () => {
      chrome.runtime.sendMessage({ type: "USER_RESUMED" });
      hideBanner();
    };
    el.appendChild(span);
    el.appendChild(btn);
  }
  function hideBanner() {
    const el = document.getElementById("boss-collector-banner");
    if (el) el.remove();
  }

  function detectRiskOrLogin() {
    const html = document.body && document.body.innerText || "";
    if (/验证码|安全验证|滑动验证|拖动滑块/.test(html)) return "验证码";
    if (/请先登录|登录后查看|登录\/注册/.test(html)) return "登录失效";
    if (/访问过于频繁|稍后再试|系统繁忙|被限制/.test(html)) return "风控提示";
    return null;
  }

  // ---------- scraping helpers ----------
  function text(el) {
    return el ? (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ") : "";
  }
  function pickText(root, selectors) {
    for (const sel of selectors) {
      const n = root.querySelector(sel);
      if (n && text(n)) return text(n);
    }
    return "";
  }
  function pickBlock(root, selectors) {
    for (const sel of selectors) {
      const n = root.querySelector(sel);
      if (n && (n.innerText || "").trim()) return (n.innerText || "").trim();
    }
    return "";
  }

  function parseSalaryRange(s) {
    if (!s) return null;
    // Patterns: "15-30K", "15-30K·14薪", "面议", "1.5-3万", "200-300元/天"
    s = s.replace(/\s/g, "");
    let m = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*[Kk千]/);
    if (m) return { min: parseFloat(m[1]), max: parseFloat(m[2]) };
    m = s.match(/(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*[万w]/);
    if (m) return { min: parseFloat(m[1]) * 10, max: parseFloat(m[2]) * 10 };
    m = s.match(/(\d+(?:\.\d+)?)\s*[Kk千]/);
    if (m) return { min: parseFloat(m[1]), max: parseFloat(m[1]) };
    return null;
  }

  function scrapeList() {
    const items = [];
    const seen = new Set();
    const pushItem = (card, a) => {
      const href = a.href || a.getAttribute("href");
      if (!href || !/job_detail|\/jobs\//.test(href)) return;
      const url = href.startsWith("http") ? href : new URL(href, location.origin).href;
      if (seen.has(url)) return;
      seen.add(url);
      const scope = card || a.closest("li, div") || a;
      // salaryText: try named selectors first, then regex-scan the scope text
      // for any "10-15K" / "10-15K·14薪" / "1.5-3万" pattern (Boss occasionally
      // renames the salary span — fallback keeps us robust).
      let salaryText = pickText(scope, [".salary", ".job-limit .red", "[class*='salary']", "[class*='Salary']", "span.red"]);
      if (!salaryText && scope) {
        const scopeText = (scope.innerText || "").replace(/\s+/g, " ");
        const m = scopeText.match(/\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*[KkKk千万wW][^\s,，;；]*/);
        if (m) salaryText = m[0];
      }
      items.push({
        url,
        title: pickText(scope, [".job-name", ".job-title", "span.job-name", "[class*='job-name']", "[class*='job-title']"]) || text(a),
        salaryText,
        company: pickText(scope, [".company-name", "h3.company-name a", ".company-text .name", "[class*='company-name']"]),
        city: pickText(scope, [".job-area", ".job-area-wrapper", ".job-pub-city", "[class*='job-area']"]),
      });
    };

    // Pass 1: named card wrappers (preferred — best field locality)
    document.querySelectorAll(LIST_CARD_SELECTOR).forEach(card => {
      const a = card.querySelector('a.job-card-left, a[href*="/job_detail/"], a[ka^="search_list"]') || card.querySelector("a");
      if (a) pushItem(card, a);
    });

    // Pass 2: fallback — any job link on the page (in case Boss renamed cards)
    if (items.length === 0) {
      document.querySelectorAll(JOB_LINK_SELECTOR).forEach(a => pushItem(null, a));
    }

    // Pass 3: 公司聚焦视图兜底——左侧岗位卡片没有 href，全靠点击事件。
    // 从 data-jobid / data-job-id / data-securityid 等属性里挖 job ID 重建详情 URL。
    if (items.length === 0) {
      const seenIds = new Set();
      document.querySelectorAll(
        "[data-jobid], [data-job-id], [data-securityid], [data-security-id], li[ka*='job'], div[ka*='job']"
      ).forEach(el => {
        const jobId =
          el.getAttribute("data-jobid") ||
          el.getAttribute("data-job-id") ||
          el.getAttribute("data-jid");
        const securityId =
          el.getAttribute("data-securityid") ||
          el.getAttribute("data-security-id");
        if (!jobId || !/^[a-zA-Z0-9_-]+$/.test(jobId)) return;
        if (seenIds.has(jobId)) return;
        seenIds.add(jobId);
        const url = `https://www.zhipin.com/job_detail/${jobId}.html${securityId ? `?securityId=${securityId}` : ""}`;
        // 用一个 fake anchor 复用 pushItem 的字段抓取逻辑
        const fakeA = { href: url, getAttribute: () => url };
        pushItem(el, fakeA);
      });
      if (items.length > 0) {
        logBg(`公司聚焦视图：从 data-jobid 挖出 ${items.length} 个岗位`);
      }
    }

    return items;
  }

  const LIST_CARD_SELECTOR = ".job-card-wrapper, .job-list-box .job-card-box, ul.job-list-box li, .job-primary, li[class*=\"job-card\"], div[class*=\"job-card\"]";
  const JOB_LINK_SELECTOR = 'a[href*="/job_detail/"], a[href*="/jobs/"]';

  async function waitForListReady(timeoutMs = 30000, fallbackQuery = "") {
    // The /web/geek/job page is an SPA — `complete` fires before the job cards
    // are actually in the DOM. Poll until any job_detail link shows up anywhere
    // on the page (more forgiving than matching a specific card wrapper).
    const start = Date.now();
    let lastLog = 0;
    let triggeredManual = false;
    while (Date.now() - start < timeoutMs) {
      const risk = detectRiskOrLogin();
      if (risk) { logBg(`列表等待中检测到：${risk}`); return false; }
      const links = document.querySelectorAll(JOB_LINK_SELECTOR);
      if (links.length > 0) {
        logBg(`列表已渲染：发现 ${links.length} 个岗位链接`);
        return true;
      }
      // 8 秒后还没出来 → URL 触发可能没生效，主动点搜索按钮（一次性兜底）
      if (!triggeredManual && Date.now() - start > 8000) {
        triggeredManual = true;
        logBg(`⏱ 等待 8s 仍无岗位链接，主动触发搜索按钮…`);
        await triggerSearchManually(fallbackQuery);
        await sleep(2000);
      }
      if (Date.now() - lastLog > 5000) {
        logBg(`等待列表渲染… url=${location.pathname} body长度=${(document.body && document.body.innerText || "").length}`);
        lastLog = Date.now();
      }
      await sleep(500);
    }
    logBg(`等待列表超时（${timeoutMs}ms 内未发现 job_detail 链接）`);
    // Dump diagnostics: what IS on the page?
    try {
      const allLinks = Array.from(document.querySelectorAll("a")).slice(0, 80);
      const hrefs = allLinks.map(a => (a.getAttribute("href") || "").slice(0, 100)).filter(Boolean);
      const sample = hrefs.slice(0, 15);
      logBg(`诊断 url=${location.href}`);
      logBg(`诊断 页面共 ${document.querySelectorAll("a").length} 个 <a>，前 15 个 href：`);
      sample.forEach((h, i) => logBg(`  [${i}] ${h}`));
      const txt = (document.body && document.body.innerText || "").slice(0, 300).replace(/\s+/g, " ");
      logBg(`诊断 body 前 300 字：${txt}`);
    } catch (e) {
      logBg(`诊断收集失败：${e.message || e}`);
    }
    return false;
  }

  // 找到真正可滚动的内层容器（Boss 列表常在子 div 里，window 滚动触发不了 lazy-load）
  function findScrollableContainers() {
    const containers = [];
    const winScroller = document.scrollingElement || document.documentElement;
    containers.push(winScroller);
    // 优先候选：含 job-list / search-job 等关键词的容器；再加任意 overflow:auto/scroll 的大块
    const named = document.querySelectorAll(
      ".job-list-box, .job-list, [class*='job-list'], .search-job-result, .search-job-result-list, .left-content, main, #wrap"
    );
    for (const el of named) {
      if (!containers.includes(el) && el.scrollHeight > el.clientHeight + 50) {
        containers.push(el);
      }
    }
    // 兜底：扫所有 overflow:auto/scroll 的元素
    if (containers.length < 2) {
      const all = document.querySelectorAll("div, section, main");
      for (const el of all) {
        if (containers.length >= 4) break;
        if (containers.includes(el)) continue;
        const style = getComputedStyle(el);
        const overflowY = style.overflowY;
        if ((overflowY === "auto" || overflowY === "scroll") &&
            el.scrollHeight > el.clientHeight + 200 &&
            el.clientHeight > 300) {
          containers.push(el);
        }
      }
    }
    return containers;
  }

  // 找到「下一页」按钮并点击；返回 true=成功点击且未禁用
  async function clickNextPage() {
    // 优先级 1：Boss 常用的明确选择器
    let next = document.querySelector(
      "a[ka='page_next'], a.next, .options-pages .next, .pagination-next, button.next"
    );
    // 优先级 2：按文字匹配「下一页」/「下页」/「›」
    if (!next) {
      next = Array.from(document.querySelectorAll("a, button, li, span"))
        .find(el => /^(下一页|下页|›|»)$/.test((el.innerText || "").trim()));
    }
    if (!next) return false;
    // 检查是否禁用
    const cls = (next.getAttribute("class") || "").toLowerCase();
    const disabled =
      cls.includes("disabled") ||
      cls.includes("no-more") ||
      next.getAttribute("aria-disabled") === "true" ||
      next.hasAttribute("disabled");
    if (disabled) {
      logBg(`下一页按钮已禁用，到底了`);
      return false;
    }
    try {
      next.scrollIntoView({ block: "center", behavior: "auto" });
      await sleep(400);
      next.click();
      logBg(`已点击下一页（${(next.innerText || next.className || "").slice(0, 20)}）`);
      return true;
    } catch (e) {
      logBg(`点击下一页异常：${e.message || e}`);
      return false;
    }
  }

  // 简易匹配判定（仅用于决定是否提前停止滚动；实际严格过滤在 background 端）
  function buildMatchPredicate(matchCompany, matchKeyword) {
    const normC = (s) => String(s || "")
      .replace(/(股份)?有限(责任)?公司$|集团$|科技$|信息$|网络$/g, "")
      .replace(/[\s·,，、|/\\\-（）()]+/g, "")
      .toLowerCase();
    const normT = (s) => String(s || "")
      .replace(/[\s·,，、|/\\\-（）()【】《》［］\[\]'"·]+/g, "")
      .toLowerCase();
    const wantC = normC(matchCompany);
    // 关键词拆词，跟 background 端 titleMatchesKeyword 保持一致
    let segments = [];
    if (matchKeyword) {
      if (/\s/.test(matchKeyword)) {
        segments = matchKeyword.split(/\s+/).map(s => normT(s)).filter(Boolean);
      } else {
        const k = normT(matchKeyword);
        if (k.length === 4 && /^[一-鿿]+$/.test(k)) {
          segments = [k.slice(0, 2), k.slice(2, 4)];
        } else if (k) {
          segments = [k];
        }
      }
    }
    if (!wantC && !segments.length) return null;
    return (it) => {
      if (wantC) {
        const t = normC(it.company);
        if (t && !(t.includes(wantC) || wantC.includes(t))) return false;
      }
      if (segments.length) {
        const t = normT(it.title);
        // OR 语义：标题命中任一分词即可
        if (t && !segments.some(s => t.includes(s))) return false;
      }
      return true;
    };
  }

  async function scrollListSlowly(maxNeeded, opts = {}) {
    const { matchCompany = "", matchKeyword = "", minMatches = 0 } = opts;
    const matchFn = buildMatchPredicate(matchCompany, matchKeyword);
    const containers = findScrollableContainers();
    logBg(
      `找到 ${containers.length} 个可滚动容器，开始翻页（目标 ${maxNeeded} 条` +
      (minMatches ? `，命中 ${minMatches} 条即可提前停止` : "") + `）`
    );
    // 跨页累积，按 url 去重（scrapeList 内部只去重当页）
    const accumulated = new Map();
    let last = -1;
    let stable = 0;
    let pagesNavigated = 0;
    const MAX_ITER = 150;
    const MAX_PAGES = 20;
    for (let i = 0; i < MAX_ITER; i++) {
      const items = scrapeList();
      for (const it of items) {
        if (!accumulated.has(it.url)) accumulated.set(it.url, it);
      }
      // 提前停止：已经攒够匹配的候选了
      if (matchFn && minMatches > 0) {
        const matched = Array.from(accumulated.values()).filter(matchFn).length;
        if (matched >= minMatches) {
          logBg(`轮 ${i} 已命中 ${matched} 个候选（≥${minMatches}），提前停止滚动`);
          break;
        }
      }
      if (accumulated.size >= maxNeeded) {
        logBg(`轮 ${i} 累积 ${accumulated.size} 条，达到目标`);
        break;
      }
      if (accumulated.size === last) {
        stable++;
        if (stable >= 4) {
          // 滚不动了 → 试着点下一页
          if (pagesNavigated < MAX_PAGES) {
            logBg(`轮 ${i} 累积 ${accumulated.size} 条，滚动稳定，尝试翻下一页…`);
            const clicked = await clickNextPage();
            if (clicked) {
              pagesNavigated++;
              stable = 0;
              await randSleep(3000, 5000); // 等下一页渲染
              continue;
            }
            logBg(`没有"下一页"可点，停止`);
          }
          break;
        }
      } else {
        stable = 0;
        last = accumulated.size;
        // 每 2 轮报一次进度（更密），并附最近抓到的 3 个标题+公司，方便对照浏览器所见
        if (i % 2 === 0 && i > 0) {
          const all = Array.from(accumulated.values());
          const matched = matchFn ? all.filter(matchFn).length : 0;
          const tail = all.slice(-3).map(it =>
            `"${(it.title || "?").slice(0, 30)}"@${(it.company || "?").slice(0, 12)}`
          ).join(" | ");
          logBg(`轮 ${i}：累积 ${accumulated.size} (${pagesNavigated} 页) · 命中 ${matched} · 最近抓到: ${tail}`);
        }
      }
      // 多容器同时滚
      for (const c of containers) {
        try {
          const step = Math.max(c.clientHeight * 0.8, 600);
          c.scrollBy({ top: step, behavior: "auto" });
        } catch (_) {}
      }
      // 每 6 轮拉到底
      if (i > 0 && i % 6 === 0) {
        for (const c of containers) {
          try { c.scrollTop = c.scrollHeight; } catch (_) {}
        }
      }
      await randSleep(2000, 3500);
    }
    logBg(`scrollListSlowly 结束：累积 ${accumulated.size} 条，翻过 ${pagesNavigated} 页`);
    return Array.from(accumulated.values());
  }

  async function waitForDetailReady(timeoutMs = 20000) {
    const start = Date.now();
    let lastLog = 0;
    while (Date.now() - start < timeoutMs) {
      const risk = detectRiskOrLogin();
      if (risk) { logBg(`详情等待中检测到：${risk}`); return false; }
      // ready 信号：任何标题节点 + 任何含 K/千/万 的薪资文本
      const hasTitle = !!root_query([
        ".job-banner h1", ".job-banner .name", "h1.name", ".job-name",
        "[class*='job-name']", ".info-primary h1", "h1"
      ]);
      const bodyText = (document.body && document.body.innerText || "");
      const hasSalary = /\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*[Kk千万wW]/.test(bodyText);
      const hasJDAnchor = /职位描述|岗位职责|岗位描述|工作内容|任职要求/.test(bodyText);
      if (hasTitle && (hasSalary || hasJDAnchor)) {
        logBg(`详情已渲染 (title=${hasTitle ? "✓" : "✗"} salary=${hasSalary ? "✓" : "✗"} jd=${hasJDAnchor ? "✓" : "✗"})`);
        return true;
      }
      if (Date.now() - lastLog > 4000) {
        logBg(`等待详情渲染… url=${location.pathname} bodyLen=${bodyText.length} hasTitle=${hasTitle}`);
        lastLog = Date.now();
      }
      await sleep(500);
    }
    logBg(`详情等待超时（${timeoutMs}ms 内未就绪）`);
    return false;
  }
  function root_query(selectors) {
    for (const s of selectors) {
      const n = document.querySelector(s);
      if (n && (n.innerText || n.textContent || "").trim()) return n;
    }
    return null;
  }

  function scrapeDetail() {
    const root = document;

    // ---------------- title ----------------
    let title = pickText(root, [
      ".job-banner .name h1",
      ".job-banner h1",
      ".job-primary .name h1",
      "h1.name",
      ".name h1",
      ".job-name",
      "[class*='job-name']",
      "[class*='jobName']",
      ".info-primary h1",
      ".info-primary .name",
      "h1",
    ]);

    // ---------------- salary ----------------
    let salary = pickText(root, [
      ".job-banner .salary",
      ".job-primary .salary",
      ".salary",
      "[class*='salary']",
      "[class*='Salary']",
      "span.red",
    ]);
    // text-mining fallback: scan banner / primary block for a "10-20K" pattern
    if (!salary) {
      const scope = root.querySelector(".job-banner, .info-primary, .job-primary, .job-detail") || document.body;
      if (scope) {
        const t = (scope.innerText || "").replace(/\s+/g, " ");
        const m = t.match(/\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*[KkKk千万wW][^\s,，;；·\|]*/);
        if (m) salary = m[0];
      }
    }

    // ---------------- company ----------------
    // 公司名候选必须 ≥3 字符、不是泛标签词，且 != 岗位标题
    const isLikelyCompany = (s) => {
      if (!s || typeof s !== "string") return false;
      s = s.trim();
      if (s.length < 3 || s.length > 50) return false;
      if (s === title) return false;
      // 黑名单：纯标签、操作词、状态词
      const BAD = /^(公司|进入公司|公司主页|公司介绍|公司简介|公司信息|查看|更多|官网|首页|招聘中|查看全部|展开)$/;
      if (BAD.test(s)) return false;
      return true;
    };
    let company = "";
    // a) 带 ka 锚点的 a 标签
    const kaAnchors = root.querySelectorAll(
      'a[ka="job-detail-company_name"], a[ka="job_detail_company"], a[ka*="company_name"], a[ka*="company-name"]'
    );
    for (const a of kaAnchors) {
      const t = text(a);
      if (isLikelyCompany(t)) { company = t; break; }
    }
    // b) 链接到公司主页 /gongsi/ 的 a 标签，挑文本最长的（短的多半是"公司"两字的图标链接）
    if (!company) {
      const gongsiAnchors = Array.from(root.querySelectorAll(
        'a[href*="/gongsi/"], a[href*="/company/"]'
      )).map(a => text(a)).filter(isLikelyCompany);
      if (gongsiAnchors.length) {
        gongsiAnchors.sort((a, b) => b.length - a.length);
        company = gongsiAnchors[0];
      }
    }
    // c) 公司信息侧栏的命名节点
    if (!company) {
      const cand = pickText(root, [
        ".sider-company .company-info .name",
        ".sider-company a.name",
        ".company-info-box .name",
        ".job-company .company-name",
        ".company-name",
        "[class*='companyName']",
        "[class*='company-name']",
      ]);
      if (isLikelyCompany(cand)) company = cand;
    }
    // d) 从"公司介绍"区域的标题里挖
    if (!company) {
      const headers = Array.from(root.querySelectorAll("h2, h3, h4, .name, [class*='company']"));
      for (const h of headers) {
        const t = text(h);
        if (isLikelyCompany(t) && /(公司|集团|股份|有限|科技|信息|网络|文化|传媒|教育|医疗|金融)/.test(t)) {
          company = t; break;
        }
      }
    }
    // e) 兜底：document.title 通常是 "岗位 - 公司名 - Boss直聘"
    if (!company) {
      const t = (document.title || "").replace(/[【\[].*?[】\]]/g, "").trim();
      // 取中间段：用 "-" 或 "_" 或 "｜" 切，过滤掉包含"招聘""boss"等词的段
      const segs = t.split(/[-_|｜・]/).map(s => s.trim()).filter(Boolean);
      for (const seg of segs) {
        if (/boss|招聘|直聘|zhipin/i.test(seg)) continue;
        if (seg === title || seg.includes(title) || (title && title.includes(seg))) continue;
        if (isLikelyCompany(seg)) { company = seg; break; }
      }
    }

    // ---------------- city / experience / education ----------------
    let city = "", experience = "", education = "";
    // 收集所有可能的"标签文本"候选块
    const tagScopes = [
      ".job-banner .info-primary",
      ".job-banner .job-info",
      ".job-primary .info-primary",
      ".info-primary",
      ".job-banner",
      ".job-primary",
    ];
    let tagText = "";
    for (const sel of tagScopes) {
      const n = root.querySelector(sel);
      if (n) {
        const t = (n.innerText || "").replace(/\s+/g, " ").trim();
        if (t) { tagText = t; break; }
      }
    }
    // 兜底：从整页 body 前 500 字找标签线索
    if (!tagText) tagText = (document.body && document.body.innerText || "").replace(/\s+/g, " ").slice(0, 800);

    if (tagText) {
      // experience
      let m = tagText.match(/(\d+\s*-\s*\d+\s*年|应届(?:生)?|在校(?:生)?|经验不限|不限经验|\d+\s*年(?:以上|以内)?|无经验)/);
      if (m) experience = m[0].replace(/\s/g, "");
      // education
      m = tagText.match(/(博士|硕士|本科|大专|中专|高中|MBA|EMBA|学历不限|不限学历|初中(?:及以下)?)/);
      if (m) education = m[0];
      // city: split and pick the first chinese token that isn't exp/edu and not the title
      // Boss 列表/详情里常见的"假城市"干扰词：最新、急聘、刚刚发布、热招等
      const CITY_BLACKLIST = /^(最新|急聘|热招|新发|刚刚|今日|昨日|本周|本月|发布|更新|招聘中|在招|急招|热门|推荐|猎聘|内推|高薪|双休|包吃|包住|五险一金|远程|实习|兼职|全职|应届|不限|学历|经验|公司|岗位|HR|官方)$/;
      const parts = tagText.split(/[\s,·、\|\/]+/).filter(Boolean);
      for (const p of parts) {
        if (city) break;
        if (p === title || p === company) continue;
        if (CITY_BLACKLIST.test(p)) continue;
        if (/经验|应届|不限|年$|本科|硕士|博士|大专|高中|中专|学历|MBA/.test(p)) continue;
        if (/^\d/.test(p)) continue;
        if (/[KkKk千万]/.test(p)) continue;
        // 2-8 个汉字、且要么以"市/区/州"结尾、要么长度 >= 2
        if (/[市区州县盟旗]$/.test(p)) { city = p; }
        else if (/^[一-龥]{2,6}$/.test(p)) { city = p; }
      }
    }
    if (!city)       city       = pickText(root, [".location-address", ".job-location .text", "[class*='location']", "[class*='Location']"]);
    if (!experience) experience = pickText(root, [".job-banner .text-desc", ".experience", "[class*='experience']"]);
    if (!education) education  = pickText(root, [".degree", ".job-banner .education", "[class*='degree']"]);

    // ---------------- JD ----------------
    let jd = pickBlock(root, [
      ".job-sec-text",
      ".job-detail-section .text",
      ".detail-content .job-sec .text",
      ".job-detail .text",
      "[class*='job-sec-text']",
      "[class*='jobSecText']",
      ".job-sec .text",
      ".job-detail-content",
      "[class*='job-detail'] .text",
    ]);
    // 兜底：找含"职位描述"/"岗位职责"锚点的兄弟/父级文本块
    if (!jd) {
      const headers = Array.from(root.querySelectorAll("h2, h3, h4, div, p, span"))
        .filter(el => /职位描述|岗位职责|岗位描述|工作内容|任职要求|职位详情/.test((el.textContent || "").slice(0, 20)));
      for (const h of headers) {
        // 取兄弟节点 / 父级的下一个块
        let block = h.nextElementSibling;
        while (block && (block.innerText || "").trim().length < 30) block = block.nextElementSibling;
        if (!block && h.parentElement) {
          block = h.parentElement.nextElementSibling;
          while (block && (block.innerText || "").trim().length < 30) block = block.nextElementSibling;
        }
        if (block) {
          const t = (block.innerText || "").trim();
          if (t.length > 30) { jd = t; break; }
        }
      }
    }

    // ---------------- company info ----------------
    let companyInfo = pickBlock(root, [
      ".company-info-box",
      ".sider-company",
      ".job-company-info",
      ".company-info",
      "[class*='company-info']",
      "[class*='companyInfo']",
    ]);
    if (!companyInfo) {
      const headers = Array.from(root.querySelectorAll("h2, h3, h4, div, span"))
        .filter(el => /公司介绍|公司简介|公司信息/.test((el.textContent || "").slice(0, 20)));
      for (const h of headers) {
        let block = h.nextElementSibling || (h.parentElement && h.parentElement.nextElementSibling);
        if (block) {
          const t = (block.innerText || "").trim();
          if (t.length > 20) { companyInfo = t; break; }
        }
      }
    }

    // ---------------- diagnostic: report when fields look fully empty ----------------
    const allEmpty = !title && !salary && !company && !jd;
    if (allEmpty) {
      try {
        const url = location.href;
        const bodyLen = (document.body && document.body.innerText || "").length;
        const head300 = (document.body && document.body.innerText || "").replace(/\s+/g, " ").slice(0, 300);
        // 收集首层有内容的 div class，方便对照修选择器
        const classes = new Set();
        document.querySelectorAll("div[class], section[class], main[class]").forEach(el => {
          const cls = (el.getAttribute("class") || "").trim();
          if (cls && cls.length < 60) classes.add(cls.split(/\s+/)[0]);
        });
        logBg(`详情字段全空 · url=${url} bodyLen=${bodyLen}`);
        logBg(`详情字段全空 · 首段：${head300}`);
        logBg(`详情字段全空 · 顶层 class 样本：${Array.from(classes).slice(0, 30).join(", ")}`);
      } catch (_) {}
    } else if (!title || !salary || !company) {
      logBg(`部分字段缺失 · title=${title ? "✓" : "✗"} salary=${salary ? "✓" : "✗"} company=${company ? "✓" : "✗"} jd=${jd ? "✓" : "✗"}`);
    }

    // ---------------- HR / recruiter ----------------
    // Boss's right-side panel: name, job title, active status (e.g. "刚刚活跃")
    const hr = extractHrInfo(root);

    return {
      title, salary, company,
      city, experience, education,
      jd, companyInfo,
      hrName: hr.name, hrTitle: hr.title, hrStatus: hr.status,
      url: location.href,
    };
  }

  function extractHrInfo(root) {
    let name = "", title = "", status = "";

    // ---- pass 1: direct class hits across many Boss layouts ----
    const NAME_SELECTORS = [
      ".job-boss-info .name",
      ".boss-info .name",
      ".sider-company .boss-info .name",
      ".job-boss-info h2",
      ".job-boss-info .boss-name",
      ".side-bar .name",
      ".side-info .name",
      "[class*='boss-info'] .name",
      "[class*='bossInfo'] .name",
      "[class*='Boss'] .name",
      ".boss-name",
      "[class*='boss-name']",
      "[class*='bossName']",
      "h2.name",
    ];
    const TITLE_SELECTORS = [
      ".job-boss-info .position",
      ".boss-info .position",
      ".sider-company .boss-info .position",
      "[class*='boss-info'] .position",
      "[class*='boss-info'] .post",
      "[class*='bossInfo'] .position",
      "[class*='Boss'] .position",
      ".boss-info .pos",
      ".boss-job",
      "[class*='boss-job']",
    ];
    const STATUS_SELECTORS = [
      ".job-boss-info .boss-active-time",
      ".boss-info .boss-active-time",
      "[class*='boss-active']",
      "[class*='active-time']",
      "[class*='activeTime']",
      "[class*='boss-online']",
    ];
    name   = pickText(root, NAME_SELECTORS);
    title  = pickText(root, TITLE_SELECTORS);
    status = pickText(root, STATUS_SELECTORS);

    // ---- pass 1.5: clean up the captured name ----
    // Boss 现行 DOM 经常把"姓名 招聘职位 活跃状态"塞进同一个 .name 节点。
    // 这里把 name 里残留的活跃状态和职位词剥出来，让 name 只剩纯姓名。
    if (name) {
      const parsed = parseHrLine(name);
      if (parsed.status && !status) status = parsed.status;
      if (parsed.title && !title)  title  = parsed.title;
      if (parsed.name) {
        // 优先用解析出来的姓名（已经剥除职位/状态）
        name = parsed.name;
      } else {
        // 没匹配到职位锚，至少去掉活跃状态后缀
        name = name
          .replace(/(刚刚活跃|在线|\d+\s*分钟前活跃|\d+\s*小时前活跃|\d+\s*天前活跃|本月活跃|本周活跃|月内活跃|周内活跃|今日活跃|活跃于[^\s·,，;；]{1,12})/g, "")
          .replace(/[\s·,，、|/\\]+$/g, "")
          .trim();
      }
    }

    // ---- pass 2: hunt by structural cues ----
    if (!name) {
      // any container whose class contains "boss" (case-insensitive)
      const bossNodes = root.querySelectorAll("[class*='boss' i], [class*='Boss']");
      for (const n of bossNodes) {
        const t = (n.innerText || "").replace(/\s+/g, " ").trim();
        if (!t || t.length > 200) continue;
        // expect short text like "张三 · 招聘经理 · 刚刚活跃"
        const parsed = parseHrLine(t);
        if (parsed.name) {
          name = parsed.name;
          title ||= parsed.title;
          status ||= parsed.status;
          break;
        }
      }
    }

    // ---- pass 3: scan the right sidebar text for "name + role" pattern ----
    if (!name) {
      const sider = root.querySelector(
        ".sider, .sider-company, .side-bar, .side-info, [class*='sider'], [class*='Sider']"
      );
      if (sider) {
        const t = (sider.innerText || "").replace(/\s+/g, " ");
        const parsed = parseHrLine(t);
        if (parsed.name) {
          name = parsed.name;
          title ||= parsed.title;
          status ||= parsed.status;
        }
      }
    }

    // ---- pass 4: last resort — full document text scan ----
    if (!name) {
      const t = (document.body && document.body.innerText || "").replace(/\s+/g, " ");
      const parsed = parseHrLine(t);
      if (parsed.name) {
        name = parsed.name;
        title ||= parsed.title;
        status ||= parsed.status;
      }
    }

    // diagnostic: if still empty, dump a sample so we can fix selectors next time
    if (!name) {
      try {
        const sider = root.querySelector(".sider, .sider-company, [class*='sider'], [class*='Sider']");
        const snippet = sider ? (sider.innerText || "").replace(/\s+/g, " ").slice(0, 300) : "(no sider)";
        logBg(`HR 抓取失败，右栏文本前 300 字：${snippet}`);
        const bossClasses = new Set();
        document.querySelectorAll("[class*='boss' i], [class*='Boss']").forEach(el => {
          (el.getAttribute("class") || "").split(/\s+/).forEach(c => {
            if (/boss/i.test(c)) bossClasses.add(c);
          });
        });
        if (bossClasses.size) logBg(`HR 抓取失败，候选 boss-* class：${Array.from(bossClasses).slice(0, 20).join(", ")}`);
      } catch (_) {}
    }

    return { name: name || "", title: title || "", status: status || "" };
  }

  // Parse a chunk of text and try to locate "<name> · <role> · <activeStatus>"
  // patterns. Returns { name, title, status }.
  function parseHrLine(text) {
    if (!text) return {};
    // Anchor: role keyword we expect to find right after the HR's name
    const ROLE_RE = /(HRBP|HR|招聘官|招聘经理|招聘专员|招聘负责人|招聘主管|招聘助理|人事经理|人力资源|HR助理|HR经理|HR主管|HR总监|人事|招聘|总监|主管|经理|CEO|CTO|COO|创始人|合伙人|老板|店长)/;
    const ACTIVE_RE = /(刚刚活跃|在线|分钟前活跃|小时前活跃|天前活跃|本月活跃|本周活跃|月内活跃|周内活跃|今日活跃|活跃于[^\s·,，;；]{1,12})/;

    let name = "", title = "", status = "";

    const activeMatch = text.match(ACTIVE_RE);
    if (activeMatch) status = activeMatch[0];

    const roleMatch = text.match(ROLE_RE);
    if (roleMatch) {
      title = roleMatch[0];
      // grab 1-12 chars of (汉字 / 字母 / · / .) immediately before the role
      const before = text.slice(0, roleMatch.index);
      // strip trailing whitespace / separators
      const trimmed = before.replace(/[\s·,，、|/\\]+$/, "");
      // take last 2-12 Chinese / Latin word as the name
      const nm = trimmed.match(/([一-龥A-Za-z][一-龥A-Za-z·\.]{1,11})$/);
      if (nm) name = nm[1];
    }
    return { name, title, status };
  }

  // ---------- full-page screenshot by scroll-stitch ----------
  async function captureFullPage() {
    const docEl = document.scrollingElement || document.documentElement;
    const origScroll = docEl.scrollTop;
    const fullHeight = Math.min(docEl.scrollHeight, 12000); // cap to ~12k px
    const viewportH = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const viewportW = window.innerWidth;

    const canvas = new OffscreenCanvas(viewportW * dpr, fullHeight * dpr);
    const ctx = canvas.getContext("2d");

    let y = 0;
    while (y < fullHeight) {
      docEl.scrollTop = y;
      await sleep(650); // wait for lazy-load + scroll settle (also respects captureVisibleTab quota ~2/s)
      const dataUrl = await chrome.runtime.sendMessage({ type: "CAPTURE_VISIBLE" });
      if (!dataUrl || !dataUrl.dataUrl) throw new Error("截图失败：" + (dataUrl && dataUrl.error || ""));
      const blob = await (await fetch(dataUrl.dataUrl)).blob();
      const bmp = await createImageBitmap(blob);
      const remaining = Math.min(viewportH, fullHeight - y);
      // bmp is at devicePixelRatio. Draw remaining slice.
      const sx = 0, sy = 0;
      const sw = bmp.width, sh = Math.min(bmp.height, remaining * dpr);
      const dx = 0, dy = y * dpr;
      ctx.drawImage(bmp, sx, sy, sw, sh, dx, dy, sw, sh);
      bmp.close();
      y += viewportH;
      await sleep(300);
    }
    docEl.scrollTop = origScroll;

    const blob = await canvas.convertToBlob({ type: "image/png" });
    const buf = await blob.arrayBuffer();
    // base64 encode
    let bin = "";
    const bytes = new Uint8Array(buf);
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return "data:image/png;base64," + btoa(bin);
  }

  // ---------- search navigation ----------
  const CITY_CODES = {
    "全国": "100010000",
    "北京": "101010100",
    "上海": "101020100",
    "广州": "101280100",
    "深圳": "101280600",
    "杭州": "101210100",
    "成都": "101270100",
    "南京": "101190100",
    "武汉": "101200100",
    "西安": "101110100",
    "苏州": "101190400",
    "天津": "101030100",
    "重庆": "101040100",
    "长沙": "101250100",
    "郑州": "101180100",
    "济南": "101120100",
    "青岛": "101120200",
    "合肥": "101220100",
    "厦门": "101230200",
    "福州": "101230100",
    "宁波": "101210400",
    "无锡": "101190200",
    "东莞": "101281600",
    "沈阳": "101070100",
    "大连": "101070200",
    "哈尔滨": "101050100",
    "长春": "101060101",
    "石家庄": "101090100",
    "南昌": "101240100",
    "昆明": "101290100",
    "贵阳": "101260101",
    "南宁": "101300100",
    "佛山": "101280800",
    "珠海": "101280700",
    "海口": "101310101",
    "兰州": "101160101",
  };
  function buildSearchUrl(keyword, cityName) {
    const q = encodeURIComponent(keyword);
    const code = CITY_CODES[cityName.trim()] || cityName.trim();
    return `https://www.zhipin.com/web/geek/job?query=${q}&city=${encodeURIComponent(code)}`;
  }

  // 兜底：当 URL 跳转后 Boss SPA 没有自动触发搜索时，找到搜索框 + 按钮，
  // 主动填入关键词并点击搜索按钮。
  async function triggerSearchManually(query) {
    try {
      // 1) 定位搜索输入框（多套选择器兜底）
      const input = document.querySelector(
        'input.input-search, input[placeholder*="搜索"], input[placeholder*="职位"], input[placeholder*="公司"], input[type="text"][name*="query"], input[type="search"]'
      );
      if (input && query) {
        // React 受控组件需要用原生 setter 才能让 React 感知到变化
        const proto = Object.getPrototypeOf(input);
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(input, query);
        else input.value = query;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await sleep(200);
      }
      // 2) 定位搜索按钮：优先文字含"搜索"的 button/a，然后 .btn-search 等已知 class
      let btn =
        document.querySelector('button.btn-search, a.btn-search, .search-btn, .btn-search') ||
        Array.from(document.querySelectorAll('button, a')).find(
          el => /^\s*搜索\s*$/.test((el.innerText || "").trim())
        );
      if (btn) {
        btn.click();
        logBg(`已点击搜索按钮：${(btn.innerText || btn.className || "").slice(0, 30)}`);
        return true;
      }
      // 3) 没找到按钮就在输入框上按 Enter
      if (input) {
        input.focus();
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keypress", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        logBg(`未找到搜索按钮，已在输入框模拟 Enter`);
        return true;
      }
      return false;
    } catch (e) {
      logBg(`触发搜索按钮失败：${e.message || e}`);
      return false;
    }
  }

  // ---------- message handlers ----------
  chrome.runtime.onMessage.addListener((msg, sender, send) => {
    (async () => {
      try {
        if (msg.type === "PING") {
          send({ ok: true });
        } else if (msg.type === "CHECK_RISK") {
          send({ risk: detectRiskOrLogin() });
        } else if (msg.type === "SHOW_PAUSE") {
          showBannerWithResume(msg.reason || "请处理后继续");
          send({ ok: true });
        } else if (msg.type === "SHOW_STATUS") {
          showBanner(msg.text || "", msg.cls || "");
          send({ ok: true });
        } else if (msg.type === "HIDE_BANNER") {
          hideBanner();
          send({ ok: true });
        } else if (msg.type === "GO_SEARCH") {
          const url = buildSearchUrl(msg.keyword, msg.city);
          send({ ok: true });
          setTimeout(() => { location.href = url; }, 50);
        } else if (msg.type === "SCRAPE_LIST") {
          await randSleep(2000, 3500);
          const ready = await waitForListReady(30000, msg.fallbackQuery || "");
          if (!ready) {
            send({ ok: true, items: [] }); // background will pause for user
            return;
          }
          const items = await scrollListSlowly(msg.maxNeeded || 20, {
            matchCompany: msg.matchCompany || "",
            matchKeyword: msg.matchKeyword || "",
            minMatches: msg.minMatches || 0,
          });
          send({ ok: true, items });
        } else if (msg.type === "SCRAPE_DETAIL") {
          // 先等详情渲染就绪：标题/薪资/JD 任何一个出现就算 ready
          await waitForDetailReady(20000);
          await randSleep(3000, 6000); // 人类停留时间
          send({ ok: true, data: scrapeDetail() });
        } else if (msg.type === "CAPTURE_FULL_PAGE") {
          const dataUrl = await captureFullPage();
          send({ ok: true, dataUrl });
        } else {
          send({ ok: false, error: "unknown" });
        }
      } catch (err) {
        send({ ok: false, error: String(err && err.message || err) });
      }
    })();
    return true; // async
  });
})();
