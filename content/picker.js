(() => {
  if (window.__peekPinPicker) return;

  const DRAG_THRESHOLD = 6;
  const MIN_ELEMENT_SIDE = 12;
  const MIN_DRAG_SIDE = 10;
  const MAX_STORAGE_BYTES = 256 * 1024;
  // X/Twitter 帖子详情页的路径：/用户名/status/数字。
  const FEED_STATUS_PATH = /^\/(?:[A-Za-z0-9_]{1,50}|i\/web)\/status\/\d{1,25}(?=\/|$)/;

  // 网页能用同名表单控件盖掉元素属性（<form><input name="parentElement">），往上找祖先时走原生 getter，
  // 否则会在表单和控件之间来回绕、卡死标签页。
  function nativeGetter(ctorName, name) {
    try {
      const ctor = globalThis[ctorName];
      return typeof ctor === "function" ? Object.getOwnPropertyDescriptor(ctor.prototype, name)?.get || null : null;
    } catch {
      return null;
    }
  }
  const nativeParentElement = nativeGetter("Node", "parentElement");
  const nativeChildren = nativeGetter("Element", "children");

  function parentOf(el) {
    if (!el) return null;
    if (nativeParentElement) {
      try { return nativeParentElement.call(el); } catch { return null; }
    }
    return el.parentElement ?? null;
  }

  function childrenOf(el) {
    if (!el) return [];
    if (nativeChildren) {
      try { return nativeChildren.call(el) || []; } catch { return []; }
    }
    return el.children || [];
  }

  const state = {
    active: false,
    tabID: null,
    pickID: null,
    candidates: [],
    level: 0,
    lastPoint: null,
    rafPending: false,
    dragStart: null,
    dragRect: null,
    freezeMode: false,
    host: null,
    shadow: null,
    highlightEl: null,
    badgeEl: null,
    dragBoxEl: null,
    hudEl: null,
    hudTextEl: null
  };

  function isGeneratedClass(name) {
    if (/^(css|sc|jsx|emotion|svelte)-/.test(name)) return true;
    if (/^r-[a-z0-9]{4,}$/i.test(name)) return true;
    if (name.includes("[")) return false;
    return name.split(/[-_]/).some((p) => p.length >= 5 && /[0-9]/.test(p) && /[a-zA-Z]/.test(p));
  }

  function elementId(el) {
    return el.id || el.getAttribute?.("id") || "";
  }

  function elementClasses(el) {
    if (el.classList && el.classList.length) return Array.from(el.classList);
    const attr = el.getAttribute?.("class");
    return attr ? attr.trim().split(/\s+/).filter(Boolean) : [];
  }

  function hasStableId(el) {
    const id = elementId(el);
    return (
      Boolean(id) &&
      !/^:|:r[0-9a-z]*:|^(ember|ext-gen|yui_|mui-)[0-9]|^headlessui-/.test(id)
    );
  }

  function segmentForElement(el) {
    if (hasStableId(el)) {
      return "#" + CSS.escape(elementId(el));
    }
    let seg = el.tagName.toLowerCase();
    const testId = el.getAttribute?.("data-testid");
    if (testId && !/^[0-9]+$/.test(testId)) {
      seg += `[data-testid=${JSON.stringify(testId)}]`;
    } else {
      const stableClasses = elementClasses(el).filter((c) => !isGeneratedClass(c)).slice(0, 2);
      if (stableClasses.length > 0) {
        seg += "." + stableClasses.map(CSS.escape).join(".");
      }
    }
    const parent = parentOf(el);
    if (parent) {
      const sameTag = Array.from(childrenOf(parent)).filter((c) => c.tagName === el.tagName);
      if (sameTag.length > 1) {
        seg += `:nth-of-type(${sameTag.indexOf(el) + 1})`;
      }
    }
    return seg;
  }

  function uniqueSelectorFor(target, boundary = document.documentElement) {
    if (!target || target === document.documentElement) return "html";
    if (target === document.body) return "body";

    const isUnique = (sel) => {
      try {
        const matches = boundary.querySelectorAll(sel);
        return matches.length === 1 && matches[0] === target;
      } catch {
        return false;
      }
    };

    const parts = [];
    for (let cur = target; cur && cur !== boundary; cur = parentOf(cur)) {
      parts.unshift(segmentForElement(cur));
      const candidate = parts.join(" > ");
      const anchored = hasStableId(cur) || ["MAIN", "ARTICLE", "SECTION", "NAV", "HEADER", "ASIDE", "BODY"].includes(cur.tagName);
      if ((anchored || parts.length >= 4) && isUnique(candidate)) {
        return candidate;
      }
    }
    return parts.join(" > ");
  }

  function resolveCanonicalFeedTarget(anchorElement) {
    if (!anchorElement) return null;
    const host = location.hostname.toLowerCase();
    if (host !== "x.com" && !host.endsWith(".x.com") && host !== "twitter.com" && !host.endsWith(".twitter.com")) {
      return null;
    }
    const article = anchorElement.closest("article");
    if (!article) return null;
    const timeLink = article.querySelector('a[href*="/status/"] time')?.closest("a")
      || article.querySelector('a[href*="/status/"]');
    const href = timeLink?.getAttribute("href");
    if (!href) return null;
    // 帖子里可能贴着外站的 …/status/123 链接：只认本站 https 的帖子路径，其余一律退回当前页地址。
    let parsed;
    try {
      parsed = new URL(href, location.origin);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" || parsed.origin !== location.origin) return null;
    const statusPath = FEED_STATUS_PATH.exec(parsed.pathname)?.[0];
    if (!statusPath) return null;

    const cleanHref = statusPath;
    const canonicalURL = new URL(cleanHref, location.origin).href;
    // 卡片打开的是帖子详情页：登录后那里的同一条帖子没有时间戳链接，只有 /photo/1、/analytics 这类子链接。
    const articleSelector = `article:has(a[href=${JSON.stringify(cleanHref)}], a[href^=${JSON.stringify(`${cleanHref}/`)}])`;
    let selector = articleSelector;
    if (anchorElement !== article) {
      const relative = uniqueSelectorFor(anchorElement, article);
      if (relative) selector = `${articleSelector} > ${relative}`;
    }
    return {
      url: canonicalURL,
      selector,
      scrollOffset: { x: 0, y: 0 }
    };
  }

  function nearlySameRect(a, b) {
    return (
      Math.abs(a.x - b.x) < 2 &&
      Math.abs(a.y - b.y) < 2 &&
      Math.abs(a.width - b.width) < 2 &&
      Math.abs(a.height - b.height) < 2
    );
  }

  const NON_LAYOUT_TAGS = new Set([
    "article", "aside", "nav", "header", "footer", "form",
    "table", "thead", "tbody", "tr", "ul", "ol", "li", "figure",
    "button", "a", "input", "textarea", "select", "img", "video",
    "canvas", "svg", "pre", "code", "blockquote"
  ]);
  const NON_LAYOUT_ROLES = new Set([
    "article", "complementary", "navigation", "banner", "contentinfo",
    "search", "form", "dialog", "alertdialog", "menu", "menubar",
    "listbox", "toolbar", "tablist", "table", "grid", "treegrid"
  ]);
  const MAIN_TOKENS = new Set([
    "main", "primary", "content", "feed", "timeline", "stream",
    "article", "articles", "posts", "thread", "workspace",
    "正文", "主内容", "主列", "时间线", "信息流" // l10n-ignore 匹配中文网页的 class/aria 关键词，不显示
  ]);
  const FEED_TOKENS = new Set(["feed", "timeline", "stream", "信息流", "时间线"]); // l10n-ignore 匹配中文网页的关键词
  const SIDEBAR_TOKENS = new Set([
    "sidebar", "aside", "rail", "secondary", "complementary",
    "toc", "outline", "widgets", "trending", "recommendations",
    "recommended", "related", "promo", "侧栏", "侧边栏", "推荐" // l10n-ignore 匹配中文网页的关键词
  ]);
  const NAV_TOKENS = new Set(["nav", "navbar", "sidenav", "navigation", "menubar", "导航", "导航栏"]); // l10n-ignore 匹配中文网页的关键词

  function visibleRectOf(el) {
    const r = el.getBoundingClientRect();
    const rLeft = r.left ?? r.x ?? 0;
    const rTop = r.top ?? r.y ?? 0;
    const rWidth = r.width ?? Math.max(0, (r.right ?? rLeft) - rLeft);
    const rHeight = r.height ?? Math.max(0, (r.bottom ?? rTop) - rTop);
    const rRight = r.right ?? (rLeft + rWidth);
    const rBottom = r.bottom ?? (rTop + rHeight);
    const left = Math.max(0, rLeft);
    const top = Math.max(0, rTop);
    const right = Math.min(window.innerWidth, rRight);
    const bottom = Math.min(window.innerHeight, rBottom);
    return {
      x: left,
      y: top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
      raw: { x: rLeft, y: rTop, width: rWidth, height: rHeight }
    };
  }

  function isHiddenElement(el) {
    if (!el || el === state.host || state.host?.contains(el)) return true;
    if (el.hidden || el.getAttribute?.("aria-hidden") === "true") return true;
    if (typeof getComputedStyle === "function") {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) {
          return true;
        }
      } catch {
        // 忽略脱离文档的节点
      }
    }
    return false;
  }

  function isFixedOverlay(el) {
    if (typeof getComputedStyle !== "function") return false;
    try {
      return getComputedStyle(el)?.position === "fixed";
    } catch {
      return false;
    }
  }

  function ariaLabelOf(el) {
    const direct = (el.getAttribute?.("aria-label") || "").trim();
    if (direct) return direct;
    const labelledBy = (el.getAttribute?.("aria-labelledby") || "").trim();
    if (labelledBy && typeof document.getElementById === "function") {
      const texts = labelledBy
        .split(/\s+/)
        .map((id) => (document.getElementById(id)?.textContent || "").trim())
        .filter(Boolean);
      if (texts.length > 0) return texts.join(" ");
    }
    return "";
  }

  function extractTokens(text) {
    if (!text) return [];
    return String(text)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/)
      .filter(Boolean);
  }

  function elementSemanticTokens(el) {
    const parts = [];
    if (hasStableId(el)) parts.push(elementId(el));
    const testId = el.getAttribute?.("data-testid");
    if (testId) parts.push(testId);
    const label = ariaLabelOf(el);
    if (label) parts.push(label);
    for (const cls of elementClasses(el)) {
      if (!isGeneratedClass(cls)) parts.push(cls);
    }
    return extractTokens(parts.join(" "));
  }

  function isNavElement(el) {
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute?.("role") || "").trim().toLowerCase();
    if (tag === "nav" || role === "navigation") return true;
    return elementSemanticTokens(el).some((t) => NAV_TOKENS.has(t));
  }

  function semanticPriority(el) {
    if (!el || el === document.body || el === document.documentElement) return 0;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute?.("role") || "").trim().toLowerCase();
    const testId = (el.getAttribute?.("data-testid") || "").trim();
    if (tag === "main" || role === "main" || role === "feed") return 4;
    if (
      tag === "article" || tag === "aside" || tag === "nav" ||
      tag === "header" || tag === "footer" || tag === "form" ||
      tag === "table" || tag === "button" || tag === "a"
    ) {
      return 3;
    }
    if (role && role !== "presentation" && role !== "none" && role !== "generic") return 3;
    if (tag === "section" || ariaLabelOf(el) || testId || hasStableId(el)) return 2;
    if (tag !== "div" && tag !== "span") return 1;
    return 0;
  }

  function areSideBySide(a, b) {
    const horizOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const vertOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    const minW = Math.min(a.width, b.width);
    const minH = Math.min(a.height, b.height);
    if (minW <= 0 || minH <= 0) return false;
    return horizOverlap <= minW * 0.15 && vertOverlap >= minH * 0.5;
  }

  function scoreElementSemantics(el) {
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute?.("role") || "").trim().toLowerCase();
    const tokens = elementSemanticTokens(el);
    const hasSecondaryToken = tokens.some((t) => SIDEBAR_TOKENS.has(t) || NAV_TOKENS.has(t));
    const hasMainToken = tokens.some((t) => MAIN_TOKENS.has(t));

    let score = 0;
    if (tag === "main" || role === "main") score += 60;
    else if (role === "feed") score += 55;
    else if (tag === "article" || role === "article") score += 40;
    else if (tag === "aside" || role === "complementary") score -= 60;
    else if (tag === "nav" || role === "navigation") score -= 60;
    else if (
      role === "search" || tag === "header" || tag === "footer" ||
      role === "banner" || role === "contentinfo"
    ) {
      score -= 50;
    } else if (role === "region" && ariaLabelOf(el)) {
      score += hasSecondaryToken ? -25 : 30;
    }

    if (hasSecondaryToken) score -= 30;
    else if (hasMainToken) score += 25;
    return score;
  }

  function scoreColumnSemantics(colEl, colRaw) {
    const direct = scoreElementSemantics(colEl);
    let descMain = 0;
    let descSecondary = 0;
    let articleCount = 0;
    let largeArticle = false;
    let secondaryLandmarkCount = 0;

    // 浅层扫描列内部语义地标（常见框架把 role=region/feed/aside 放在列 div 内层）。
    const queue = [];
    for (const kid of colEl.children || []) queue.push({ node: kid, depth: 1 });
    let visited = 0;
    while (queue.length > 0 && visited < 40) {
      const { node, depth } = queue.shift();
      visited += 1;
      if (isHiddenElement(node) || isFixedOverlay(node)) continue;

      const tag = node.tagName.toLowerCase();
      const role = (node.getAttribute?.("role") || "").trim().toLowerCase();
      const raw = visibleRectOf(node).raw;
      const wRatio = colRaw.width > 0 ? raw.width / colRaw.width : 0;
      const hRef = Math.min(colRaw.height, window.innerHeight || colRaw.height);
      const hRatio = colRaw.height > 0 ? raw.height / colRaw.height : 0;
      const visHRatio = hRef > 0 ? raw.height / hRef : 0;

      if ((tag === "main" || role === "main") && wRatio >= 0.5 && (hRatio >= 0.5 || visHRatio >= 0.5)) {
        descMain = Math.max(descMain, 45);
      } else if ((role === "feed" || (role === "region" && ariaLabelOf(node))) && wRatio >= 0.5 && (hRatio >= 0.5 || visHRatio >= 0.5)) {
        const tokens = elementSemanticTokens(node);
        const looksSecondary = tokens.some((t) => SIDEBAR_TOKENS.has(t) || NAV_TOKENS.has(t));
        if (looksSecondary) descSecondary = Math.max(descSecondary, 25);
        else descMain = Math.max(descMain, 35);
      } else if (tag === "article" || role === "article") {
        articleCount += 1;
        if (hRatio >= 0.4 || visHRatio >= 0.4) largeArticle = true;
      } else if (
        tag === "aside" || role === "complementary" ||
        role === "search" || tag === "nav" || role === "navigation"
      ) {
        secondaryLandmarkCount += 1;
        if (hRatio >= 0.25 || visHRatio >= 0.25) descSecondary = Math.max(descSecondary, 25);
      }

      if (depth < 4) {
        for (const kid of node.children || []) queue.push({ node: kid, depth: depth + 1 });
      }
    }

    const articleBonus = articleCount >= 2 || largeArticle ? 25 : 0;
    const mainBonus = Math.min(60, descMain + articleBonus);
    const secondaryPenalty = secondaryLandmarkCount >= 2 ? Math.max(descSecondary, 25) : descSecondary;
    if (direct > 0 || mainBonus > 0) return direct + mainBonus;
    return direct - secondaryPenalty;
  }

  function extractSideBySideColumns(container, containerVis, containerRaw) {
    const minColWidth = Math.max(100, containerRaw.width * 0.12);
    const refHeight = Math.min(containerVis.height, containerRaw.height);
    const minColHeight = Math.max(120, refHeight * 0.25);
    const candidates = [];

    for (const child of container.children || []) {
      if (isHiddenElement(child) || isFixedOverlay(child)) continue;
      const vis = visibleRectOf(child);
      const raw = vis.raw;
      if (raw.width < minColWidth || raw.height < minColHeight) continue;
      if (raw.width >= containerRaw.width * 0.92) continue;
      if (raw.x < containerRaw.x - 8 || raw.x + raw.width > containerRaw.x + containerRaw.width + 8) continue;
      candidates.push({
        element: child,
        rect: { x: vis.x, y: vis.y, width: vis.width, height: vis.height },
        rawRect: raw
      });
    }
    if (candidates.length < 2) return null;

    candidates.sort((a, b) => a.rawRect.x - b.rawRect.x);
    let bestGroup = null;
    let bestMetric = -1;

    for (let i = 0; i < candidates.length; i += 1) {
      const group = [candidates[i]];
      for (let j = i + 1; j < candidates.length; j += 1) {
        if (group.every((member) => areSideBySide(member.rawRect, candidates[j].rawRect))) {
          group.push(candidates[j]);
        }
      }
      if (group.length < 2 || group.length > 4) continue;
      const maxVisH = Math.max(...group.map((g) => g.rect.height));
      const maxRawH = Math.max(...group.map((g) => g.rawRect.height));
      if (maxVisH < containerVis.height * 0.6 || maxRawH < containerRaw.height * 0.6) continue;
      const totalW = group.reduce((sum, g) => sum + g.rawRect.width, 0);
      const metric = maxVisH * 10000 + totalW;
      if (metric > bestMetric) {
        bestMetric = metric;
        bestGroup = group;
      }
    }
    return bestGroup;
  }

  function unwrapSingleDominantChild(el, elRaw) {
    const visibleChildren = [];
    for (const child of el.children || []) {
      if (isHiddenElement(child) || isFixedOverlay(child)) continue;
      const vis = visibleRectOf(child);
      if (vis.raw.width < MIN_ELEMENT_SIDE || vis.raw.height < MIN_ELEMENT_SIDE) continue;
      visibleChildren.push({ element: child, vis, raw: vis.raw });
    }
    if (visibleChildren.length === 0) return null;
    if (visibleChildren.length === 1) {
      const only = visibleChildren[0];
      if (only.raw.width >= elRaw.width * 0.8 && only.raw.height >= elRaw.height * 0.7) {
        return only;
      }
      return null;
    }
    const dominant = visibleChildren.find(
      (c) => c.raw.width >= elRaw.width * 0.85 && c.raw.height >= elRaw.height * 0.75
    );
    if (!dominant) return null;
    const hasSideSibling = visibleChildren.some((other) => other !== dominant && areSideBySide(dominant.raw, other.raw));
    return hasSideSibling ? null : dominant;
  }

  function analyzeMultiColumn(el, containerVis) {
    if (!el || el === document.documentElement) return null;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute?.("role") || "").trim().toLowerCase();
    if (NON_LAYOUT_TAGS.has(tag) || NON_LAYOUT_ROLES.has(role)) return null;

    const vis = containerVis || visibleRectOf(el);
    const raw = vis.raw || visibleRectOf(el).raw;
    const minContainerW = Math.min(480, Math.max(360, window.innerWidth * 0.45));
    const minContainerH = Math.min(260, Math.max(200, window.innerHeight * 0.35));
    if (vis.width < minContainerW || vis.height < minContainerH) return null;

    let cur = el;
    let curVis = vis;
    let curRaw = raw;
    let columns = null;
    for (let depth = 0; depth < 6; depth += 1) {
      columns = extractSideBySideColumns(cur, curVis, curRaw);
      if (columns) break;
      const next = unwrapSingleDominantChild(cur, curRaw);
      if (!next) break;
      const nextTag = next.element.tagName.toLowerCase();
      const nextRole = (next.element.getAttribute?.("role") || "").trim().toLowerCase();
      if (NON_LAYOUT_TAGS.has(nextTag) || NON_LAYOUT_ROLES.has(nextRole)) break;
      cur = next.element;
      curVis = next.vis;
      curRaw = next.raw;
    }
    if (!columns) return null;

    const scored = columns.map((col) => {
      const sem = scoreColumnSemantics(col.element, col.rawRect);
      const widthShare = curRaw.width > 0 ? col.rawRect.width / curRaw.width : 0;
      const visHeightShare = vis.height > 0 ? col.rect.height / vis.height : 0;
      const geom = widthShare * 40 + Math.min(1, visHeightShare) * 15;
      return { col, sem, widthShare, visHeightShare, total: sem + geom };
    });
    scored.sort((a, b) => b.total - a.total);

    const best = scored[0];
    const runnerUp = scored[1];
    if (best.sem < 0) return null;
    if (best.col.rect.width < 100 || best.col.rect.height < 120) return null;
    if (best.visHeightShare < 0.6 || best.widthShare > 0.88) return null;

    const semanticWin = (best.sem >= 20 && best.sem > runnerUp.sem) || runnerUp.sem <= -25;
    const widthDominance =
      best.col.rawRect.width >= runnerUp.col.rawRect.width * 1.25 &&
      best.widthShare >= 0.45 &&
      columns.length <= 3 &&
      best.col.rawRect.height >= runnerUp.col.rawRect.height * 0.9;
    if (!semanticWin && !widthDominance) return null;

    return {
      layoutContainer: cur,
      columns,
      primary: best.col
    };
  }

  function findColumnRole(el, visRect) {
    if (!el || el === document.body || el === document.documentElement) return null;
    if (analyzeMultiColumn(el, visRect)) return "multiColumn";

    let cur = el;
    for (let up = 0; up < 3 && cur && parentOf(cur) && parentOf(cur) !== document.documentElement; up += 1) {
      const parent = parentOf(cur);
      const parentVis = visibleRectOf(parent);
      if (!nearlySameRect(parentVis, visRect)) {
        const analysis = analyzeMultiColumn(parent, parentVis);
        if (analysis) {
          if (analysis.primary.element === cur) return "primaryColumn";
          if (analysis.columns.some((c) => c.element === cur)) {
            return isNavElement(cur) ? "navColumn" : "sideColumn";
          }
        }
        break;
      }
      cur = parent;
    }
    return null;
  }

  function collectCandidates(clientX, clientY) {
    const stack = document.elementsFromPoint(clientX, clientY);
    const result = [];
    const seen = new Set();

    for (const start of stack) {
      if (!start || start === state.host || state.host?.contains(start)) continue;
      for (let el = start; el && el !== document.documentElement; el = parentOf(el)) {
        // 已经走过的祖先再往上也都走过了：直接换下一个起点（顺带挡住被改坏的祖先链绕圈）。
        if (seen.has(el)) break;
        seen.add(el);
        const vis = visibleRectOf(el);
        if (vis.width < MIN_ELEMENT_SIDE || vis.height < MIN_ELEMENT_SIDE) continue;
        const entry = {
          element: el,
          rect: { x: vis.x, y: vis.y, width: vis.width, height: vis.height },
          rawRect: vis.raw
        };
        if (result.length > 0 && nearlySameRect(result[result.length - 1].rect, vis)) {
          const prev = result[result.length - 1];
          if (semanticPriority(prev.element) === 0 && semanticPriority(el) > 0) {
            result[result.length - 1] = entry;
          }
          continue;
        }
        result.push(entry);
      }
      break;
    }

    // 悬停命中并排多列容器时，把主列插入最前作为默认选区，滚轮向上仍可扩回整行容器。
    for (let depth = 0; depth < 3 && result.length > 0; depth += 1) {
      const top = result[0];
      const analysis = analyzeMultiColumn(top.element, { ...top.rect, raw: top.rawRect });
      if (!analysis || seen.has(analysis.primary.element)) break;
      seen.add(analysis.primary.element);
      result.unshift(analysis.primary);
    }
    return result;
  }

  function formatShortAriaLabel(raw, base) {
    const clean = (raw || "").replace(/\s+/g, " ").trim();
    if (!clean || clean === base) return "";
    return clean.length > 16 ? `${clean.slice(0, 15)}…` : clean;
  }

  // 元素种类 → 选区标签上显示的文字，取自 _locales 里的 kind_<种类>。逻辑判断一律用种类名，不用显示文字。
  const kindText = (kind) => chrome.i18n.getMessage(`kind_${kind}`) || kind;
  // 这些泛称本身说明不了是什么，元素自带 aria-label 时附在后面。
  const ARIA_HINT_KINDS = new Set(["primaryColumn", "navColumn", "sideColumn", "block", "region", "mainArea", "sidebar", "nav", "feed"]);
  const ROLE_KINDS = {
    main: "mainArea",
    feed: "feed",
    complementary: "sidebar",
    navigation: "nav",
    search: "search",
    banner: "header",
    contentinfo: "footer",
    article: "article",
    dialog: "dialog",
    alertdialog: "dialog",
    tablist: "tabList",
    toolbar: "toolbar",
    menu: "menu",
    menubar: "menu",
    list: "list",
    table: "table",
    grid: "table",
    form: "form",
    button: "button"
  };
  const TAG_KINDS = {
    main: "mainArea",
    div: "block",
    section: "region",
    article: "article",
    aside: "sidebar",
    header: "header",
    footer: "footer",
    nav: "nav",
    table: "table",
    canvas: "chart",
    svg: "graphic",
    img: "image",
    video: "video",
    ul: "list",
    ol: "list",
    form: "form",
    button: "button",
    a: "link",
    body: "page"
  };
  const COLUMN_KINDS = new Set(["multiColumn", "primaryColumn", "navColumn", "sideColumn"]);

  function elementKind(el, colRole) {
    if (COLUMN_KINDS.has(colRole)) return colRole;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute?.("role") || "").trim().toLowerCase();
    let kind = ROLE_KINDS[role];
    if (!kind && (tag === "div" || tag === "section" || tag === "main")) {
      const tokens = elementSemanticTokens(el);
      if (tokens.some((t) => SIDEBAR_TOKENS.has(t))) kind = "sidebar";
      else if (tokens.some((t) => NAV_TOKENS.has(t))) kind = "navBar";
      else if (tokens.some((t) => FEED_TOKENS.has(t))) kind = "feed";
      else if (tokens.some((t) => t === "main" || t === "primary" || t === "主内容" || t === "主列")) kind = "mainArea"; // l10n-ignore 匹配关键词
    }
    return kind || TAG_KINDS[tag] || null;
  }

  function kindLabel(el, visRect) {
    const vis = visRect || visibleRectOf(el);
    const kind = elementKind(el, findColumnRole(el, vis));
    if (!kind) return el.tagName.toLowerCase();
    const base = kindText(kind);
    const directAria = (el.getAttribute?.("aria-label") || "").trim();
    if (directAria && ARIA_HINT_KINDS.has(kind)) {
      const hint = formatShortAriaLabel(directAria, base);
      if (hint) return chrome.i18n.getMessage("pickerKindWithLabel", [base, hint]);
    }
    return base;
  }

  // 按 UTF-8 字节数算（发给本机应用的消息是 UTF-8），中文和 emoji 一个字符占 3–4 字节。
  function utf8Length(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i += 1; }
      else bytes += 3;
    }
    return bytes;
  }

  function snapshotStorage(readStorage) {
    const out = {};
    let totalBytes = 0;
    try {
      const storage = typeof readStorage === "function" ? readStorage() : readStorage;
      if (!storage) return out;
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key == null) continue;
        const val = storage.getItem(key);
        if (val == null) continue;
        const size = utf8Length(key) + utf8Length(val);
        if (totalBytes + size > MAX_STORAGE_BYTES) continue;
        out[key] = val;
        totalBytes += size;
      }
    } catch {
      // 某些沙盒 iframe/受限源禁止访问 storage
    }
    return out;
  }

  function mountOverlay() {
    if (state.host) return;
    const host = document.createElement("div");
    host.style.cssText = [
      "position: fixed",
      "inset: 0",
      "z-index: 2147483647",
      "pointer-events: none"
    ].join(";");

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .pa-highlight {
        position: fixed;
        display: none;
        box-sizing: border-box;
        border: 2px solid #0A84FF;
        background: rgba(10, 132, 255, 0.12);
        border-radius: 6px;
        pointer-events: none;
        transition: all 40ms ease-out;
      }
      .pa-highlight[data-freeze="1"] {
        border-color: #8E8E93;
        background: rgba(142, 142, 147, 0.12);
      }
      .pa-drag {
        position: fixed;
        display: none;
        box-sizing: border-box;
        border: 2px dashed #0A84FF;
        background: rgba(10, 132, 255, 0.14);
        border-radius: 4px;
        pointer-events: none;
      }
      .pa-drag[data-freeze="1"] {
        border-color: #8E8E93;
        background: rgba(142, 142, 147, 0.14);
      }
      .pa-badge {
        position: fixed;
        display: none;
        padding: 3px 8px;
        border-radius: 6px;
        background: rgba(28, 28, 30, 0.88);
        backdrop-filter: blur(12px);
        color: #fff;
        font: 500 12px/16px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        white-space: nowrap;
        pointer-events: none;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
      }
      .pa-hud {
        position: fixed;
        top: 16px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 10px 7px 14px;
        border-radius: 999px;
        background: rgba(28, 28, 30, 0.88);
        backdrop-filter: blur(16px);
        color: #fff;
        font: 500 12px/18px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        box-shadow: 0 6px 24px rgba(0, 0, 0, 0.3);
        pointer-events: auto;
        user-select: none;
      }
      .pa-done {
        border: none;
        border-radius: 999px;
        padding: 3px 10px;
        background: #0A84FF;
        color: #fff;
        font: 600 12px/18px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        cursor: pointer;
      }
      .pa-done:hover {
        filter: brightness(1.1);
      }
    `;

    const highlightEl = document.createElement("div");
    highlightEl.className = "pa-highlight";

    const dragBoxEl = document.createElement("div");
    dragBoxEl.className = "pa-drag";

    const badgeEl = document.createElement("div");
    badgeEl.className = "pa-badge";

    const hudEl = document.createElement("div");
    hudEl.className = "pa-hud";
    const hudTextEl = document.createElement("span");
    const doneBtn = document.createElement("button");
    doneBtn.className = "pa-done";
    doneBtn.type = "button";
    doneBtn.textContent = chrome.i18n.getMessage("pickerDone");
    doneBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    doneBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      stopPicker(true);
    });

    hudEl.append(hudTextEl, doneBtn);
    shadow.append(style, highlightEl, dragBoxEl, badgeEl, hudEl);
    document.documentElement.appendChild(host);

    state.host = host;
    state.shadow = shadow;
    state.highlightEl = highlightEl;
    state.dragBoxEl = dragBoxEl;
    state.badgeEl = badgeEl;
    state.hudEl = hudEl;
    state.hudTextEl = hudTextEl;
  }

  function updateHud() {
    if (!state.hudTextEl) return;
    state.hudTextEl.textContent = chrome.i18n.getMessage(state.freezeMode ? "pickerHudFreeze" : "pickerHud");
  }

  function renderHighlight() {
    if (!state.active || !state.highlightEl || !state.badgeEl || !state.dragBoxEl) return;

    if (state.freezeMode) {
      state.highlightEl.setAttribute("data-freeze", "1");
      state.dragBoxEl.setAttribute("data-freeze", "1");
    } else {
      state.highlightEl.removeAttribute?.("data-freeze");
      state.dragBoxEl.removeAttribute?.("data-freeze");
    }

    if (state.dragRect) {
      state.highlightEl.style.display = "none";
      state.badgeEl.style.display = "none";
      state.dragBoxEl.style.display = "block";
      state.dragBoxEl.style.left = `${state.dragRect.x}px`;
      state.dragBoxEl.style.top = `${state.dragRect.y}px`;
      state.dragBoxEl.style.width = `${state.dragRect.width}px`;
      state.dragBoxEl.style.height = `${state.dragRect.height}px`;
      return;
    }

    state.dragBoxEl.style.display = "none";
    const candidate = state.candidates[state.level];
    if (!candidate) {
      state.highlightEl.style.display = "none";
      state.badgeEl.style.display = "none";
      return;
    }

    const r = candidate.rect;
    state.highlightEl.style.display = "block";
    state.highlightEl.style.left = `${r.x}px`;
    state.highlightEl.style.top = `${r.y}px`;
    state.highlightEl.style.width = `${r.width}px`;
    state.highlightEl.style.height = `${r.height}px`;

    let label = `${kindLabel(candidate.element, { ...r, raw: candidate.rawRect })} (${Math.round(r.width)}×${Math.round(r.height)})`;
    if (state.candidates.length > 1) {
      label += `  ${chrome.i18n.getMessage("pickerLevel", [String(state.level + 1), String(state.candidates.length)])}`;
    }
    if (state.freezeMode) label = chrome.i18n.getMessage("pickerFreezePrefix", [label]);
    state.badgeEl.textContent = label;
    state.badgeEl.style.display = "block";
    const badgeTop = r.y >= 32 ? r.y - 28 : Math.min(window.innerHeight - 28, r.y + r.height + 6);
    const badgeLeft = Math.max(8, Math.min(window.innerWidth - 220, r.x));
    state.badgeEl.style.left = `${badgeLeft}px`;
    state.badgeEl.style.top = `${badgeTop}px`;
  }

  function stepLevel(delta) {
    if (!state.candidates.length) return;
    state.level = Math.max(0, Math.min(state.candidates.length - 1, state.level + delta));
    renderHighlight();
  }

  function scheduleHover(clientX, clientY) {
    state.lastPoint = { x: clientX, y: clientY };
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      if (!state.active || !state.lastPoint || state.dragStart) return;
      state.candidates = collectCandidates(state.lastPoint.x, state.lastPoint.y);
      state.level = 0;
      renderHighlight();
    });
  }

  // 页面用 fetch / XHR 调过的接口地址（例如 api.example.com）。后台只会从中挑同站点的去取 Cookie，
  // 否则登录态放在独立接口域名上的网站在卡片里会掉登录。
  function collectRelatedOrigins() {
    const origins = new Set();
    try {
      for (const entry of performance.getEntriesByType("resource")) {
        if (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest") continue;
        try {
          const url = new URL(entry.name);
          if (url.protocol === "https:" || url.protocol === "http:") origins.add(url.origin);
        } catch {
          // 忽略无法解析的地址
        }
        if (origins.size >= 12) break;
      }
    } catch {
      // 不支持 Performance API 时不带
    }
    origins.delete(location.origin);
    return Array.from(origins);
  }

  const GH_COMMENT_ID = /^(?:(?:issuecomment|pullrequestreviewcomment|pullrequestreview|discussioncomment|discussion)-?\d+|discussion_r\d+)$/;

  function semanticSegmentFor(el) {
    const tag = el.tagName.toLowerCase();
    const parent = parentOf(el);
    let nthSuffix = "";
    if (parent) {
      const sameTag = Array.from(childrenOf(parent)).filter((c) => c.tagName === el.tagName);
      if (sameTag.length > 1) nthSuffix = `:nth-of-type(${sameTag.indexOf(el) + 1})`;
    }
    const testId = el.getAttribute?.("data-testid");
    if (testId && !/^[0-9]+$/.test(testId)) {
      return `[data-testid=${JSON.stringify(testId)}]${nthSuffix}`;
    }
    if (hasStableId(el)) return "#" + CSS.escape(elementId(el));
    const role = el.getAttribute?.("role");
    if (role) return `${tag}[role=${JSON.stringify(role)}]${nthSuffix}`;
    const aria = el.getAttribute?.("aria-label");
    if (aria && !/\d/.test(aria)) return `${tag}[aria-label=${JSON.stringify(aria)}]${nthSuffix}`;
    return tag + nthSuffix;
  }

  function semanticSelectorWithin(target, root) {
    if (!target || !root || target === root) return null;
    if (typeof root.querySelectorAll !== "function") return null;
    const parts = [];
    for (let cur = target; cur && cur !== root; cur = parentOf(cur)) {
      parts.unshift(semanticSegmentFor(cur));
      const candidate = parts.join(" > ");
      try {
        const matches = root.querySelectorAll(candidate);
        if (matches.length === 1 && matches[0] === target) return candidate;
      } catch {}
    }
    const fallback = parts.join(" > ");
    try {
      const matches = root.querySelectorAll(fallback);
      if (matches.length === 1 && matches[0] === target) return fallback;
    } catch {}
    return null;
  }

  function identitySubSelector(anchor, root) {
    if (!anchor || !root || anchor === root) return null;
    const semantic = semanticSelectorWithin(anchor, root);
    if (semantic) return semantic;
    const unique = uniqueSelectorFor(anchor, root);
    if (!unique) return null;
    try {
      const matches = root.querySelectorAll(unique);
      if (matches.length === 1 && matches[0] === anchor) return unique;
    } catch {}
    return null;
  }

  // 只有完整源页面能证明选择器唯一。序号、虚拟列表的槽位和状态样式都不能证明内容身份。
  function uniqueAnchor(el, selector) {
    try {
      const hits = document.documentElement.querySelectorAll(selector);
      return hits.length === 1 && hits[0] === el;
    } catch { return false; }
  }

  function moduleSelector(el) {
    const tag = el.tagName.toLowerCase();
    const id = elementId(el);
    if (hasStableId(el) && !globalThis.__pinIdentity.genericID.test(id)) {
      const selector = "#" + CSS.escape(id);
      if (uniqueAnchor(el, selector)) return selector;
    }
    for (const name of ["data-testid", "data-test-id", "data-qa", "aria-label"]) {
      const value = el.getAttribute(name);
      if (!value || value.length > 96 || /[\r\n]|^\d+$/.test(value)) continue;
      const selector = tag + "[" + name + "=" + JSON.stringify(value) + "]";
      if (uniqueAnchor(el, selector)) return selector;
    }
    const classes = elementClasses(el).filter(c => /^[a-z][\w-]{2,63}$/i.test(c)
      && !isGeneratedClass(c) && !/^(is-|has-|js-|active$|selected$|hidden$|show$|open$|flex$|grid$|container$|wrapper$|content$|card$|item$|row$|col$)/i.test(c));
    const selector = tag + classes.slice(0, 2).map(c => "." + CSS.escape(c)).join("");
    return classes.length && uniqueAnchor(el, selector) ? selector : null;
  }

  /// 站点适配器：提取稳定的内容身份，供休眠重绑、跨导航复活和卡片独立页定位使用。
  function buildIdentity(anchorElement, canonical, selector) {
    if (!anchorElement) return null;
    const host = location.hostname.toLowerCase();
    const textQuote = ((anchorElement.innerText || "").trim()).slice(0, 160) || null;
    const isX = host === "x.com" || host.endsWith(".x.com") || host === "twitter.com" || host.endsWith(".twitter.com");
    if (isX && canonical) {
      const article = anchorElement.closest("article");
      let statusId = null;
      let statusPath = null;
      try {
        const parsed = new URL(canonical.url, location.origin);
        const hit = FEED_STATUS_PATH.exec(parsed.pathname);
        if (hit) {
          statusId = hit[0].split("/status/")[1];
          statusPath = hit[0];
        }
      } catch {}
      if (article && statusId && statusPath) {
        const rootSelector = `article:has(a[href=${JSON.stringify(statusPath)}], a[href^=${JSON.stringify(`${statusPath}/`)}])`;
        const subSelector = identitySubSelector(anchorElement, article);
        if (anchorElement !== article && !subSelector) return null;
        return {
          key: `x:status:${statusId}`,
          rootSelector,
          subSelector,
          permalink: canonical.url,
          textQuote
        };
      }
    }
    if (host === "github.com" || host.endsWith(".github.com")) {
      for (let cur = anchorElement; cur && cur !== document.body; cur = parentOf(cur)) {
        const id = elementId(cur);
        if (id && GH_COMMENT_ID.test(id)) {
          const subSelector = identitySubSelector(anchorElement, cur);
          if (anchorElement !== cur && !subSelector) return null;
          return {
            key: `gh:comment:${id}`,
            rootSelector: "#" + CSS.escape(id),
            subSelector,
            permalink: `${location.origin}${location.pathname}${location.search}#${id}`,
            textQuote
          };
        }
        for (const attr of ["data-tagsearch-path", "data-path", "data-file-path"]) {
          const pathValue = cur.getAttribute?.(attr);
          if (pathValue) {
            const subSelector = identitySubSelector(anchorElement, cur);
            if (anchorElement !== cur && !subSelector) return null;
            return {
              key: `gh:file:${pathValue}`,
              rootSelector: `${cur.tagName.toLowerCase()}[${attr}=${JSON.stringify(pathValue)}]`,
              subSelector,
              permalink: location.href,
              textQuote
            };
          }
        }
      }
    }
    // 业务主键优先于槽位 id。列表内的子元素只能在原条目内重找，不能跟着原序号走。
    for (let cur = anchorElement; cur && cur !== document.body; cur = parentOf(cur)) {
      for (const attr of globalThis.__pinIdentity.entityAttributes) {
        const value = cur.getAttribute(attr);
        if (!value || value.length > 128 || /[\r\n]/.test(value)) continue;
        const rootSelector = cur.tagName.toLowerCase() + "[" + attr + "=" + JSON.stringify(value) + "]";
        if (!uniqueAnchor(cur, rootSelector)) continue;
        const subSelector = identitySubSelector(anchorElement, cur);
        if (anchorElement !== cur && !subSelector) return null;
        return { key: "dom:entity:" + rootSelector, rootSelector, subSelector, permalink: location.href, textQuote };
      }
      if (/^(LI|TR|ARTICLE)$/.test(cur.tagName) || /^(listitem|row|option|article|tab)$/.test(cur.getAttribute("role"))) return null;
    }
    let depth = 0;
    for (let cur = anchorElement; cur && cur !== document.body && depth < 3; cur = parentOf(cur), depth += 1) {
      const rootSelector = moduleSelector(cur);
      if (!rootSelector) continue;
      const subSelector = identitySubSelector(anchorElement, cur);
      if (anchorElement !== cur && !subSelector) continue;
      const key = rootSelector.startsWith("#") ? "dom:id:" + elementId(cur) : "dom:module:" + rootSelector;
      return { key, rootSelector, subSelector, permalink: location.href, textQuote };
    }
    return null;
  }

  // crypto.randomUUID 仅在安全上下文（HTTPS / localhost）暴露；http:// 局域网 IP 等非安全上下文退回 getRandomValues 生成 UUID v4。
  function generateMirrorID() {
    if (typeof crypto !== "undefined") {
      if (typeof crypto.randomUUID === "function") {
        try { return crypto.randomUUID(); } catch {}
      }
      if (typeof crypto.getRandomValues === "function") {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        let hex = "";
        for (let i = 0; i < 16; i += 1) {
          hex += bytes[i].toString(16).padStart(2, "0");
        }
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      }
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function commitSelection(anchorElement, initialRect, cropOffsetInElement) {
    let payload;
    let localStorageSnapshot;
    let sessionStorageSnapshot;
    let relatedOrigins;
    let selector;
    try {
      const canonical = resolveCanonicalFeedTarget(anchorElement);
      selector = canonical?.selector ?? (anchorElement ? uniqueSelectorFor(anchorElement) : null);
      const targetURL = canonical?.url ?? location.href;
      const scrollOffset = canonical?.scrollOffset ?? { x: window.scrollX, y: window.scrollY };
      const textSnippet = anchorElement ? (anchorElement.innerText || "").trim().slice(0, 80) : null;
      const chromeBarHeight = Math.max(0, window.outerHeight - window.innerHeight);

      const anchor = buildIdentity(anchorElement, canonical, selector);
      const identity = anchor && {
        ...anchor, version: 2,
        pageKey: globalThis.__pinIdentity.pageKey(targetURL),
        viewState: globalThis.__pinIdentity.viewState(anchorElement)
      };
      payload = {
        url: targetURL,
        title: document.title || location.hostname,
        profileID: "default",
        screenOrigin: {
          x: Math.round(window.screenX + initialRect.x),
          y: Math.round(window.screenY + chromeBarHeight + initialRect.y)
        },
        target: {
          selector,
          viewportSize: { width: window.innerWidth, height: window.innerHeight },
          scrollOffset,
          initialRectInViewport: initialRect,
          cropOffsetInElement: cropOffsetInElement || null,
          fallback: {
            tag: anchorElement ? anchorElement.tagName.toLowerCase() : null,
            textSnippet: textSnippet || null,
            rectInViewport: anchorElement ? anchorElement.getBoundingClientRect() : initialRect
          },
          identity
        },
        preferCaptureFallback: false,
        freezeOnPin: state.freezeMode,
        // 有镜像模块时，这个元素会被实时镜像到卡片（源标签页开着期间）。
        mirrorID: anchorElement && window.__peekPinMirror ? generateMirrorID() : null
      };

      // 修正 DOMRect 为纯字段对象，确保 JSON 序列化一致
      if (payload.target.fallback && payload.target.fallback.rectInViewport) {
        const fr = payload.target.fallback.rectInViewport;
        payload.target.fallback.rectInViewport = {
          x: fr.left ?? fr.x ?? 0,
          y: fr.top ?? fr.y ?? 0,
          width: fr.width ?? 0,
          height: fr.height ?? 0
        };
      }
      localStorageSnapshot = snapshotStorage(() => window.localStorage);
      sessionStorageSnapshot = snapshotStorage(() => window.sessionStorage);
      relatedOrigins = collectRelatedOrigins();
    } catch (err) {
      console.warn("[PeekPin] failed to build selection payload:", err);
      stopPicker(true);
      return;
    }

    let res = null;
    let sendFailed = false;
    try {
      res = await chrome.runtime.sendMessage({
        type: "PIN_COMMIT_TARGET",
        tabID: state.tabID,
        pickID: state.pickID,
        payload,
        localStorage: localStorageSnapshot,
        sessionStorage: sessionStorageSnapshot,
        relatedOrigins
      });
    } catch {
      sendFailed = true;
    }

    if (res && res.ok) {
      // 钉住消息先发出去，再发镜像快照：主应用收到快照时卡片多半已经建好（没建好也会先存着）。
      try {
        if (payload.mirrorID) window.__peekPinMirror.start(payload.mirrorID, anchorElement, selector, payload.target.identity);
      } catch (err) {
        console.warn("[PeekPin] mirror start failed:", err);
      } finally {
        stopPicker(true);
      }
    } else {
      // sendMessage 异常（例如 SW 被回收）时再通知后台清一次选区记录；明确收到 ok=false 时后台已清完并弹提示。
      stopPicker(sendFailed);
    }
  }

  function isHudInteraction(event) {
    if (!state.host) return false;
    if (event.target === state.host) return true;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    return path.includes(state.hudEl);
  }

  // 只认用户真实的鼠标键盘操作：网页能派发合成事件，借此替用户「选中」并提交它挑的元素。
  function onMouseMove(e) {
    if (!state.active || !e.isTrusted) return;
    if (state.dragStart) {
      const dx = e.clientX - state.dragStart.x;
      const dy = e.clientY - state.dragStart.y;
      if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) {
        state.dragRect = {
          x: Math.min(state.dragStart.x, e.clientX),
          y: Math.min(state.dragStart.y, e.clientY),
          width: Math.abs(dx),
          height: Math.abs(dy)
        };
        renderHighlight();
      }
      return;
    }
    scheduleHover(e.clientX, e.clientY);
  }

  function onMouseDown(e) {
    if (!state.active || !e.isTrusted || e.button !== 0) return;
    if (isHudInteraction(e)) return;
    e.preventDefault();
    e.stopPropagation();
    state.dragStart = { x: e.clientX, y: e.clientY };
    state.dragRect = null;
  }

  function onMouseUp(e) {
    if (!state.active || !e.isTrusted || e.button !== 0) return;
    if (isHudInteraction(e)) return;
    if (!state.dragStart) return;
    e.preventDefault();
    e.stopPropagation();

    const dragRect = state.dragRect;
    state.dragStart = null;
    state.dragRect = null;
    renderHighlight();

    if (dragRect && dragRect.width >= MIN_DRAG_SIDE && dragRect.height >= MIN_DRAG_SIDE) {
      const centerX = dragRect.x + dragRect.width / 2;
      const centerY = dragRect.y + dragRect.height / 2;
      const chain = collectCandidates(centerX, centerY);
      const anchor = chain.find((c) => {
        const r = c.rawRect;
        return (
          dragRect.x >= r.x - 2 &&
          dragRect.y >= r.y - 2 &&
          dragRect.x + dragRect.width <= r.x + r.width + 2 &&
          dragRect.y + dragRect.height <= r.y + r.height + 2
        );
      });
      if (anchor) {
        const cropOffset = {
          x: dragRect.x - anchor.rawRect.x,
          y: dragRect.y - anchor.rawRect.y,
          width: dragRect.width,
          height: dragRect.height
        };
        void commitSelection(anchor.element, dragRect, cropOffset);
      } else {
        void commitSelection(null, dragRect, null);
      }
      return;
    }

    const candidate = state.candidates[state.level];
    if (candidate) {
      void commitSelection(candidate.element, candidate.rect, null);
    }
  }

  function onClickCapture(e) {
    if (!state.active || isHudInteraction(e)) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function onWheel(e) {
    if (!state.active || !e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    if (Math.abs(e.deltaY) < 2) return;
    stepLevel(e.deltaY < 0 ? 1 : -1);
  }

  function onKeyDown(e) {
    if (!state.active || !e.isTrusted) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopPicker(true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      stepLevel(1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      stepLevel(-1);
    } else if ((e.key === "f" || e.key === "F") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      state.freezeMode = !state.freezeMode;
      updateHud();
      renderHighlight();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const candidate = state.candidates[state.level];
      if (candidate) {
        void commitSelection(candidate.element, candidate.rect, null);
      }
    }
  }

  function startPicker(tabID, pickID) {
    if (state.active) return;
    state.active = true;
    state.tabID = tabID ?? null;
    state.pickID = typeof pickID === "string" ? pickID : null;
    state.candidates = [];
    state.level = 0;
    state.dragStart = null;
    state.dragRect = null;
    state.freezeMode = false;

    mountOverlay();
    updateHud();
    document.documentElement.style.cursor = "crosshair";

    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("click", onClickCapture, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    window.addEventListener("keydown", onKeyDown, true);
  }

  function stopPicker(notifyBackground, cancelPickID) {
    if (!state.active) return;
    const pickID = typeof cancelPickID === "string" ? cancelPickID : state.pickID;
    state.active = false;
    state.pickID = null;
    state.candidates = [];
    state.dragStart = null;
    state.dragRect = null;
    state.freezeMode = false;

    window.removeEventListener("mousemove", onMouseMove, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("click", onClickCapture, true);
    window.removeEventListener("wheel", onWheel, { capture: true, passive: false });
    window.removeEventListener("keydown", onKeyDown, true);

    document.documentElement.style.cursor = "";
    if (state.host) {
      state.host.remove();
      state.host = null;
      state.shadow = null;
      state.highlightEl = null;
      state.dragBoxEl = null;
      state.badgeEl = null;
      state.hudEl = null;
      state.hudTextEl = null;
    }

    if (notifyBackground) {
      const message = { type: "PIN_PICK_CANCELLED" };
      if (pickID) message.pickID = pickID;
      void Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => {});
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "PIN_TOGGLE_PICK") {
      if (state.active) stopPicker(true, message.pickID);
      else startPicker(message.tabID, message.pickID);
      sendResponse({ ok: true });
    } else if (message.type === "PIN_START_PICK") {
      startPicker(message.tabID, message.pickID);
      sendResponse({ ok: true });
    } else if (message.type === "PIN_CANCEL_PICK") {
      if (!message.pickID || !state.pickID || message.pickID === state.pickID) {
        stopPicker(false);
      }
      sendResponse({ ok: true });
    }
  });

  window.__peekPinPicker = { startPicker, stopPicker };
})();
