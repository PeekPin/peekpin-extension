// Shared DOM attributes and input kinds live here; sync the WK resource with scripts/sync-mirror-runtime.cjs.
(() => {
  const attributes = Object.freeze({
    mid: "data-pin-mid",
    snapshotTarget: "data-pin-snapshot-target",
    scrollTop: "data-pin-scroll-top",
    scrollLeft: "data-pin-scroll-left",
    pageScrollTop: "data-pin-page-scroll-top",
    pageScrollLeft: "data-pin-page-scroll-left",
    style: "data-pin-style"
  });
  const inputKinds = Object.freeze({
    click: "click", dblclick: "dblclick", scroll: "scroll", input: "input",
    change: "change", key: "key", hover: "hover", leave: "leave"
  });

  // Page markup can shadow DOM properties (<form><input name="children">), so read them through the
  // native prototype getters. Non-DOM test doubles fall back to plain property access.
  function nativeGetter(ctorName, name) {
    try {
      const ctor = globalThis[ctorName];
      return typeof ctor === "function" ? Object.getOwnPropertyDescriptor(ctor.prototype, name)?.get || null : null;
    } catch {
      return null;
    }
  }
  function domReader(ctorName, name) {
    const getter = nativeGetter(ctorName, name);
    return (node) => {
      if (node == null) return null;
      if (getter) {
        // A throwing native getter means the node is not of that type; never fall back to the (shadowable) property.
        try { return getter.call(node) ?? null; } catch { return null; }
      }
      return node[name] ?? null;
    };
  }
  const readTagName = domReader("Element", "tagName");
  const dom = Object.freeze({
    parentElement: domReader("Node", "parentElement"),
    parentNode: domReader("Node", "parentNode"),
    children: domReader("Element", "children"),
    attributes: domReader("Element", "attributes"),
    shadowRoot: domReader("Element", "shadowRoot"),
    outerHTML: domReader("Element", "outerHTML"),
    host: domReader("ShadowRoot", "host"),
    tagName(node) {
      const tag = readTagName(node);
      return typeof tag === "string" ? tag.toUpperCase() : "";
    }
  });

  // Upper bound for ancestor walks, in case a broken or hostile tree loops.
  const MAX_ANCESTORS = 4096;

  function* ancestorsAcrossShadow(node) {
    let cur = node;
    for (let i = 0; cur && i < MAX_ANCESTORS; i += 1) {
      yield cur;
      const parentNode = dom.parentNode(cur);
      cur = dom.parentElement(cur) || (parentNode && parentNode !== cur ? parentNode : null) || dom.host(cur) || null;
    }
  }

  function containsAcrossShadow(ancestor, node) {
    let cur = node;
    for (let i = 0; cur && i < MAX_ANCESTORS; i += 1) {
      if (cur === ancestor) return true;
      const parentNode = dom.parentNode(cur);
      cur = dom.parentElement(cur) || (parentNode && parentNode !== cur ? parentNode : null) || dom.host(cur) || null;
    }
    return false;
  }

  // Replay enter/leave on elements, not on the intervening ShadowRoot.
  function parentElementAcrossShadow(node) {
    if (!node) return null;
    return dom.parentElement(node) || dom.host(dom.parentNode(node)) || dom.host(node) || null;
  }

  window.__pinMirrorRuntime = Object.freeze({
    attributes, inputKinds, dom, ancestorsAcrossShadow, containsAcrossShadow, parentElementAcrossShadow
  });
})();
