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

  function* ancestorsAcrossShadow(node) {
    for (let cur = node; cur; cur = cur.parentElement
      || (cur.parentNode && cur.parentNode !== cur ? cur.parentNode : null) || cur.host || null) {
      yield cur;
    }
  }

  function containsAcrossShadow(ancestor, node) {
    for (const cur of ancestorsAcrossShadow(node)) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  // Replay enter/leave on elements, not on the intervening ShadowRoot.
  function parentElementAcrossShadow(node) {
    return node?.parentElement || node?.parentNode?.host || node?.host || null;
  }

  window.__pinMirrorRuntime = Object.freeze({
    attributes, inputKinds, ancestorsAcrossShadow, containsAcrossShadow, parentElementAcrossShadow
  });
})();
