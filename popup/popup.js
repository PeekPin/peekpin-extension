(() => {
  const t = (key) => chrome.i18n.getMessage(key) || key;

  const pillEl = document.getElementById("status-pill");
  const statusTextEl = document.getElementById("status-text");
  const titleEl = document.getElementById("title");
  const descriptionEl = document.getElementById("description");
  const feedbackEl = document.getElementById("feedback");
  const actionsEl = document.getElementById("actions");
  const primaryBtn = document.getElementById("primary-btn");
  const secondaryBtn = document.getElementById("secondary-btn");

  let currentStatus = null;
  let busy = false;
  let primaryAction = null;
  let secondaryAction = null;

  function setFeedback(text) {
    if (text) {
      feedbackEl.textContent = text;
      feedbackEl.hidden = false;
    } else {
      feedbackEl.textContent = "";
      feedbackEl.hidden = true;
    }
  }

  function configureButton(btn, label, action) {
    if (!label || !action) {
      btn.hidden = true;
      btn.textContent = "";
      return null;
    }
    btn.hidden = false;
    btn.textContent = label;
    btn.disabled = busy;
    return action;
  }

  function render(status, { feedback = "" } = {}) {
    currentStatus = status;
    const hostState = status?.hostState || "offline";
    const restricted = Boolean(status?.activeTab && !status.activeTab.injectable);

    setFeedback(feedback);

    if (hostState === "connected") {
      pillEl.dataset.state = "connected";
      statusTextEl.textContent = t("popupStatusConnected");

      if (restricted) {
        titleEl.textContent = t("popupRestrictedTitle");
        descriptionEl.textContent = t("popupRestrictedBody");
        actionsEl.hidden = true;
        primaryAction = configureButton(primaryBtn, null, null);
        secondaryAction = configureButton(secondaryBtn, null, null);
      } else {
        titleEl.textContent = t("popupConnectedTitle");
        descriptionEl.textContent = t("popupConnectedBody");
        actionsEl.hidden = false;
        primaryAction = configureButton(primaryBtn, t("popupBtnStartPick"), startPick);
        secondaryAction = configureButton(secondaryBtn, null, null);
      }
      return;
    }

    if (hostState === "missing" || hostState === "forbidden") {
      pillEl.dataset.state = hostState;
      statusTextEl.textContent = t("popupStatusMissing");
      titleEl.textContent = t(hostState === "forbidden" ? "popupForbiddenTitle" : "popupMissingTitle");
      descriptionEl.textContent = t(hostState === "forbidden" ? "popupForbiddenBody" : "popupMissingBody");
      actionsEl.hidden = false;
      primaryAction = configureButton(primaryBtn, t("popupBtnDownload"), openDownload);
      secondaryAction = configureButton(
        secondaryBtn,
        busy ? t("popupBtnChecking") : t("popupBtnRetry"),
        launchAndConnect
      );
      return;
    }

    // offline / unknown
    pillEl.dataset.state = "offline";
    statusTextEl.textContent = t("popupStatusOffline");
    titleEl.textContent = t("popupOfflineTitle");
    descriptionEl.textContent = t("popupOfflineBody");
    actionsEl.hidden = false;
    primaryAction = configureButton(
      primaryBtn,
      busy ? t("popupBtnOpening") : t("popupBtnOpenApp"),
      launchAndConnect
    );
    secondaryAction = configureButton(secondaryBtn, t("popupBtnDownload"), openDownload);
  }

  async function openDownload() {
    await chrome.runtime.sendMessage({ type: "PIN_OPEN_DOWNLOAD" }).catch(() => {});
    window.close();
  }

  async function startPick() {
    if (busy) return;
    busy = true;
    primaryBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "PIN_POPUP_START_PICK" });
      if (res?.ok) {
        window.close();
        return;
      }
      busy = false;
      render({ ...currentStatus, hostState: res?.hostState || "offline" });
    } catch {
      busy = false;
      render({ ...currentStatus, hostState: "offline" });
    }
  }

  async function launchAndConnect() {
    if (busy) return;
    busy = true;
    render(currentStatus);
    try {
      const res = await chrome.runtime.sendMessage({ type: "PIN_POPUP_LAUNCH" });
      busy = false;
      if (res?.ok) {
        if (res.startedPick) {
          window.close();
          return;
        }
        render({
          ...currentStatus,
          hostState: "connected",
          activeTab: res.activeTab ?? currentStatus?.activeTab ?? null
        });
        return;
      }
      const nextState = res?.hostState || "missing";
      render(
        { ...currentStatus, hostState: nextState },
        { feedback: nextState === "offline" ? t("popupLaunchFailed") : "" }
      );
    } catch {
      busy = false;
      render({ ...currentStatus, hostState: "offline" }, { feedback: t("popupLaunchFailed") });
    }
  }

  primaryBtn.addEventListener("click", () => {
    if (primaryAction) void primaryAction();
  });

  secondaryBtn.addEventListener("click", () => {
    if (secondaryAction) void secondaryAction();
  });

  async function init() {
    pillEl.dataset.state = "checking";
    statusTextEl.textContent = t("popupStatusChecking");
    try {
      const status = await chrome.runtime.sendMessage({ type: "PIN_POPUP_STATUS" });
      render(status || { hostState: "offline", activeTab: null });
    } catch {
      render({ hostState: "offline", activeTab: null });
    }
  }

  void init();
})();
