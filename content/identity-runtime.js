// One contract for the service worker, source-page mirror and WebKit tracker.
// A missing candidate may appear later. A conflict must never fall through to a weaker rule.
(() => {
  const entityAttributes = ["data-item-id", "data-post-id", "data-product-id", "data-order-id", "data-record-id", "data-symbol", "data-entity-id", "data-row-key", "data-id"];
  const entitySelector = entityAttributes.map(name => "[" + name + "]").join(",");
  const repeating = 'li,tr,article,[role="row"],[role="listitem"],[role="option"],[role="article"]';
  const genericID = /^(root|app|__next|__nuxt|main|content|wrapper|slot|row|item|cell)([-_]?\d+)?$/i;
  const positional = /:nth-|:first-|:last-|:only-/;
  const isEntity = key => /^(x:status:|gh:(comment|file):|dom:entity:)/.test(key || "");
  const isItem = el => /^(LI|TR|ARTICLE)$/.test(el?.tagName) || !!el?.closest?.(repeating);

  function pageKey(url) {
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return null;
      return u.origin + u.pathname + u.search + u.hash;
    } catch { return null; }
  }

  function samePage(a, b) {
    const key = pageKey(a);
    return !!key && key === pageKey(b);
  }

  function unique(root, rule) {
    if (!root || !rule || positional.test(rule)) return { status: "unknown" };
    try {
      const hits = root.querySelectorAll ? root.querySelectorAll(rule) : [root.querySelector(rule)].filter(Boolean);
      if (!hits.length) return { status: "missing" };
      if (hits.length > 1) return { status: "ambiguous" };
      return { status: "matched", element: hits[0] };
    } catch { return { status: "unknown" }; }
  }

  function resolve(root, anchor) {
    if (anchor?.version != null && anchor.version !== 2) return { status: "unknown" };
    const entity = isEntity(anchor?.key);
    if (!entity && (!/^dom:(id|module):/.test(anchor?.key) || genericID.test(anchor.rootSelector?.replace(/^#/, "")))) {
      return { status: "unknown" };
    }
    let result = unique(root, anchor.rootSelector);
    if (result.status !== "matched") return result;
    if (anchor.subSelector) result = unique(result.element, anchor.subSelector);
    if (result.status !== "matched") return result;
    const el = result.element;
    if (!entity && (isItem(el) || el.closest?.(entitySelector))) return { status: "conflict" };
    const r = el.getBoundingClientRect();
    if (el.isConnected === false || !(r.width > 0 && r.height > 0) || el.closest?.('[aria-busy="true"]')
        || el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return { status: "notReady" };
    return result;
  }

  // A panel can be shared by multiple tabs. aria-controls relates the tabs to
  // their panel, but cannot identify which one is selected.
  const tabGroup = '[role="tablist"],.tabs,.tab-list,.tablist,.nav-tabs';
  const tabControl = '[role="tab"],.tab,:is(' + tabGroup + ') > :is(button,a,li,[data-tab])';
  const controlsSelector = tabControl + ',select,[role="radio"],[aria-pressed],input[type="radio"],[role="option"][aria-selected]';
  const unknownState = () => ({ unknown: true, values: [] });

  function externalTabs(el) {
    const doc = el?.ownerDocument;
    if (!doc || !el.parentElement) return [];
    const panel = el.closest('[role="tabpanel"]') || el;
    // Prefer explicit relationships. Do not attach other dashboards' tab lists.
    if (panel.id && panel.id.length <= 128) {
      const related = doc.querySelectorAll('[aria-controls~="' + CSS.escape(panel.id) + '"]');
      const tabs = Array.from(related).filter(t => !el.contains(t) &&
        (t.matches(tabControl) || t.hasAttribute("aria-selected") || t.hasAttribute("aria-pressed")));
      if (tabs.length) return tabs;
    }
    const adjacent = panel.previousElementSibling;
    if (!adjacent?.matches(tabGroup)) return [];
    const tabs = Array.from(adjacent.querySelectorAll(tabControl));
    return tabs.some(t => t.hasAttribute("aria-controls")) ? [] : tabs;
  }

  function tabName(tab) {
    return tab.getAttribute("data-tab") || tab.getAttribute("value") || tab.id ||
      tab.getAttribute("aria-label") || tab.textContent?.trim() || tab.innerText?.trim();
  }

  function selectedTab(tab) {
    for (const name of ["aria-selected", "aria-pressed", "aria-checked"]) {
      const value = tab.getAttribute(name);
      if (value != null) return value === "true";
    }
    return tab.getAttribute("data-state") === "active" ||
      ["active", "selected", "is-active", "is-selected"].some(c => tab.classList?.contains(c));
  }

  // A cropped mirror omits external controls. Only that mirror may reuse the
  // source's recorded selection. A real page must always prove it independently.
  function viewState(el, mirrorState = null) {
    const controls = el?.querySelectorAll?.(controlsSelector) || [];
    // Snapshot siblings are empty layout placeholders, not controls.
    const outside = mirrorState ? [] : externalTabs(el);
    if (controls.length + outside.length > 64) return unknownState();
    const values = [];
    const groups = new Map();
    for (const field of controls) {
      const role = field.getAttribute("role") || field.tagName;
      if (role === "tab" || field.matches?.(tabControl)) {
        const group = field.closest?.(tabGroup) || field.parentElement;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(field);
        continue;
      }
      if (field.tagName === "SELECT") {
        for (const option of field.selectedOptions || []) values.push("select:" + option.value);
        continue;
      }
      if (!field.checked && !["aria-selected", "aria-checked", "aria-pressed"].some(name => field.getAttribute(name) === "true")) continue;
      const name = field.getAttribute("value") || field.getAttribute("aria-label") || field.id || field.innerText?.trim();
      if (!name) return unknownState();
      values.push(role + ":" + name);
    }
    if (outside.length) groups.set(outside, outside);
    for (const tabs of groups.values()) {
      const selected = tabs.filter(selectedTab);
      if (selected.length !== 1) return unknownState();
      const name = tabName(selected[0]);
      if (!name || tabs.some(t => t !== selected[0] && tabName(t) === name)) return unknownState();
      values.push((tabs === outside ? "external:tab:" : "tab:") + name);
    }
    if (mirrorState?.values) {
      values.push(...mirrorState.values.filter(v => v.startsWith("external:tab:")));
    }
    // Older cards may only have the rendered heading. Do not scan a list's changing headlines.
    const label = el?.querySelector?.('h1,h2,h3,h4,[role="heading"],caption')?.textContent
      || (!el?.children?.length ? el?.innerText || el?.textContent : "");
    const period = label?.trim().slice(0, 96).match(/^(daily|weekly|monthly|quarterly|yearly|annual)\b|^(日报|周报|月报|季报|年报|日线|周线|月线)/i);
    if (period) values.push("period:" + period[0].toLowerCase());
    if (values.length > 32 || values.some(v => v.length > 128)) return unknownState();
    return { unknown: false, values };
  }

  function compareState(expected, current) {
    if (!expected) return "matched"; // pre-v2, compare live mirror evidence at handoff
    if (!current || expected.unknown || current.unknown) return "unknown";
    return JSON.stringify(expected.values) === JSON.stringify(current.values) ? "matched" : "conflict";
  }

  globalThis.__pinIdentity = Object.freeze({
    entityAttributes, entitySelector, repeating, genericID, positional, isEntity, isItem,
    pageKey, samePage, unique, resolve, viewState, compareState
  });
})();
