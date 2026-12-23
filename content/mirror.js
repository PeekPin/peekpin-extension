// 把钉住的元素实时镜像到桌面卡片：先发一份只含目标元素及其祖先链的独立 HTML（快照），
// 之后目标子树里有变化就把变了的那块整体重新序列化发过去（补丁）。卡片按 data-pin-mid 整块替换。
//
// DOM 变更同步在微任务（MutationObserver）里驱动，不依赖后台标签页会被节流的 rAF 或短定时器；
// canvas 重绘无 DOM 变化，在每批变更和尽力轮询里带上限比对。
// 源页滚动不再推送到卡片（钉住即固定），只保留首帧快照的初始滚动位置和「卡 → 源」的滚动回放。
(() => {
  if (window.__peekPinMirror) return;

  const { attributes: attrs, inputKinds: kinds, dom, containsAcrossShadow: isInsideTarget,
    parentElementAcrossShadow: parentAcrossShadow } = window.__pinMirrorRuntime;
  const identityRules = globalThis.__pinIdentity;
  const sessions = new Map();
  // 源页面节点 → 镜像编号。只记在这里，不往网页 DOM 里写东西。
  const mids = new WeakMap();
  // 反查：卡片上操作了哪个编号，就在源页面上回放到哪个元素。WeakRef 不拦着网页回收节点。
  const nodesByMid = new Map();
  let nextMid = 1;

  // 整个页面共享的一套观察器：盯目标断开或虚拟列表回收；休眠会话则节流扫描候选元素，不在每个会话上各挂一个 body 观察器。
  let pageObserver = null;
  let liveWatchTimer = null;
  let dormantScanTimer = null;
  let pageVisibilityHandler = null;
  const DORMANT_SCAN_INTERVAL_MS = 300;
  const LIVE_CHECK_INTERVAL_MS = 120;
  // 休眠太久后降低扫描频率（只在可见时保留低频检查），避免长开标签页一直全量查 DOM。
  const DORMANT_LOW_POWER_AFTER_MS = 30 * 60 * 1000;
  const DORMANT_LOW_POWER_SCAN_INTERVAL_MS = 1500;
  const DORMANT_MAX_WAIT_MS = 2 * 60 * 60 * 1000;

  const HIDDEN_TAB_NOTICE_COOLDOWN_MS = 60_000;
  // 内容指纹：钉住时目标里的词（拉丁词、汉字二元组）。读文字只取前 4000 字，控制大容器的开销。
  const FINGERPRINT_TEXT_LIMIT = 4000;
  const FINGERPRINT_MAX_TOKENS = 400;
  // 少于这么多个词的目标（图表、图片、纯数字面板）认不出内容，退回比标签和尺寸。
  const FINGERPRINT_MIN_TOKENS = 6;
  // 钉住时的词至少还剩这么多比例，才算同一块内容。按「旧词还在不在」算而不是两边对称比：
  // 聊天、评论区往里加新内容不影响，旧内容被换走（虚拟列表复用、滚走）才掉下去。
  const FINGERPRINT_MIN_RETAINED = 0.6;
  // 和上次核对比只防得住「一下子换掉」；慢慢换（虚拟列表每次换走一两条）会一路漂走。
  // 所以同时要求钉住时的词至少还剩这么多，渐变累积到面目全非也算丢失。
  const FINGERPRINT_MIN_RETAINED_FROM_PIN = 0.3;
  const FINGERPRINT_MAX_SIZE_DIFF_RATIO = 0.3;
  // 目标原地变化时核对指纹的最短间隔：innerText 要排版，大容器每批变化都读太贵。
  const FINGERPRINT_CHECK_INTERVAL_MS = 500;
  const CANVAS_CHECK_INTERVAL_MS = 1000;
  const CANVAS_MIN_MUTATION_INTERVAL_MS = 250;
  const MAX_CANVAS_PER_SESSION = 8;
  const MAX_CANVAS_DATA_URL_BYTES = 256 * 1024;
  const POPUP_WINDOW_MS = 600;
  const POPUP_ROLES = new Set(["dialog", "alertdialog", "menu", "listbox", "combobox"]);

  /// 把文字拆成指纹用的词：拉丁字母按单词、汉字等表意文字按相邻两字。数字整个去掉，
  /// 计数、价格、时间这类一直在跳的部分不影响判断。
  function fingerprintTokens(rawText) {
    const text = String(rawText || "").slice(0, FINGERPRINT_TEXT_LIMIT).toLowerCase().replace(/[0-9\uFF10-\uFF19]+/g, " ");
    const tokens = new Set();
    for (const word of text.match(/[a-z\u00c0-\u024f]{2,}/g) || []) {
      tokens.add(word);
      if (tokens.size >= FINGERPRINT_MAX_TOKENS) return Array.from(tokens);
    }
    for (const run of text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g) || []) {
      if (run.length === 1) tokens.add(run);
      for (let i = 0; i + 1 < run.length; i += 1) {
        tokens.add(run.slice(i, i + 2));
        if (tokens.size >= FINGERPRINT_MAX_TOKENS) return Array.from(tokens);
      }
    }
    return Array.from(tokens);
  }

  function finiteSize(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  }

  /// 记下元素的内容指纹（纯函数）。
  function createFingerprint(rawText, tagName, rect) {
    return {
      tokens: fingerprintTokens(rawText),
      tagName: typeof tagName === "string" ? tagName.toUpperCase() : "",
      width: finiteSize(rect?.width),
      height: finiteSize(rect?.height)
    };
  }

  /// 判断候选元素还是不是钉住的那块内容（纯函数）：防止虚拟列表把节点复用成别的条目、`:nth-of-type` 换绑到别的条目。
  /// 标签必须一致；词够多时看钉住时的词还剩多少，词太少时看尺寸。钉住瞬间还没排版（尺寸为 0）的不拿尺寸拒绝。
  function matchesFingerprint(expected, candidate) {
    if (!expected || !candidate) return false;
    const expectedTag = expected.tagName || "";
    const candidateTag = typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
    if (expectedTag && candidateTag && expectedTag !== candidateTag) return false;
    const expectedTokens = expected.tokens || [];
    if (expectedTokens.length >= FINGERPRINT_MIN_TOKENS) {
      const currentSet = candidate.tokenSet || new Set(fingerprintTokens(candidate.text));
      return retainedRatioFromSet(expectedTokens, currentSet) >= FINGERPRINT_MIN_RETAINED;
    }
    const w0 = expected.width;
    const h0 = expected.height;
    const w1 = finiteSize(candidate.width);
    const h1 = finiteSize(candidate.height);
    // 候选没有尺寸（display:none、已脱离排版）说明不了是同一块；钉住时没尺寸、候选有尺寸的，只能信标签。
    if (!(w1 > 0 && h1 > 0)) return false;
    if (!(w0 > 0 && h0 > 0)) return true;
    return Math.abs(w1 - w0) / w0 < FINGERPRINT_MAX_SIZE_DIFF_RATIO
      && Math.abs(h1 - h0) / h0 < FINGERPRINT_MAX_SIZE_DIFF_RATIO;
  }

  function retainedRatioFromSet(expectedTokens, currentSet) {
    let retained = 0;
    for (const token of expectedTokens) if (currentSet.has(token)) retained += 1;
    return retained / expectedTokens.length;
  }

  function retainedRatio(expectedTokens, text) {
    return retainedRatioFromSet(expectedTokens, new Set(fingerprintTokens(text)));
  }

  function readElementText(el) {
    if (!el) return "";
    if (typeof el.innerText === "string") return el.innerText;
    if (typeof el.textContent === "string") return el.textContent;
    return "";
  }

  function captureFingerprint(el) {
    if (!el) return null;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return createFingerprint(readElementText(el), el.tagName, rect);
  }

  /// 两道关：和上次核对时比没有一下子大变（整块换成别的条目），和钉住时比也没有慢慢漂到面目全非。
  /// 通过后把「上次」换成现在的词：聊天加消息、源页慢慢滚动这类渐变不会每次都拿最初的样子去比而误判。
  /// 尺寸始终和钉住时（钉住时没排版的，和第一次有尺寸时）比，不跟着漂。
  function matchesElementFingerprint(session, el) {
    const pinned = session.pinnedFingerprint;
    if (!el?.isConnected || !identityRules.samePage(session.originURL, location.href)) return false;
    if (session.identity?.key) {
      if (!identityRules.positional.test(session.identity.subSelector || "")) return bestReacquireCandidate(session) === el;
      // 序号只能确认仍在原位的同一节点，绝不授权重新绑定。必须先确认业务主键。
      const root = identityRules.resolve(document, { ...session.identity, subSelector: null }).element;
      if (!root?.contains(el) || identityRules.compareState(session.viewState, identityRules.viewState(el)) !== "matched") return false;
      try {
        const hits = root.querySelectorAll(session.identity.subSelector);
        if (hits.length !== 1 || hits[0] !== el) return false;
      } catch { return false; }
    }
    if (session.itemText != null) {
      const current = readElementText(el).trim();
      if (current !== session.itemText && (!session.itemText || !current.startsWith(session.itemText + " "))) return false;
    }
    if (!pinned) return true;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const text = readElementText(el);
    const tokens = fingerprintTokens(text);
    const tokenSet = new Set(tokens);
    const current = {
      text,
      tokenSet,
      tagName: el.tagName,
      width: rect?.width ?? 0,
      height: rect?.height ?? 0
    };
    if (!matchesFingerprint(session.fingerprint, current)) return false;
    if (pinned.tokens.length >= FINGERPRINT_MIN_TOKENS
      && retainedRatioFromSet(pinned.tokens, tokenSet) < FINGERPRINT_MIN_RETAINED_FROM_PIN) {
      return false;
    }
    if (!(pinned.width > 0 && pinned.height > 0)) {
      pinned.width = finiteSize(current.width);
      pinned.height = finiteSize(current.height);
    }
    session.fingerprint = {
      tagName: typeof current.tagName === "string" ? current.tagName.toUpperCase() : "",
      tokens,
      width: pinned.width,
      height: pinned.height
    };
    return true;
  }

  /// 目标节点没换、里面的内容被换成了别的条目（虚拟列表原地复用）：限频核对指纹，对不上就休眠等元素回来。
  /// 返回 false 表示调用方不要再发补丁。带业务身份（`session.identity`）时始终强制核对，防止虚拟列表复用把错误条目的 patch 推出去。
  function verifyTargetStillPinned(session, { force = false } = {}) {
    if (!identityRules.samePage(session.originURL, location.href) || session.identity || session.itemText != null) force = true;
    const now = Date.now();
    if (!force && now - session.lastFingerprintCheckAt < FINGERPRINT_CHECK_INTERVAL_MS) {
      scheduleTrailingFingerprintCheck(session);
      return true;
    }
    session.lastFingerprintCheckAt = now;
    if (matchesElementFingerprint(session, session.target)) return true;
    reacquire(session);
    return false;
  }

  /// 限频窗口里最后一批变化也要核对到：窗口结束时补查一次。
  function scheduleTrailingFingerprintCheck(session) {
    if (session.fingerprintTimer || typeof setTimeout !== "function") return;
    const wait = Math.max(0, FINGERPRINT_CHECK_INTERVAL_MS - (Date.now() - session.lastFingerprintCheckAt));
    session.fingerprintTimer = setTimeout(() => {
      session.fingerprintTimer = null;
      if (sessions.get(session.mirrorID) === session && session.target && session.target.isConnected) {
        verifyTargetStillPinned(session, { force: true });
      }
    }, wait);
  }

  function midOf(el) {
    let mid = mids.get(el);
    if (!mid) {
      mid = nextMid++;
      mids.set(el, mid);
      nodesByMid.set(mid, new WeakRef(el));
    }
    return mid;
  }

  /// 重绑后的新目标沿用钉住时的 rootMid：卡片里原目标节点带着这个编号，直接原地替换子树即可。
  function adoptRootMid(session, el) {
    if (!session.rootMid || !el) return;
    mids.set(el, session.rootMid);
    nodesByMid.set(session.rootMid, new WeakRef(el));
  }

  function lookupNode(session, mid) {
    const el = nodesByMid.get(mid)?.deref();
    if (!el || !el.isConnected || !session.target) return null;
    return isInsideTarget(session.target, el) ? el : null;
  }

  function clamp01(v, fallback = 0.5) {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
  }

  function pointInElement(el, input) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const rx = clamp01(input?.x, 0.5);
    const ry = clamp01(input?.y, 0.5);
    return {
      clientX: r.left + r.width * rx,
      clientY: r.top + r.height * ry
    };
  }

  function modifiersOf(input) {
    return {
      altKey: Boolean(input?.altKey),
      ctrlKey: Boolean(input?.ctrlKey),
      metaKey: Boolean(input?.metaKey),
      shiftKey: Boolean(input?.shiftKey)
    };
  }

  function makeEvent(ctorName, type, init) {
    const Ctor = (typeof globalThis !== "undefined" && globalThis[ctorName])
      || (typeof window !== "undefined" && window[ctorName])
      || (typeof Event !== "undefined" ? Event : null);
    if (typeof Ctor === "function") {
      try {
        return new Ctor(type, init);
      } catch {
        // 最小测试环境或参数不兼容时退回普通对象
      }
    }
    return { type, defaultPrevented: false, ...init };
  }

  function safeFocus(el) {
    if (!el || typeof el.focus !== "function" || el.disabled) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      try { el.focus(); } catch {}
    }
  }

  function isFocusable(el) {
    if (!el || typeof el.focus !== "function" || el.disabled) return false;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A") return true;
    if (el.isContentEditable) return true;
    const ti = el.getAttribute && el.getAttribute("tabindex");
    return ti !== null && ti !== "" && !Number.isNaN(Number(ti));
  }

  function findFocusableTarget(session, el) {
    for (let cur = el; cur && isInsideTarget(session.target, cur); cur = parentAcrossShadow(cur)) {
      if (isFocusable(cur)) return cur;
      if (cur === session.target) break;
    }
    return null;
  }

  /// 用原生原型上的 value setter 写入，确保 React 等通过重写实例属性追踪受控值的框架能收到变化。
  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA"
      ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : window.HTMLTextAreaElement?.prototype)
      : el.tagName === "SELECT"
        ? (typeof HTMLSelectElement !== "undefined" ? HTMLSelectElement.prototype : window.HTMLSelectElement?.prototype)
        : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : window.HTMLInputElement?.prototype);
    const desc = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.set === "function") {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  // MARK: - 交互回放

  /// 在源页面元素上回放点击或双击，按卡片传来的相对坐标定位并携带修饰键，可聚焦元素先 focus()。
  /// 脚本派发的事件 isTrusted 为 false：框架事件照常响应，要求浏览器原生用户手势的操作仍由浏览器限制。
  function replayClick(session, el, input, isDblClick) {
    beginPopupWatch(session);
    const pt = pointInElement(el, input);
    const mods = modifiersOf(input);
    const button = typeof input?.button === "number" ? input.button : 0;
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window,
      button, detail: isDblClick ? 2 : 1,
      clientX: pt.clientX, clientY: pt.clientY,
      ...mods
    };
    const focusTarget = findFocusableTarget(session, el);
    if (isDblClick) {
      if (focusTarget) safeFocus(focusTarget);
      el.dispatchEvent(makeEvent("MouseEvent", "dblclick", init));
    } else {
      el.dispatchEvent(makeEvent("PointerEvent", "pointerdown", { ...init, pointerType: "mouse", isPrimary: true, buttons: 1 }));
      el.dispatchEvent(makeEvent("MouseEvent", "mousedown", { ...init, buttons: 1 }));
      if (focusTarget) safeFocus(focusTarget);
      el.dispatchEvent(makeEvent("PointerEvent", "pointerup", { ...init, pointerType: "mouse", isPrimary: true, buttons: 0 }));
      el.dispatchEvent(makeEvent("MouseEvent", "mouseup", { ...init, buttons: 0 }));
      el.dispatchEvent(makeEvent("MouseEvent", "click", init));
    }
    schedulePopupCheck(session);
  }

  function replayScroll(session, el, input) {
    const hasTop = typeof input.scrollTop === "number" && Number.isFinite(input.scrollTop);
    const hasLeft = typeof input.scrollLeft === "number" && Number.isFinite(input.scrollLeft);
    if (!hasTop && !hasLeft) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      maybeSendHiddenTabNotice(session);
    }
    if (hasTop) el.scrollTop = input.scrollTop;
    if (hasLeft) el.scrollLeft = input.scrollLeft;
    // 卡片里滚到哪，重发快照时就停在哪。
    const mid = midOf(el);
    const prev = session.scrollAnchors.get(mid) || { top: 0, left: 0 };
    session.scrollAnchors.set(mid, {
      top: hasTop ? Math.round(input.scrollTop) : prev.top,
      left: hasLeft ? Math.round(input.scrollLeft) : prev.left
    });
  }

  function maybeSendHiddenTabNotice(session) {
    if (session.hiddenNoticeSentWhileHidden) return;
    const now = Date.now();
    if (session.lastHiddenNoticeAt && now - session.lastHiddenNoticeAt < HIDDEN_TAB_NOTICE_COOLDOWN_MS) return;
    session.hiddenNoticeSentWhileHidden = true;
    session.lastHiddenNoticeAt = now;
    send({ kind: "hiddenTab", mirrorID: session.mirrorID, seq: 0 });
  }

  /// 把卡片的整页滚动偏移对齐到源页面：按目标元素相对视口的偏移对齐（源视口与卡片高度可能不同）。
  /// 源标签页隐藏时 Chrome 会跳过渲染步骤（scroll 事件、rAF、IntersectionObserver 均暂停），发提示告知用户。
  function replayPageScroll(session, input) {
    if (!session.target || !session.target.isConnected) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      maybeSendHiddenTabNotice(session);
    }
    const prevAnchor = session.pageScrollAnchor || { top: 0, left: 0 };
    session.pageScrollAnchor = {
      top: typeof input.scrollTop === "number" && Number.isFinite(input.scrollTop) ? Math.max(0, Math.round(input.scrollTop)) : prevAnchor.top,
      left: typeof input.scrollLeft === "number" && Number.isFinite(input.scrollLeft) ? Math.max(0, Math.round(input.scrollLeft)) : prevAnchor.left
    };
    const r = typeof session.target.getBoundingClientRect === "function"
      ? session.target.getBoundingClientRect()
      : null;
    if (!r) return;
    let dy = 0;
    if (typeof input.scrollTop === "number" && Number.isFinite(input.scrollTop)) {
      dy = r.top + input.scrollTop;
    }
    let dx = 0;
    if (typeof input.scrollLeft === "number" && Number.isFinite(input.scrollLeft)) {
      const winW = typeof window.innerWidth === "number" ? window.innerWidth : 0;
      if (r.width > winW + 1 || input.scrollLeft > 0 || r.left < 0) {
        dx = r.left + input.scrollLeft;
      }
    }
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    if (typeof window.scrollBy === "function") {
      window.scrollBy(dx, dy);
    } else if (typeof window.scrollTo === "function") {
      window.scrollTo((window.scrollX || 0) + dx, (window.scrollY || 0) + dy);
    }
  }

  function replayValueInput(session, el, input, isChange) {
    safeFocus(el);
    if (el.tagName === "SELECT") {
      if (el.multiple && Array.isArray(input.selectedValues) && el.options) {
        const chosen = new Set(input.selectedValues);
        for (const opt of Array.from(el.options)) opt.selected = chosen.has(opt.value);
      } else if (typeof input.value === "string") {
        setNativeValue(el, input.value);
      }
      el.dispatchEvent(makeEvent("Event", "input", { bubbles: true, composed: true }));
      el.dispatchEvent(makeEvent("Event", "change", { bubbles: true, composed: true }));
      return;
    }
    if (typeof input.value === "string") {
      setNativeValue(el, input.value);
    }
    if (isChange) {
      el.dispatchEvent(makeEvent("Event", "change", { bubbles: true, composed: true }));
    } else {
      el.dispatchEvent(makeEvent("InputEvent", "input", { bubbles: true, cancelable: false, composed: true, data: input.value ?? "", inputType: "insertText" }));
    }
  }

  function replayKey(session, el, input) {
    beginPopupWatch(session);
    safeFocus(el);
    const key = typeof input.key === "string" ? input.key : "";
    const code = typeof input.code === "string" ? input.code : key;
    const init = { key, code, bubbles: true, cancelable: true, composed: true, ...modifiersOf(input) };
    const down = makeEvent("KeyboardEvent", "keydown", init);
    const notCancelled = el.dispatchEvent(down);
    if (key === "Enter" && notCancelled !== false && !down.defaultPrevented && el.tagName === "INPUT" && el.form) {
      if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
      else if (typeof el.form.submit === "function") el.form.submit();
    }
    el.dispatchEvent(makeEvent("KeyboardEvent", "keyup", init));
    schedulePopupCheck(session);
  }

  function dispatchLeaveChain(session, fromEl, toEl, pt) {
    const base = { bubbles: true, cancelable: true, composed: true, view: window, relatedTarget: toEl, clientX: pt.clientX, clientY: pt.clientY };
    fromEl.dispatchEvent(makeEvent("PointerEvent", "pointerout", { ...base, pointerType: "mouse", isPrimary: true }));
    fromEl.dispatchEvent(makeEvent("MouseEvent", "mouseout", base));
    for (let cur = fromEl; cur && isInsideTarget(session.target, cur); cur = parentAcrossShadow(cur)) {
      if (toEl && isInsideTarget(cur, toEl)) break;
      const leaveInit = { ...base, bubbles: false, cancelable: false };
      cur.dispatchEvent(makeEvent("PointerEvent", "pointerleave", { ...leaveInit, pointerType: "mouse", isPrimary: true }));
      cur.dispatchEvent(makeEvent("MouseEvent", "mouseleave", leaveInit));
      if (cur === session.target) break;
    }
  }

  function dispatchEnterChain(session, toEl, fromEl, pt) {
    const base = { bubbles: true, cancelable: true, composed: true, view: window, relatedTarget: fromEl, clientX: pt.clientX, clientY: pt.clientY };
    toEl.dispatchEvent(makeEvent("PointerEvent", "pointerover", { ...base, pointerType: "mouse", isPrimary: true }));
    toEl.dispatchEvent(makeEvent("MouseEvent", "mouseover", base));
    const chain = [];
    for (let cur = toEl; cur && isInsideTarget(session.target, cur); cur = parentAcrossShadow(cur)) {
      if (fromEl && isInsideTarget(cur, fromEl)) break;
      chain.push(cur);
      if (cur === session.target) break;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const enterInit = { ...base, bubbles: false, cancelable: false };
      chain[i].dispatchEvent(makeEvent("PointerEvent", "pointerenter", { ...enterInit, pointerType: "mouse", isPrimary: true }));
      chain[i].dispatchEvent(makeEvent("MouseEvent", "mouseenter", enterInit));
    }
  }

  function replayHover(session, el, input) {
    const prev = session.hoveredEl?.deref() || null;
    if (prev === el) return;
    const pt = pointInElement(el, input);
    if (prev && prev.isConnected) dispatchLeaveChain(session, prev, el, pt);
    session.hoveredEl = new WeakRef(el);
    dispatchEnterChain(session, el, prev, pt);
  }

  function replayLeave(session, fallbackEl) {
    const prev = session.hoveredEl?.deref() || fallbackEl || null;
    session.hoveredEl = null;
    if (!prev || !prev.isConnected) return;
    dispatchLeaveChain(session, prev, null, pointInElement(prev, null));
  }

  function handleMirrorInput(session, mid, input) {
    if (!session.target || !input || typeof input !== "object") return;
    if (input.kind === kinds.scroll && input.page === true) {
      if (!identityRules.samePage(session.originURL, location.href) || !session.target.isConnected) return;
      if (session.identity && !verifyTargetStillPinned(session, { force: true })) return;
      replayPageScroll(session, input);
      return;
    }
    if (!verifyTargetStillPinned(session, { force: true })) return;
    if (input.kind === kinds.leave) {
      replayLeave(session, lookupNode(session, mid));
      return;
    }
    const el = lookupNode(session, mid);
    if (!el) return;
    switch (input.kind) {
      case kinds.click:
        replayClick(session, el, input, false);
        break;
      case kinds.dblclick:
        replayClick(session, el, input, true);
        break;
      case kinds.scroll:
        replayScroll(session, el, input);
        break;
      case kinds.input:
        replayValueInput(session, el, input, false);
        break;
      case kinds.change:
        replayValueInput(session, el, input, true);
        break;
      case kinds.key:
        replayKey(session, el, input);
        break;
      case kinds.hover:
        replayHover(session, el, input);
        break;
    }
  }

  function send(event) {
    try {
      chrome.runtime.sendMessage({ type: "PIN_MIRROR_EVENT", event: { ...event, sentAt: Date.now() } }).catch(() => {});
    } catch {
      // 扩展被重新加载后旧内容脚本的通道就断了，停掉所有会话。
      for (const s of sessions.values()) stopSession(s);
    }
  }

  // MARK: - 源页面弹层检测（点击/按键后短窗内观察目标子树外新出现的浮层）

  function safeMatches(el, selector) {
    try {
      return typeof el.matches === "function" && el.matches(selector);
    } catch {
      return false;
    }
  }

  function readVisibleOverlay(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return null;
    if (el.getAttribute && (el.getAttribute("hidden") !== null || el.getAttribute("aria-hidden") === "true")) return null;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || r.width < 40 || r.height < 24) return null;
    let style = null;
    if (typeof getComputedStyle === "function") {
      try {
        style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") <= 0) return null;
      } catch {
        // 忽略计算样式读取异常
      }
    }
    return { rect: r, style };
  }

  function isPopupCandidate(el, target) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (isInsideTarget(target, el) || isInsideTarget(el, target)) return false;
    const vis = readVisibleOverlay(el);
    if (!vis) return false;
    if (el.tagName === "DIALOG" && el.getAttribute && el.getAttribute("open") !== null) return true;
    if (safeMatches(el, ":popover-open")) return true;
    const role = (el.getAttribute && el.getAttribute("role") || "").toLowerCase();
    if (POPUP_ROLES.has(role) || (el.getAttribute && el.getAttribute("aria-modal") === "true")) return true;
    const r = vis.rect;
    if (r.width >= 80 && r.height >= 40) {
      let pos = el.style?.position || "";
      if (!pos && vis.style) pos = vis.style.position;
      if (pos === "fixed" || pos === "absolute") return true;
    }
    return false;
  }

  function scanPopups(target) {
    const found = [];
    if (!document.body || !target) return found;
    let visited = 0;
    const walk = (node) => {
      if (!node || node === target || ++visited > 2000) return;
      if (node !== document.body && isPopupCandidate(node, target)) {
        found.push(node);
      }
      const kids = node.children;
      if (kids) {
        for (let i = 0; i < kids.length; i++) walk(kids[i]);
      }
    };
    walk(document.body);
    return found;
  }

  /// 增量检查 MutationObserver 报来的新增/属性变更节点是否出现新浮层，避免每次 DOM 变动重扫整页 2000 个节点。
  function hasNewPopupInRecords(target, baseline, records) {
    let visited = 0;
    const checkNode = (node, descend) => {
      if (!node || node.nodeType !== 1 || node === target || ++visited > 2000) return false;
      if (!baseline.has(node) && isPopupCandidate(node, target)) return true;
      if (descend) {
        const kids = node.children;
        if (kids) {
          for (let i = 0; i < kids.length; i++) {
            if (checkNode(kids[i], true)) return true;
          }
        }
      }
      return false;
    };
    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (rec.type === "attributes") {
        if (checkNode(rec.target, false)) return true;
      } else if (rec.addedNodes && rec.addedNodes.length > 0) {
        for (let j = 0; j < rec.addedNodes.length; j++) {
          if (checkNode(rec.addedNodes[j], true)) return true;
        }
      }
    }
    return false;
  }

  function stopPopupWatch(session) {
    session.popupWatchUntil = 0;
    session.popupBaseline = null;
    session.popupObserver?.disconnect();
    session.popupObserver = null;
    if (session.popupTimer && typeof clearTimeout === "function") {
      clearTimeout(session.popupTimer);
    }
    session.popupTimer = null;
  }

  function checkForNewPopup(session, records = null) {
    if (!session.target || !session.popupWatchUntil) return;
    if (Date.now() > session.popupWatchUntil) {
      stopPopupWatch(session);
      return;
    }
    const baseline = session.popupBaseline || new Set();
    const detected = records && records.length > 0
      ? hasNewPopupInRecords(session.target, baseline, records)
      : scanPopups(session.target).some((el) => !baseline.has(el));
    if (detected) {
      stopPopupWatch(session);
      send({ kind: "popup", mirrorID: session.mirrorID, seq: 0 });
    }
  }

  function schedulePopupCheck(session) {
    Promise.resolve().then(() => checkForNewPopup(session));
  }

  function beginPopupWatch(session) {
    stopPopupWatch(session);
    if (!document.body || !session.target) return;
    session.popupBaseline = new Set(scanPopups(session.target));
    session.popupWatchUntil = Date.now() + POPUP_WINDOW_MS;
    if (typeof MutationObserver === "function") {
      session.popupObserver = new MutationObserver((records) => checkForNewPopup(session, records));
      session.popupObserver.observe(document.body, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ["open", "style", "class", "hidden", "aria-hidden", "role", "aria-modal", "data-state"]
      });
    }
    if (typeof setTimeout === "function") {
      session.popupTimer = setTimeout(() => stopPopupWatch(session), POPUP_WINDOW_MS + 50);
    }
  }

  // MARK: - Canvas 内容比对与限量序列化

  function encodeCanvas(orig) {
    if (!orig || typeof orig.toDataURL !== "function") return null;
    if (orig.width === 0 || orig.height === 0) return null;
    try {
      let url = orig.toDataURL();
      if (typeof url !== "string" || !url) return null;
      if (url.length > MAX_CANVAS_DATA_URL_BYTES) {
        url = orig.toDataURL("image/jpeg", 0.75);
      }
      if (typeof url !== "string" || url.length > MAX_CANVAS_DATA_URL_BYTES) return null;
      return url;
    } catch {
      // 跨域画布读不了，留空
      return null;
    }
  }

  /// 画布换成截图：先抄画布自己的属性（去掉不安全的和 src/srcset），最后才写 src，网页给画布加的 src 属性盖不掉截图。
  function canvasToImg(orig, copy, dataURL) {
    const img = document.createElement("img");
    for (const a of Array.from(dom.attributes(copy) || [])) {
      const name = String(a.name).toLowerCase();
      if (name === "src" || name === "srcset") continue;
      img.setAttribute(a.name, a.value);
    }
    stripUnsafeAttrs(img);
    if (typeof orig.width === "number") img.setAttribute("width", String(orig.width));
    if (typeof orig.height === "number") img.setAttribute("height", String(orig.height));
    img.setAttribute("src", dataURL);
    return img;
  }

  function collectCanvases(root, out = []) {
    if (!root || out.length >= MAX_CANVAS_PER_SESSION) return out;
    if (dom.tagName(root) === "CANVAS") out.push(root);
    const shadow = dom.shadowRoot(root);
    if (shadow && shadow.children) {
      const sKids = shadow.children;
      for (let i = 0; i < sKids.length && out.length < MAX_CANVAS_PER_SESSION; i++) {
        collectCanvases(sKids[i], out);
      }
    }
    const kids = dom.children(root);
    if (kids) {
      for (let i = 0; i < kids.length && out.length < MAX_CANVAS_PER_SESSION; i++) {
        collectCanvases(kids[i], out);
      }
    }
    return out;
  }

  function diffCanvases(session, excludeSet = null) {
    if (!session.target || !session.target.isConnected) return [];
    const canvases = collectCanvases(session.target);
    session.hasCanvas = canvases.length > 0;
    syncCanvasTimer(session);
    const patches = [];
    for (const canvas of canvases) {
      if (excludeSet && excludeSet.has(canvas)) continue;
      if (!mids.has(canvas)) continue;
      const url = encodeCanvas(canvas);
      if (!url) continue;
      if (session.canvasSnapshots.get(canvas) === url) continue;
      session.canvasSnapshots.set(canvas, url);
      const copy = canvas.cloneNode(false);
      stripUnsafeAttrs(copy);
      copy.setAttribute(attrs.mid, String(midOf(canvas)));
      const img = canvasToImg(canvas, copy, url);
      if (canvas === session.target) markTarget(img, session);
      patches.push({ mid: midOf(canvas), html: dom.outerHTML(img) });
    }
    return patches;
  }

  function syncCanvasTimer(session) {
    if (session.hasCanvas && session.target) {
      if (!session.canvasTimer && typeof setInterval === "function") {
        session.canvasTimer = setInterval(() => {
          if (!session.target || !session.target.isConnected) return;
          if (!verifyTargetStillPinned(session)) return;
          const patches = diffCanvases(session);
          if (patches.length === 0) return;
          session.seq += 1;
          send({ kind: "patch", mirrorID: session.mirrorID, seq: session.seq, patches });
        }, CANVAS_CHECK_INTERVAL_MS);
      }
    } else if (session.canvasTimer && typeof clearInterval === "function") {
      clearInterval(session.canvasTimer);
      session.canvasTimer = null;
    }
  }

  // MARK: - 序列化

  // 不进镜像的元素：脚本、会改写整页地址或跳转的 <meta>/<base>，以及按原样输出文本、能拼出闭合标签的旧式标签。
  // 比较前一律转大写：SVG 里的 <script> 的 tagName 是小写。
  const DROP_TAGS = new Set(["SCRIPT", "NOSCRIPT", "TEMPLATE", "META", "BASE", "XMP", "NOEMBED", "NOFRAMES", "PLAINTEXT"]);
  // 嵌入别的文档或插件的元素：换成同尺寸的空占位，不在卡片里加载。
  const EMBED_TAGS = new Set(["IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "APPLET", "PORTAL", "FENCEDFRAME"]);
  // 值是地址的属性：只放行 http(s)、mailto/tel、图片 data: 和相对地址。
  const URL_ATTRS = new Set(["href", "src", "action", "xlink:href", "poster", "background", "cite", "longdesc", "lowsrc", "dynsrc", "manifest"]);
  // 本身就会另开文档、改提交地址或发请求的属性，不管值是什么都去掉。
  const DROP_ATTRS = new Set(["srcdoc", "formaction", "ping", "http-equiv", "attributionsrc"]);
  // 祖先链上不相干的兄弟只留这些属性做隐藏占位（:nth-child 这类按位置算的样式照旧成立）。
  const STUB_ATTRS = new Set(["id", "class", "style", "role"]);
  const SAFE_DATA_URL = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/;
  const nativeRemoveAttribute = typeof Element === "function" ? Element.prototype.removeAttribute : null;

  function removeAttr(el, name) {
    if (nativeRemoveAttribute) nativeRemoveAttribute.call(el, name);
    else el.removeAttribute(name);
  }

  /// 地址属性的值能不能留：先去掉浏览器解析时会忽略的空白和控制字符（`java\tscript:` 照样是 javascript:）。
  function isSafeURLValue(value) {
    const v = String(value).replace(/[\u0000-\u0020\u007f-\u009f]/g, "").toLowerCase();
    const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v)?.[1];
    if (!scheme) return true;
    if (scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel") return true;
    return scheme === "data" && SAFE_DATA_URL.test(v);
  }

  function shouldDrop(el) {
    const tag = dom.tagName(el);
    if (DROP_TAGS.has(tag)) return true;
    // 正文里的 <link> 只留样式表；preload、prefetch 这类只会在卡片里多发请求。
    if (tag === "LINK") return !/(^|\s)stylesheet(\s|$)/i.test(el.getAttribute("rel") || "");
    return false;
  }

  function escapeStyleText(css) {
    return String(css).replace(/<\/style/gi, "<\\/style");
  }

  /// 只留 `keep` 里的属性。
  function keepOnlyAttrs(el, keep) {
    const list = Array.from(dom.attributes(el) || []);
    for (const attr of list) {
      if (!keep.has(String(attr.name).toLowerCase())) removeAttr(el, attr.name);
    }
  }

  /// 只带标签名（嵌入元素换成 <div>）和占位属性的浅拷贝。
  function inertShallowClone(el) {
    const tag = dom.tagName(el);
    const copy = EMBED_TAGS.has(tag) ? document.createElement("div") : el.cloneNode(false);
    if (EMBED_TAGS.has(tag)) {
      for (const attr of Array.from(dom.attributes(el) || [])) {
        if (STUB_ATTRS.has(String(attr.name).toLowerCase())) copy.setAttribute(attr.name, attr.value);
      }
    }
    keepOnlyAttrs(copy, STUB_ATTRS);
    return copy;
  }

  /// 嵌入元素的替身：同 id/class/style、按源页面里的实际尺寸撑开的空 <div>。
  function embedPlaceholder(orig, copy) {
    const ph = document.createElement("div");
    for (const attr of Array.from(dom.attributes(copy) || [])) {
      const name = String(attr.name).toLowerCase();
      if (STUB_ATTRS.has(name) || name === attrs.mid) ph.setAttribute(attr.name, attr.value);
    }
    let rect = null;
    try { rect = orig.getBoundingClientRect(); } catch {}
    if (rect && rect.width > 0) ph.style.setProperty("width", rect.width + "px", "important");
    if (rect && rect.height > 0) ph.style.setProperty("height", rect.height + "px", "important");
    ph.style.setProperty("display", "inline-block", "important");
    return ph;
  }
  // 常见行内与矢量叶节点不会自带滚动条：scrollTop/Left 为 0 时跳过 scrollHeight/clientHeight 布局查询。
  const NON_SCROLLABLE_TAGS = new Set([
    "SPAN", "A", "IMG", "BR", "HR", "B", "I", "EM", "STRONG", "SMALL", "SUB", "SUP", "LABEL", "OPTION",
    "SVG", "PATH", "G", "CIRCLE", "RECT", "LINE", "POLYGON", "POLYLINE", "USE", "DEFS", "STOP", "LINEARGRADIENT"
  ]);

  function stripUnsafeAttrs(el) {
    const list = Array.from(dom.attributes(el) || []);
    for (const attr of list) {
      const name = String(attr.name).toLowerCase();
      if (name.startsWith("on") || DROP_ATTRS.has(name)) removeAttr(el, attr.name);
      else if (URL_ATTRS.has(name) && !isSafeURLValue(attr.value)) removeAttr(el, attr.name);
    }
  }

  function observeShadowRoot(session, shadowRoot) {
    if (!session || !shadowRoot || session.shadowRoots.has(shadowRoot)) return;
    session.shadowRoots.add(shadowRoot);
    if (typeof MutationObserver === "function") {
      const obs = new MutationObserver((records) => onMutations(session, records));
      obs.observe(shadowRoot, { subtree: true, childList: true, attributes: true, characterData: true });
      session.shadowObservers.push(obs);
    }
  }

  /// 把源页面元素 `orig` 的克隆 `copy` 改成可以安全独立显示的样子，并给每个元素标上编号（含 Shadow DOM 内节点和滚动位置）。
  /// 两棵树按元素子节点一一对应地往下走。
  function prepare(orig, copy, session) {
    copy.setAttribute(attrs.mid, String(midOf(orig)));
    stripUnsafeAttrs(copy);

    const tag = dom.tagName(orig);
    if (EMBED_TAGS.has(tag)) {
      const ph = embedPlaceholder(orig, copy);
      if (copy.replaceWith) copy.replaceWith(ph);
      return ph;
    }
    const origScrollTop = typeof orig.scrollTop === "number" ? orig.scrollTop : 0;
    const origScrollLeft = typeof orig.scrollLeft === "number" ? orig.scrollLeft : 0;
    // cloneNode 不会拷贝滚动位置：把可滚容器的 scrollTop/scrollLeft 写入属性，供卡片载入和打补丁后恢复。
    if (origScrollTop > 0 || origScrollLeft > 0 || !NON_SCROLLABLE_TAGS.has(tag)) {
      const hasScrollY = typeof orig.scrollHeight === "number" && typeof orig.clientHeight === "number" && orig.scrollHeight > orig.clientHeight + 1;
      const hasScrollX = typeof orig.scrollWidth === "number" && typeof orig.clientWidth === "number" && orig.scrollWidth > orig.clientWidth + 1;
      if (origScrollTop > 0 || origScrollLeft > 0 || hasScrollY || hasScrollX) {
        const anchor = scrollAnchorFor(session, orig, origScrollTop, origScrollLeft);
        if (origScrollTop > 0 || hasScrollY) copy.setAttribute(attrs.scrollTop, String(anchor.top));
        if (origScrollLeft > 0 || hasScrollX) copy.setAttribute(attrs.scrollLeft, String(anchor.left));
      }
      // 依赖外层 flex/grid 定高的可滚容器在快照里可能失去高度约束而被撑开，按源高度设 max-height 保留滚动条。
      if (hasScrollY && typeof getComputedStyle === "function" && orig.getBoundingClientRect) {
        try {
          const oy = getComputedStyle(orig).overflowY;
          if (oy === "auto" || oy === "scroll" || oy === "overlay") {
            const r = orig.getBoundingClientRect();
            if (r && r.height > 0) copy.style.setProperty("max-height", r.height + "px", "important");
          }
        } catch {}
      }
    }

    switch (tag) {
      case "IMG":
        if (orig.currentSrc) copy.setAttribute("src", orig.currentSrc);
        copy.removeAttribute("srcset");
        copy.removeAttribute("loading");
        break;
      case "INPUT":
        if (orig.type === "password") copy.removeAttribute("value");
        else if (orig.type === "checkbox" || orig.type === "radio") orig.checked ? copy.setAttribute("checked", "") : copy.removeAttribute("checked");
        else copy.setAttribute("value", orig.value);
        break;
      case "TEXTAREA":
        copy.textContent = orig.value;
        break;
      case "SELECT":
        if (orig.options && copy.options) {
          for (let i = 0; i < orig.options.length; i++) {
            if (orig.options[i].selected) copy.options[i]?.setAttribute("selected", "");
          }
        }
        break;
      case "STYLE":
        copy.textContent = escapeStyleText(copy.textContent || "");
        break;
      case "CANVAS": {
        if (session) session.hasCanvas = true;
        const dataURL = encodeCanvas(orig);
        if (dataURL) {
          if (session) session.canvasSnapshots.set(orig, dataURL);
          const img = canvasToImg(orig, copy, dataURL);
          if (copy.replaceWith) copy.replaceWith(img);
          return img;
        }
        break;
      }
    }

    const origKids = dom.children(orig);
    const copyKids = dom.children(copy);
    if (origKids && copyKids) {
      let copyIdx = 0;
      for (let i = 0; i < origKids.length && copyIdx < copyKids.length; i++) {
        const copyKid = copyKids[copyIdx];
        if (shouldDrop(copyKid)) {
          copyKid.remove();
          continue;
        }
        const prepared = prepare(origKids[i], copyKid, session);
        if (prepared !== copyKid && !copyKid.replaceWith && Array.isArray(copyKids)) {
          prepared.parentElement = copy;
          copyKids[copyIdx] = prepared;
        }
        copyIdx += 1;
      }
    }

    // Web Component 的显示内容在 shadow root 里，克隆带不走：递归 prepare 给内部节点也编 mid，写成声明式 shadow DOM。
    const shadowRoot = dom.shadowRoot(orig);
    if (shadowRoot) {
      observeShadowRoot(session, shadowRoot);
      const tpl = document.createElement("template");
      tpl.setAttribute("shadowrootmode", "open");
      const container = tpl.content || tpl;
      const appendNode = (node) => {
        if (typeof container.append === "function") container.append(node);
        else if (typeof container.appendChild === "function") container.appendChild(node);
      };
      try {
        const css = (shadowRoot.adoptedStyleSheets || []).map(sheetText).join("\n");
        if (css) {
          const st = document.createElement("style");
          st.textContent = escapeStyleText(css);
          appendNode(st);
        }
      } catch {
        // 读不了就算了
      }
      const shadowNodes = shadowRoot.childNodes
        ? Array.from(shadowRoot.childNodes)
        : Array.from(shadowRoot.children || []);
      for (const node of shadowNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (shouldDrop(node)) continue;
          const prepared = prepare(node, node.cloneNode(true), session);
          appendNode(prepared);
        } else if (typeof node.cloneNode === "function") {
          appendNode(node.cloneNode(true));
        }
      }
      if (typeof copy.prepend === "function") copy.prepend(tpl);
      else if (Array.isArray(copy.children)) {
        tpl.parentElement = copy;
        copy.children.unshift(tpl);
      }
    }
    return copy;
  }

  /// 容器第一次进镜像时记下它当时的滚动位置，之后重发快照都用这个值：源页后来怎么滚都不影响卡片（钉住即固定）。
  function scrollAnchorFor(session, orig, top, left) {
    const mid = midOf(orig);
    let anchor = session.scrollAnchors.get(mid);
    if (!anchor) {
      anchor = { top: Math.round(top), left: Math.round(left) };
      session.scrollAnchors.set(mid, anchor);
    }
    return anchor;
  }

  function serialize(el, session, { forSnapshot = false } = {}) {
    const copy = prepare(el, el.cloneNode(true), session);
    if (el === session.target) markTarget(copy, session, { forSnapshot });
    return dom.outerHTML(copy);
  }

  /// 目标元素按原宽度定死（祖先链上的兄弟换成了占位，外层的 grid、表格列宽会变）。
  function markTarget(copy, session, { forSnapshot = false } = {}) {
    copy.setAttribute(attrs.snapshotTarget, "");
    copy.style.setProperty("width", session.width + "px", "important");
    copy.style.setProperty("max-width", "none", "important");
    copy.style.setProperty("box-sizing", "border-box", "important");
    if (forSnapshot && session.target && typeof session.target.getBoundingClientRect === "function") {
      if (!session.pageScrollAnchor) {
        const r = session.target.getBoundingClientRect();
        session.pageScrollAnchor = { top: Math.max(0, Math.round(-r.top)), left: Math.max(0, Math.round(-r.left)) };
      }
      const { top, left } = session.pageScrollAnchor;
      if (top > 0) copy.setAttribute(attrs.pageScrollTop, String(top));
      if (left > 0) copy.setAttribute(attrs.pageScrollLeft, String(left));
    }
  }

  function sheetText(sheet) {
    return Array.from(sheet.cssRules).map((r) => r.cssText).join("\n");
  }

  /// 页面样式按 document.styleSheets 的顺序写成标签：CSS-in-JS 用 insertRule 插的规则不在 <style> 文本里，
  /// 这样才带得上。外链样式表写成 <link>（绝对地址）。
  function stylesHTML() {
    const parts = [];
    const esc = escapeStyleText;
    for (const sheet of Array.from(document.styleSheets)) {
      const owner = sheet.ownerNode;
      if (!owner || sheet.disabled) continue;
      const media = owner.getAttribute && owner.getAttribute("media");
      const mediaAttr = media ? ` media="${media.replace(/"/g, "&quot;")}"` : "";
      if (owner.tagName === "LINK") {
        parts.push(`<link ${attrs.style} rel="stylesheet" href="${owner.href.replace(/"/g, "&quot;")}"${mediaAttr}>`);
        continue;
      }
      let css;
      try {
        css = sheetText(sheet);
      } catch {
        css = owner.textContent || "";
      }
      parts.push(`<style ${attrs.style}${mediaAttr}>${esc(css)}</style>`);
    }
    try {
      const adopted = (document.adoptedStyleSheets || []).map(sheetText).join("\n");
      if (adopted) parts.push(`<style ${attrs.style}>${esc(adopted)}</style>`);
    } catch {
      // 忽略
    }
    return parts.join("");
  }

  /// 只要 `el` 自己的开闭标签（带属性），中间换成 `inner`。
  function shallowHTML(el, inner) {
    const copy = el.cloneNode(false);
    stripUnsafeAttrs(copy);
    const html = dom.outerHTML(copy);
    const close = `</${dom.tagName(copy).toLowerCase()}>`;
    return html.endsWith(close) ? html.slice(0, -close.length) + inner + close : html + inner;
  }

  /// 整份快照：<html>、<body> 和祖先链只留标签和属性；链上不相干的兄弟换成同标签同属性的隐藏空占位，
  /// 内容和布局都去掉，但 :nth-child、:first-child 这类按位置算的样式照旧成立。
  function snapshotHTML(session) {
    const target = session.target;
    const chain = [];
    for (let n = dom.parentElement(target); n && n !== document.documentElement && chain.length < 4096; n = dom.parentElement(n)) {
      chain.unshift(n);
    }
    let inner = serialize(target, session, { forSnapshot: true });
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i];
      const child = i === chain.length - 1 ? target : chain[i + 1];
      let before = "";
      let after = "";
      let seen = false;
      for (const sib of Array.from(dom.children(node) || [])) {
        if (sib === child) {
          seen = true;
          continue;
        }
        const sibTag = dom.tagName(sib);
        if (shouldDrop(sib) || sibTag === "STYLE" || sibTag === "LINK") continue;
        const stub = inertShallowClone(sib);
        stub.style.setProperty("display", "none", "important");
        if (seen) after += dom.outerHTML(stub);
        else before += dom.outerHTML(stub);
      }
      // <object> 的子元素是后备内容，目标可能就在里面：外壳换成 <div>，不让卡片加载插件或外部文档。
      const wrapped = EMBED_TAGS.has(dom.tagName(node)) ? inertShallowClone(node) : node.cloneNode(false);
      if (node !== document.body) {
        wrapped.style.setProperty("width", node.getBoundingClientRect().width + "px", "important");
        wrapped.style.setProperty("max-width", "none", "important");
        wrapped.style.setProperty("box-sizing", "border-box", "important");
      }
      inner = shallowHTML(wrapped, before + inner + after);
    }
    const head = `<meta charset="utf-8"><base href="${location.href.replace(/"/g, "&quot;")}">${session.stylesHTML}`;
    return "<!DOCTYPE html>" + shallowHTML(document.documentElement, `<head>${head}</head>${inner}`);
  }

  // MARK: - 会话

  function sendSnapshot(session) {
    if (!session.target) return;
    if (session.lastSnapshotHTML && !verifyTargetStillPinned(session, { force: true })) return;
    if (!session.rootMid) session.rootMid = midOf(session.target);
    session.width = session.target.getBoundingClientRect().width;
    session.seq = 0;
    session.hasCanvas = false;
    session.dormant = false;
    session.dormantSince = 0;
    session.stylesKey = styleKey();
    session.stylesHTML = stylesHTML();
    const html = snapshotHTML(session);
    session.lastSnapshotHTML = html;
    session.lastBaseURL = location.href;
    syncCanvasTimer(session);
    send({ kind: "snapshot", mirrorID: session.mirrorID, seq: 0, html, baseURL: location.href });
  }

  /// 元素回来后原地重绑：样式变了先发 styles，再把新目标子树按原 rootMid 发 rebind，卡片不拆整只 WKWebView、不丢滚动位置。
  function sendRebind(session) {
    if (!session.target || !session.rootMid) return;
    session.width = session.target.getBoundingClientRect().width;
    session.hasCanvas = false;
    const key = styleKey();
    if (key !== session.stylesKey) {
      session.stylesKey = key;
      session.stylesHTML = stylesHTML();
      session.seq += 1;
      send({ kind: "styles", mirrorID: session.mirrorID, seq: session.seq, html: session.stylesHTML });
    }
    const html = serialize(session.target, session, { forSnapshot: true });
    session.seq += 1;
    send({ kind: "rebind", mirrorID: session.mirrorID, seq: session.seq, rootMid: session.rootMid, html });
    syncCanvasTimer(session);
  }

  function styleKey() {
    const sheets = document.styleSheets;
    let n = 0;
    for (let i = 0; i < sheets.length; i++) {
      try { n += sheets[i].cssRules.length; } catch { n += 1; }
    }
    return sheets.length + ":" + n;
  }

  /// 高频 DOM 变动的合并节流窗口（ms）：首包立即发送（保证交互响应与单测即时性），窗口内的爆发改动合批延后一次发送。
  const MUTATION_THROTTLE_MS = 50;

  /// 把这批变化归到「离变化最近、镜像里已有编号」的元素上，去掉被别的包含的，整块重发。
  function onMutations(session, records) {
    if (!session.target || !session.target.isConnected) {
      if (session.target) reacquire(session);
      return;
    }
    if (!session.pendingMutationRoots) session.pendingMutationRoots = new Set();
    for (const rec of records) {
      let el = rec.target.nodeType === Node.ELEMENT_NODE
        ? rec.target
        : (rec.target.parentElement || rec.target.host || null);
      while (el && el !== session.target && !mids.has(el)) el = parentAcrossShadow(el);
      if (!el || !isInsideTarget(session.target, el)) el = session.target;
      session.pendingMutationRoots.add(el);
    }
    const now = Date.now();
    const lastFlush = session.lastMutationFlushAt || 0;
    if (now - lastFlush >= MUTATION_THROTTLE_MS || typeof setTimeout !== "function") {
      if (session.mutationTimer && typeof clearTimeout === "function") {
        clearTimeout(session.mutationTimer);
        session.mutationTimer = null;
      }
      flushPendingMutations(session);
      return;
    }
    if (!session.mutationTimer) {
      const wait = Math.max(1, MUTATION_THROTTLE_MS - (now - lastFlush));
      session.mutationTimer = setTimeout(() => {
        session.mutationTimer = null;
        if (sessions.get(session.mirrorID) === session && session.target && !session.dormant) {
          flushPendingMutations(session);
        }
      }, wait);
    }
  }

  function flushPendingMutations(session) {
    const roots = session.pendingMutationRoots;
    if (!roots || roots.size === 0) return;
    session.pendingMutationRoots = new Set();
    if (!session.target || !session.target.isConnected) {
      if (session.target) reacquire(session);
      return;
    }
    if (!verifyTargetStillPinned(session)) return;
    session.lastMutationFlushAt = Date.now();
    const list = Array.from(roots).filter((el) => {
      if (!el || !el.isConnected || !isInsideTarget(session.target, el)) return false;
      for (let p = parentAcrossShadow(el); p && isInsideTarget(session.target, p); p = parentAcrossShadow(p)) {
        if (roots.has(p)) return false;
        if (p === session.target) break;
      }
      return true;
    });
    if (list.length === 0) return;
    const patchedSet = new Set(list);
    if (list.includes(session.target)) {
      session.width = session.target.getBoundingClientRect().width;
    }
    const patches = list.map((el) => ({ mid: midOf(el), html: serialize(el, session) }));
    if (session.hasCanvas && Date.now() - session.lastCanvasCheckAt >= CANVAS_MIN_MUTATION_INTERVAL_MS) {
      session.lastCanvasCheckAt = Date.now();
      const excludeCanvases = new Set();
      for (const root of patchedSet) {
        for (const c of collectCanvases(root)) excludeCanvases.add(c);
      }
      patches.push(...diffCanvases(session, excludeCanvases));
    }
    if (patches.length === 0) return;
    session.seq += 1;
    send({ kind: "patch", mirrorID: session.mirrorID, seq: session.seq, patches });
    maybeSendStyles(session);
  }

  /// 目标里有变化时只比规则数（便宜，每批变化都要比）：CSS-in-JS 插新规则会改数量。
  /// head 里有变化（改了 <style> 文本、换了 <link> 地址）时规则数可能不变，要比整份样式内容。
  function maybeSendStyles(session, { compareContent = false } = {}) {
    const key = styleKey();
    if (key === session.stylesKey && !compareContent) return;
    const html = stylesHTML();
    if (html === session.stylesHTML) {
      session.stylesKey = key;
      return;
    }
    session.stylesKey = key;
    session.stylesHTML = html;
    session.seq += 1;
    send({ kind: "styles", mirrorID: session.mirrorID, seq: session.seq, html });
  }

  /// 目标暂时找不到了（被虚拟列表卸载/回收）：不再结束会话，保留选择器、指纹、快照与 body 观察器，
  /// 卡片继续显示最后内容；元素重新出现后按唯一身份重绑。真正的脱离（关标签页/换页）由后台负责。
  function hibernate(session, reason = "lost") {
    if (!session || sessions.get(session.mirrorID) !== session || session.dormant) return;
    disconnectTargetObservers(session);
    session.headWatch?.disconnect();
    session.headWatch = null;
    stopPopupWatch(session);
    if (session.fingerprintTimer && typeof clearTimeout === "function") clearTimeout(session.fingerprintTimer);
    session.fingerprintTimer = null;
    if (session.mutationTimer && typeof clearTimeout === "function") clearTimeout(session.mutationTimer);
    session.mutationTimer = null;
    session.pendingMutationRoots = null;
    if (session.canvasTimer && typeof clearInterval === "function") clearInterval(session.canvasTimer);
    session.canvasTimer = null;
    session.hoveredEl = null;
    session.target = null;
    session.dormant = true;
    session.dormantSince = Date.now();
    ensurePageWatcher();
    scheduleDormantScan();
    send({ kind: "dormant", mirrorID: session.mirrorID, seq: session.seq, reason });
  }

  function disconnectTargetObservers(session) {
    session.observer?.disconnect();
    session.observer = null;
    for (const obs of session.shadowObservers) obs.disconnect();
    session.shadowObservers = [];
    session.shadowRoots.clear();
  }

  function attach(session, target) {
    disconnectTargetObservers(session);
    session.target = target;
    session.observer = new MutationObserver((records) => onMutations(session, records));
    session.observer.observe(target, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  function disconnectObservers(session) {
    disconnectTargetObservers(session);
    session.headWatch?.disconnect();
    session.headWatch = null;
    stopPopupWatch(session);
    if (session.fingerprintTimer && typeof clearTimeout === "function") {
      clearTimeout(session.fingerprintTimer);
    }
    session.fingerprintTimer = null;
    if (session.mutationTimer && typeof clearTimeout === "function") {
      clearTimeout(session.mutationTimer);
    }
    session.mutationTimer = null;
    session.pendingMutationRoots = null;
    if (session.canvasTimer && typeof clearInterval === "function") {
      clearInterval(session.canvasTimer);
    }
    session.canvasTimer = null;
    session.hoveredEl = null;
  }

  function stopSession(session) {
    disconnectObservers(session);
    sessions.delete(session.mirrorID);
    refreshPageWatcher();
  }

  /// 卡片不再看镜像（开了独立登录，或卡片关了；主应用对这两种发的是同一个停止指令）：放掉观察器和对目标的强引用，
  /// 只留镜像编号、选择器和目标的弱引用。卡片切回共享登录再要镜像时据此接着镜像；卡片关了就一直停着，页面换掉时随之消失。
  function pauseSession(session) {
    disconnectObservers(session);
    if (session.target) session.pausedTarget = new WeakRef(session.target);
    session.prePauseDormant = session.dormant;
    session.target = null;
    session.dormant = false;
    session.dormantSince = 0;
    refreshPageWatcher();
  }

  /// 休眠/暂停状态重连时补发最后一份快照和 dormant：卡片即使无本地缓存（无痕）也能显示最后画面，不必打开自己网页。
  function sendDormantWithLastSnapshot(session) {
    session.dormant = true;
    session.dormantSince = Date.now();
    session.target = null;
    ensurePageWatcher();
    scheduleDormantScan();
    if (session.lastSnapshotHTML) {
      send({ kind: "snapshot", mirrorID: session.mirrorID, seq: 0, html: session.lastSnapshotHTML,
             baseURL: session.lastBaseURL || session.originURL });
    }
    send({ kind: "dormant", mirrorID: session.mirrorID, seq: 0, reason: "lost" });
  }

  // Reacquisition requires a unique anchor. A live node without one may keep
  // streaming, but its position, text and dimensions never authorize a new node.
  function bestReacquireCandidate(session) {
    if (!identityRules.samePage(session.originURL, location.href)) return null;
    const legacyID = !session.identity && /^#[a-z_][\w-]{1,95}$/i.test(session.selector);
    const anchor = legacyID ? { key: "dom:id:" + session.selector.slice(1), rootSelector: session.selector } : session.identity;
    const result = identityRules.resolve(document, anchor);
    if (legacyID && result.element && !matchesElementFingerprint(session, result.element)) return null;
    if (result.status !== "matched") return null;
    if (identityRules.compareState(session.viewState, identityRules.viewState(result.element)) !== "matched") return null;
    return result.element;
  }

  function reacquire(session) {
    const next = bestReacquireCandidate(session);
    if (!next) {
      hibernate(session, "lost");
      return false;
    }
    if (!matchesElementFingerprint(session, next)) {
      hibernate(session, "lost");
      return false;
    }
    adoptRootMid(session, next);
    const hadSnapshot = Boolean(session.lastSnapshotHTML);
    session.dormant = false;
    session.dormantSince = 0;
    observe(session, next);
    if (hadSnapshot && session.rootMid) sendRebind(session);
    else sendSnapshot(session);
    return true;
  }

  /// 接着镜像停下的会话：原元素还在页面上就用它，被网页重新渲染掉了就按唯一身份找；对不上或找不到就休眠等待。
  function resumeSession(session) {
    const previous = session.pausedTarget?.deref();
    session.pausedTarget = null;
    let target = previous && previous.isConnected ? previous : null;
    if (target && !matchesElementFingerprint(session, target)) target = null;
    if (!target) {
      target = bestReacquireCandidate(session);
      if (target) adoptRootMid(session, target);
    }
    if (!target) {
      session.prePauseDormant = false;
      sendDormantWithLastSnapshot(session);
      return false;
    }
    session.prePauseDormant = false;
    session.dormant = false;
    session.dormantSince = 0;
    observe(session, target);
    sendSnapshot(session);
    return true;
  }

  // MARK: - 页面共享观察器（目标断开检测 + 休眠重绑扫描）

  function ensurePageWatcher() {
    if (!pageObserver && typeof MutationObserver !== "undefined" && document.body) {
      pageObserver = new MutationObserver(() => {
        scheduleLiveCheck();
        scheduleDormantScan();
      });
      pageObserver.observe(document.body, { childList: true, subtree: true, attributes: true,
        attributeFilter: ["id", "class", "aria-controls", "aria-selected", "aria-checked", "aria-busy", "aria-pressed", ...identityRules.entityAttributes] });
      window.navigation?.addEventListener("currententrychange", scheduleLiveCheck);
      window.addEventListener("hashchange", scheduleLiveCheck);
      window.addEventListener("popstate", scheduleLiveCheck);
    }
    if (!pageVisibilityHandler && typeof document !== "undefined" && typeof document.addEventListener === "function") {
      pageVisibilityHandler = () => {
        if (document.visibilityState === "visible") {
          for (const session of sessions.values()) session.hiddenNoticeSentWhileHidden = false;
          scheduleDormantScan(0);
        }
      };
      document.addEventListener("visibilitychange", pageVisibilityHandler);
    }
  }

  function hasWatchedSessions() {
    for (const session of sessions.values()) {
      if (session.target || session.dormant) return true;
    }
    return false;
  }

  function refreshPageWatcher() {
    if (hasWatchedSessions()) {
      ensurePageWatcher();
      return;
    }
    window.navigation?.removeEventListener("currententrychange", scheduleLiveCheck);
    window.removeEventListener("hashchange", scheduleLiveCheck);
    window.removeEventListener("popstate", scheduleLiveCheck);
    pageObserver?.disconnect();
    pageObserver = null;
    if (liveWatchTimer && typeof clearTimeout === "function") clearTimeout(liveWatchTimer);
    liveWatchTimer = null;
    if (dormantScanTimer && typeof clearTimeout === "function") clearTimeout(dormantScanTimer);
    dormantScanTimer = null;
    if (pageVisibilityHandler && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", pageVisibilityHandler);
    }
    pageVisibilityHandler = null;
  }

  function scheduleLiveCheck() {
    if (liveWatchTimer || typeof setTimeout !== "function") return;
    liveWatchTimer = setTimeout(() => {
      liveWatchTimer = null;
      for (const session of sessions.values()) {
        if (!session.target || session.dormant) continue;
        if (!session.target.isConnected) reacquire(session);
        else if (session.identity || !identityRules.samePage(session.originURL, location.href)) verifyTargetStillPinned(session);
      }
    }, LIVE_CHECK_INTERVAL_MS);
  }

  function scheduleDormantScan(delay = null) {
    if (dormantScanTimer || typeof setTimeout !== "function") return;
    let hasDormant = false;
    let lowPower = false;
    const now = Date.now();
    for (const session of sessions.values()) {
      if (!session.dormant) continue;
      hasDormant = true;
      if (session.dormantSince > 0 && now - session.dormantSince > DORMANT_LOW_POWER_AFTER_MS) lowPower = true;
    }
    if (!hasDormant) return;
    let wait = delay;
    if (wait === null) wait = lowPower ? DORMANT_LOW_POWER_SCAN_INTERVAL_MS : DORMANT_SCAN_INTERVAL_MS;
    dormantScanTimer = setTimeout(() => {
      dormantScanTimer = null;
      if (document.visibilityState === "hidden") return;
      const scanNow = Date.now();
      for (const session of [...sessions.values()]) {
        if (!session.dormant) continue;
        // 休眠太久仍没等到元素：结束会话并交给卡片保留最后快照，避免长开标签页一直留观察器。
        if (session.dormantSince > 0 && scanNow - session.dormantSince > DORMANT_MAX_WAIT_MS) {
          stopSession(session);
          send({ kind: "detached", mirrorID: session.mirrorID, seq: session.seq + 1, reason: "lost" });
          continue;
        }
        reacquire(session);
      }
      refreshPageWatcher();
    }, wait);
  }

  function observe(session, target) {
    attach(session, target);
    session.headWatch?.disconnect();
    session.headWatch = null;
    ensurePageWatcher();
    // head 里加了样式（按需加载的组件样式、CSS-in-JS 新插的 <style>）；
    // 先过滤掉与样式无关的 <title>/<meta>/<script> 变化（如未读数刷新标题），避免每次跳数字都全量序列化所有 CSS 规则。
    function isStyleRelevantNode(node) {
      if (!node) return false;
      const el = node.nodeType === Node.ELEMENT_NODE ? node : dom.parentElement(node);
      if (!el) return false;
      const tag = dom.tagName(el);
      if (tag === "STYLE") return true;
      if (tag === "LINK") {
        const rel = typeof el.getAttribute === "function" ? (el.getAttribute("rel") || "").toLowerCase() : "";
        return !rel || rel.includes("stylesheet");
      }
      return false;
    }
    function headRecordsAffectStyles(records) {
      for (const r of records) {
        if (r.type === "childList") {
          if (isStyleRelevantNode(r.target)) return true;
          for (const n of r.addedNodes) if (isStyleRelevantNode(n)) return true;
          for (const n of r.removedNodes) if (isStyleRelevantNode(n)) return true;
        } else if (isStyleRelevantNode(r.target)) {
          return true;
        }
      }
      return false;
    }
    session.headWatch = new MutationObserver((records) => {
      if (session.headStylePending || !headRecordsAffectStyles(records)) return;
      session.headStylePending = true;
      Promise.resolve().then(() => {
        session.headStylePending = false;
        if (session.target) maybeSendStyles(session, { compareContent: true });
      });
    });
    session.headWatch.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
  }

  function makeSession(mirrorID, target, selector, identity, initialFingerprint, rootMid) {
    return {
      mirrorID,
      selector,
      identity: identity || null,
      originURL: location.href,
      viewState: identity?.viewState || (target && identityRules.viewState(target)),
      itemText: identityRules.isItem(target) || identityRules.positional.test(selector || "") ? readElementText(target).trim() : null,
      pinnedWindowScroll: { x: window.scrollX || 0, y: window.scrollY || 0 },
      target: null,
      pausedTarget: null,
      prePauseDormant: false,
      rootMid,
      dormant: false,
      dormantSince: 0,
      lastSnapshotHTML: null,
      lastBaseURL: null,
      seq: 0,
      width: 0,
      stylesKey: "",
      stylesHTML: "",
      observer: null,
      headWatch: null,
      shadowRoots: new Set(),
      shadowObservers: [],
      // 钉住时的样子（基线）和上次核对通过时的样子，见 matchesElementFingerprint。
      pinnedFingerprint: initialFingerprint,
      fingerprint: initialFingerprint ? { ...initialFingerprint, tokens: [...initialFingerprint.tokens] } : null,
      lastFingerprintCheckAt: 0,
      fingerprintTimer: null,
      // 卡片该停在哪：钉住时（首份快照）的滚动位置，之后只随卡片里的滚动更新。重发快照时按它写，不按源页当前位置写。
      scrollAnchors: new Map(),
      pageScrollAnchor: null,
      hiddenNoticeSentWhileHidden: false,
      lastHiddenNoticeAt: 0,
      hoveredEl: null,
      hasCanvas: false,
      canvasSnapshots: new WeakMap(),
      canvasTimer: null,
      lastCanvasCheckAt: 0,
      popupWatchUntil: 0,
      popupBaseline: null,
      popupObserver: null,
      popupTimer: null
    };
  }

  function start(mirrorID, target, selector, identity = null) {
    if (!mirrorID || !target) return;
    const initialFingerprint = captureFingerprint(target);
    const rootMid = midOf(target);
    const session = makeSession(mirrorID, target, selector, identity, initialFingerprint, rootMid);
    sessions.set(mirrorID, session);
    observe(session, target);
    sendSnapshot(session);
  }

  /// 导航复活时目标还没渲染出来（X/GitHub 前端渲染）：先建休眠会话，等 DOM 出现后由休眠扫描重绑并发快照。
  function startDormant(mirrorID, descriptor) {
    const fallback = descriptor && descriptor.fallback ? descriptor.fallback : null;
    let fingerprint = null;
    if (fallback && (fallback.textSnippet || fallback.rectInViewport)) {
      fingerprint = createFingerprint(fallback.textSnippet || "", fallback.tag || "", fallback.rectInViewport || null);
      if (!fingerprint.tokens.length && !(fingerprint.width > 0 && fingerprint.height > 0)) fingerprint = null;
    }
    const session = makeSession(mirrorID, null, descriptor ? descriptor.selector || null : null,
                                 descriptor ? descriptor.identity || null : null, fingerprint, null);
    session.originURL = descriptorPage(descriptor);
    session.dormant = true;
    session.dormantSince = Date.now();
    sessions.set(mirrorID, session);
    ensurePageWatcher();
    scheduleDormantScan();
    send({ kind: "dormant", mirrorID, seq: 0, reason: "lost" });
  }

  function descriptorPage(descriptor) {
    if (!descriptor.url) return descriptor.identity?.pageKey || location.href;
    return identityRules.samePage(descriptor.permalink, location.href) ? descriptor.permalink : descriptor.url;
  }

  function findTargetForDescriptor(descriptor) {
    return bestReacquireCandidate({
      originURL: descriptorPage(descriptor),
      selector: descriptor.selector,
      identity: descriptor.identity,
      viewState: descriptor.identity?.viewState
    });
  }

  function highlightElement(el) {
    if (!el || !el.style) return;
    const prevOutline = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = "2px solid rgba(10, 132, 255, 0.95)";
    el.style.outlineOffset = "2px";
    if (typeof setTimeout === "function") {
      setTimeout(() => {
        if (!el.isConnected) return;
        el.style.outline = prevOutline || "";
        el.style.outlineOffset = prevOffset || "";
      }, 1500);
    }
  }

  function locateTarget(target) {
    if (target && typeof target.scrollIntoView === "function") {
      try { target.scrollIntoView({ block: "center", inline: "nearest" }); } catch {}
      highlightElement(target);
      return true;
    }
    return false;
  }

  // 页面从 bfcache 恢复：冻结期间卡片已转为保留态，把当前快照再推一次即可复活镜像。
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pageshow", (event) => {
      if (!event || !event.persisted) return;
      for (const session of [...sessions.values()]) {
        if (session.dormant) {
          ensurePageWatcher();
          scheduleDormantScan(0);
          continue;
        }
        if (session.pausedTarget || !session.target) continue;
        if (session.target.isConnected) {
          sendSnapshot(session);
          continue;
        }
        const next = bestReacquireCandidate(session);
        if (next) {
          adoptRootMid(session, next);
          observe(session, next);
          sendSnapshot(session);
        } else {
          hibernate(session, "lost");
        }
      }
    });
  }

  // 回应 { ok }：这个页面里还有没有这个镜像会话。后台据此判断会话是否已失效（浏览器重启过、页面换过）。
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "PIN_MIRROR_HAS_SESSION") {
      const session = sessions.get(message.mirrorID);
      sendResponse({ ok: Boolean(session && session.originURL === location.href), originURL: session?.originURL });
      return;
    }
    if (message.type === "PIN_MIRROR_ALIVE") {
      const session = sessions.get(message.mirrorID);
      sendResponse({ ok: Boolean(session) });
      return;
    }
    if (message.type === "PIN_MIRROR_REVIVE") {
      const descriptor = message.descriptor || {};
      const existing = sessions.get(message.mirrorID);
      if (existing) {
        // 已有会话（可能是瞬时 sendMessage 失败触发的复活）：按重发处理，不重建指纹基线。
        if (existing.target && existing.target.isConnected) {
          sendSnapshot(existing);
          sendResponse(existing.dormant ? { ok: true, dormant: true } : { ok: true });
          return;
        }
        const resumed = resumeSession(existing);
        sendResponse(resumed ? { ok: true } : { ok: true, dormant: true });
        return;
      }
      const target = findTargetForDescriptor(descriptor);
      if (!target) {
        startDormant(message.mirrorID, descriptor);
        sendResponse({ ok: true, dormant: true });
        return;
      }
      start(message.mirrorID, target, descriptor.selector || null, descriptor.identity || null);
      sendResponse({ ok: true });
      return;
    }
    if (message.type === "PIN_LOCATE_TARGET") {
      let session = message.mirrorID ? sessions.get(message.mirrorID) : null;
      if (!message.mirrorID) session = sessions.values().next().value || null;
      if (!session) {
        sendResponse({ ok: false });
        return;
      }
      let target = session.target && session.target.isConnected ? session.target : null;
      if (!target) {
        const paused = session.pausedTarget?.deref();
        if (paused && paused.isConnected) target = paused;
      }
      if (!target) target = bestReacquireCandidate(session);
      if (target && session.dormant) reacquire(session);
      const located = locateTarget(target);
      if (!located && session.pinnedWindowScroll && typeof window.scrollTo === "function") {
        window.scrollTo(session.pinnedWindowScroll.x, session.pinnedWindowScroll.y);
        ensurePageWatcher();
        scheduleDormantScan(0);
      }
      sendResponse({ ok: true, located });
      return;
    }
    if (message.type === "PIN_MIRROR_HOST_PAUSED") {
      // 主应用断开：暂停页面里的观察器与扫描，保留会话和选择器；重连后的重发指令会重新恢复。
      for (const session of sessions.values()) {
        pauseSession(session);
      }
      sendResponse({ ok: true });
      return;
    }
    if (!["PIN_MIRROR_RESEND", "PIN_MIRROR_STOP", "PIN_MIRROR_INPUT", "PIN_MIRROR_CLICK"].includes(message.type)) return;
    const session = sessions.get(message.mirrorID);
    if (message.type === "PIN_MIRROR_STOP") {
      if (session) {
        if (message.final === true) stopSession(session);
        else pauseSession(session);
      }
      sendResponse({ ok: true });
      return;
    }
    if (!session) {
      sendResponse({ ok: false });
      return;
    }
    if (message.type === "PIN_MIRROR_RESEND") {
      if (session.dormant || session.prePauseDormant) {
        sendDormantWithLastSnapshot(session);
        sendResponse({ ok: true, dormant: true });
        return;
      }
      if (session.pausedTarget || !session.target) {
        const resumed = resumeSession(session);
        sendResponse(resumed ? { ok: true } : { ok: true, dormant: true });
        return;
      }
      if (session.target.isConnected) sendSnapshot(session);
      else reacquire(session);
      sendResponse(session.dormant ? { ok: true, dormant: true } : { ok: true });
      return;
    }
    if (message.type === "PIN_MIRROR_INPUT") {
      handleMirrorInput(session, message.mid, message.input);
    } else if (message.type === "PIN_MIRROR_CLICK") {
      handleMirrorInput(session, message.mid, { kind: kinds.click });
    }
    sendResponse({ ok: true });
  });

  window.__peekPinMirror = { start, createFingerprint, matchesFingerprint };
})();
