(() => {
  if (window.__peekPinNotice) return;

  const AUTO_DISMISS_MS = 10000;
  const t = (key) => chrome.i18n.getMessage(key) || key;

  let hostEl = null;
  let dismissTimer = null;

  function clearTimer() {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  }

  function scheduleDismiss() {
    clearTimer();
    dismissTimer = setTimeout(() => {
      hideNotice();
    }, AUTO_DISMISS_MS);
  }

  function onKeyDown(e) {
    if (e.key === "Escape") {
      hideNotice();
    }
  }

  function hideNotice() {
    clearTimer();
    window.removeEventListener("keydown", onKeyDown);
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
  }

  function copyForReason(reason) {
    if (reason === "forbidden") {
      return {
        tone: "error",
        title: t("noticeForbiddenTitle"),
        body: t("noticeForbiddenBody"),
        primary: { label: t("noticeBtnDownload"), action: "download" },
        secondary: { label: t("noticeBtnRetry"), action: "retry" }
      };
    }
    if (reason === "missing") {
      return {
        tone: "error",
        title: t("noticeMissingTitle"),
        body: t("noticeMissingBody"),
        primary: { label: t("noticeBtnDownload"), action: "download" },
        secondary: { label: t("noticeBtnRetry"), action: "retry" }
      };
    }
    return {
      tone: "warn",
      title: t("noticeOfflineTitle"),
      body: t("noticeOfflineBody"),
      primary: { label: t("noticeBtnOpen"), action: "retry" },
      secondary: { label: t("noticeBtnDownload"), action: "download" }
    };
  }

  function showNotice(reason) {
    hideNotice();

    const copy = copyForReason(reason);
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
      .pp-toast {
        position: fixed;
        top: 16px;
        left: 50%;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 12px;
        max-width: min(460px, calc(100vw - 32px));
        padding: 10px 12px 10px 14px;
        border-radius: 12px;
        background: rgba(28, 28, 30, 0.92);
        backdrop-filter: blur(18px);
        -webkit-backdrop-filter: blur(18px);
        border: 1px solid rgba(255, 255, 255, 0.12);
        color: #ffffff;
        font: 400 12.5px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.36);
        pointer-events: auto;
        user-select: none;
      }
      .pp-dot {
        flex: 0 0 auto;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #ff9f0a;
      }
      .pp-dot[data-tone="error"] {
        background: #ff453a;
      }
      .pp-copy {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .pp-title {
        font-size: 13px;
        font-weight: 600;
        line-height: 1.3;
      }
      .pp-body {
        font-size: 12px;
        color: rgba(255, 255, 255, 0.74);
        line-height: 1.35;
      }
      .pp-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
      }
      .pp-btn {
        border: none;
        border-radius: 7px;
        padding: 5px 10px;
        font: 500 12px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
        cursor: pointer;
        white-space: nowrap;
      }
      .pp-btn-primary {
        background: #0a84ff;
        color: #ffffff;
      }
      .pp-btn-primary:hover {
        filter: brightness(1.1);
      }
      .pp-btn-secondary {
        background: rgba(255, 255, 255, 0.14);
        color: #ffffff;
      }
      .pp-btn-secondary:hover {
        background: rgba(255, 255, 255, 0.22);
      }
      .pp-close {
        border: none;
        background: transparent;
        color: rgba(255, 255, 255, 0.65);
        font-size: 16px;
        line-height: 1;
        padding: 4px 5px;
        border-radius: 6px;
        cursor: pointer;
      }
      .pp-close:hover {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.12);
      }
    `;

    const toast = document.createElement("div");
    toast.className = "pp-toast";
    toast.setAttribute("role", "status");
    toast.addEventListener("mouseenter", clearTimer);
    toast.addEventListener("mouseleave", scheduleDismiss);

    const dot = document.createElement("span");
    dot.className = "pp-dot";
    dot.setAttribute("data-tone", copy.tone);

    const copyWrap = document.createElement("div");
    copyWrap.className = "pp-copy";
    const titleEl = document.createElement("div");
    titleEl.className = "pp-title";
    titleEl.textContent = copy.title;
    const bodyEl = document.createElement("div");
    bodyEl.className = "pp-body";
    bodyEl.textContent = copy.body;
    copyWrap.append(titleEl, bodyEl);

    const actions = document.createElement("div");
    actions.className = "pp-actions";

    const runAction = (action) => {
      hideNotice();
      if (action === "download") {
        void chrome.runtime.sendMessage({ type: "PIN_OPEN_DOWNLOAD" }).catch(() => {});
      } else if (action === "retry") {
        void chrome.runtime.sendMessage({ type: "PIN_RETRY_PICK" }).catch(() => {});
      }
    };

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = "pp-btn pp-btn-primary";
    primaryBtn.textContent = copy.primary.label;
    primaryBtn.addEventListener("click", () => runAction(copy.primary.action));

    const secondaryBtn = document.createElement("button");
    secondaryBtn.type = "button";
    secondaryBtn.className = "pp-btn pp-btn-secondary";
    secondaryBtn.textContent = copy.secondary.label;
    secondaryBtn.addEventListener("click", () => runAction(copy.secondary.action));

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pp-close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", t("noticeBtnClose"));
    closeBtn.addEventListener("click", hideNotice);

    actions.append(primaryBtn, secondaryBtn, closeBtn);
    toast.append(dot, copyWrap, actions);
    shadow.append(style, toast);
    document.documentElement.appendChild(host);

    hostEl = host;
    window.addEventListener("keydown", onKeyDown);
    scheduleDismiss();
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "PIN_SHOW_NOTICE") {
      showNotice(message.reason);
      sendResponse({ ok: true });
    }
  });

  window.__peekPinNotice = { showNotice, hideNotice };
})();
