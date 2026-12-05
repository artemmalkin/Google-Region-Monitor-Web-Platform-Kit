(() => {
  let lastUrl = "";
  let checkedAt = 0;
  let dismissed = "";
  let badge;
  function show() {
    if (badge) return;
    badge = document.createElement("div");
    const root = badge.attachShadow({ mode: "closed" });
    const css = new CSSStyleSheet();
    css.replaceSync(`
      :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
        display: block; max-width: min(300px, calc(100vw - 32px)); }
      .badge { display: flex; align-items: center; gap: 8px; padding: 8px 10px;
        border: 1px solid #b2c7ee; border-radius: 12px; box-shadow: 0 2px 10px #17294b28;
        background: #f0f5ff; color: #172945; font: 13px/1.35 system-ui, sans-serif; }
      .icon { display: grid; place-items: center; flex: 0 0 21px; height: 21px;
        background: #1a55b4; color: #fff; border-radius: 50%; font-weight: 700; }
      button { appearance: none; background: transparent; border: 0; border-radius: 4px;
        min-width: 22px; min-height: 22px; padding: 0; cursor: pointer; color: #172945;
        font: 18px/1 system-ui, sans-serif; }
      button:focus-visible { outline: 2px solid #1a55b4; }
    `);
    root.adoptedStyleSheets = [css];
    const label = document.createElement("div");
    label.className = "badge";
    label.setAttribute("role", "status");
    const icon = document.createElement("span");
    icon.className = "icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "✓";
    const text = document.createElement("span");
    text.textContent = "Эта ссылка уже была в ежедневном отчёте";
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Закрыть уведомление");
    close.addEventListener("click", () => {
      dismissed = location.href;
      hide();
    });
    label.append(icon, text, close);
    root.append(label);
    document.documentElement.append(badge);
  }
  function hide() {
    badge?.remove();
    badge = undefined;
  }
  function refresh() {
    const current = location.href;
    if (document.visibilityState === "hidden") return;
    if (current === lastUrl && Date.now() - checkedAt < 45_000) return;
    if (current !== lastUrl) hide();
    lastUrl = current;
    checkedAt = Date.now();
    chrome.runtime
      .sendMessage({
        channel: "grm-companion",
        version: 1,
        type: "history.lookup",
      })
      .then((result) => {
        if (current !== location.href) return;
        if (result?.matched && current !== dismissed) show();
        else hide();
      })
      .catch(() => {
        if (current === location.href) hide();
      });
  }
  window.addEventListener("pageshow", refresh);
  window.addEventListener("popstate", refresh);
  document.addEventListener("visibilitychange", refresh);
  window.setInterval(refresh, 1500);
  refresh();
})();
