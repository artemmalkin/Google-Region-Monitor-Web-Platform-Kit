(() => {
  if (globalThis.grmDailyHistory) return;
  globalThis.grmDailyHistory = true;
  const runtime = globalThis.grmContentRuntime;
  const listeners = { signal: runtime.signal };

  const marker = "data-grm-daily-link";
  const refreshAfter = 60_000;
  const known = new Map();
  const marked = new Map();
  let activeUrl = "";
  let dismissed = "";
  let badge;
  let tooltip;
  let tooltipLink;
  let tooltipTimer;
  let scanTimer;
  let retryAfter = 0;
  let scanning = false;
  let rescan = false;

  function reportDisplay(details) {
    void runtime
      .send({
        channel: "grm-companion",
        version: 1,
        type: "diagnostic",
        action: "history_display",
        ...details,
      })
      .catch(() => undefined);
  }

  const css = new CSSStyleSheet();
  css.replaceSync(`
    :host { all: initial; position: fixed; z-index: 2147483647;
      max-width: min(335px, calc(100vw - 32px)); }
    :host([data-grm-history-panel="page"]) { right: 16px; bottom: 16px; }
    .card { position: relative; padding: 10px 12px; max-height: min(46vh, 300px);
      overflow: auto; overflow-wrap: anywhere; border: 1px solid #acc3e9;
      border-radius: 10px; background: #f0f5ff; color: #172945;
      box-shadow: 0 3px 14px #17294b35; font: 13px/1.45 system-ui, sans-serif; }
    .card.dismissible { padding-right: 36px; }
    strong { display: block; font-size: 13px; }
    ul { margin: 5px 0 0; padding-left: 18px; }
    p { margin: 5px 0 0; color: #465c7d; }
    button { position: absolute; top: 5px; right: 6px; background: transparent;
      color: #172945; border: 0; border-radius: 4px; cursor: pointer;
      min-width: 24px; min-height: 24px; font: 20px/1 system-ui, sans-serif; }
    button:focus-visible { outline: 2px solid #1a55b4; }
  `);

  function panel(kind, fileNames, close) {
    const host = document.createElement("div");
    host.setAttribute("data-grm-history-panel", kind);
    const root = host.attachShadow({ mode: "closed" });
    root.adoptedStyleSheets = [css];
    const card = document.createElement("div");
    card.className = close ? "card dismissible" : "card";
    card.setAttribute("role", close ? "status" : "tooltip");
    const title = document.createElement("strong");
    title.textContent = "✓ Эта ссылка уже была в ежедневном отчёте";
    card.append(title);
    if (fileNames.length) {
      const list = document.createElement("ul");
      for (const name of fileNames) {
        const item = document.createElement("li");
        item.textContent = name;
        list.append(item);
      }
      card.append(list);
    } else {
      const message = document.createElement("p");
      message.textContent = "В истории нет названий файлов для этой ссылки.";
      card.append(message);
    }
    if (close) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "×";
      button.setAttribute("aria-label", "Закрыть уведомление");
      button.addEventListener("click", close);
      card.append(button);
    }
    root.append(card);
    document.documentElement.append(host);
    return host;
  }

  function showBadge(url, fileNames) {
    if (badge?.fileNames === fileNames) return;
    badge?.host.remove();
    badge = null;
    if (!fileNames || dismissed === url) return;
    const host = panel("page", fileNames, () => {
      dismissed = url;
      showBadge(url, null);
    });
    badge = { host, fileNames };
  }

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltip?.remove();
    tooltip = null;
    tooltipLink = null;
  }

  function delayHide() {
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(hideTooltip, 120);
  }

  function showTooltip(event) {
    const link = event.target.closest?.("a[href]");
    const match = marked.get(link);
    if (!match || link.href !== match.address) return;
    if (tooltipLink === link) {
      clearTimeout(tooltipTimer);
      return;
    }
    hideTooltip();
    tooltipLink = link;
    tooltip = panel("link", match.fileNames);
    const box = link.getBoundingClientRect();
    const left = Math.max(
      12,
      Math.min(box.left, innerWidth - tooltip.offsetWidth - 12),
    );
    const top =
      box.bottom + tooltip.offsetHeight <= innerHeight - 8
        ? box.bottom
        : Math.max(8, box.top - tooltip.offsetHeight);
    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
    tooltip.addEventListener("pointerenter", () => clearTimeout(tooltipTimer));
    tooltip.addEventListener("pointerleave", delayHide);
  }

  function refreshMarks(anchors, url) {
    for (const [link, match] of marked) {
      if (
        anchors.get(link) === match.address &&
        known.get(match.address)?.fileNames
      )
        continue;
      link.removeAttribute(marker);
      marked.delete(link);
      if (tooltipLink === link) hideTooltip();
    }
    for (const [link, address] of anchors) {
      const fileNames = known.get(address)?.fileNames;
      if (!fileNames) continue;
      if (tooltipLink === link && marked.get(link)?.fileNames !== fileNames)
        hideTooltip();
      marked.set(link, { address, fileNames });
      link.setAttribute(marker, "");
    }
    showBadge(url, known.get(url)?.fileNames);
  }

  async function scan() {
    if (!runtime.live() || document.hidden || Date.now() < retryAfter) return;
    if (scanning) {
      rescan = true;
      return;
    }
    scanning = true;
    const url = location.href;
    activeUrl = url;
    try {
      const anchors = new Map();
      const addresses = new Set([url]);
      for (const link of document.querySelectorAll("a[href]")) {
        const address = link.href;
        if (
          typeof address !== "string" ||
          !/^https?:\/\//i.test(address) ||
          link.getAttribute("href").startsWith("#")
        )
          continue;
        anchors.set(link, address);
        addresses.add(address);
      }
      for (const address of known.keys()) {
        if (!addresses.has(address)) known.delete(address);
      }
      const now = Date.now();
      const pending = [...addresses].filter(
        (address) => (known.get(address)?.expires ?? 0) <= now,
      );
      refreshMarks(anchors, url);
      for (let start = 0; start < pending.length; start += 100) {
        const batch = pending.slice(start, start + 100);
        const result = await runtime.send({
          channel: "grm-companion",
          version: 1,
          type: "history.check",
          addresses: batch,
        });
        if (!runtime.live()) return;
        if (url !== location.href) {
          schedule();
          return;
        }
        if (!Array.isArray(result?.fileNames)) {
          known.clear();
          refreshMarks(new Map(), url);
          retryAfter = Date.now() + 15_000;
          return;
        }
        for (const [index, address] of batch.entries()) {
          known.set(address, {
            expires: now + refreshAfter,
            fileNames: result.fileNames[index] ?? null,
          });
        }
        refreshMarks(anchors, url);
      }
      if (pending.length)
        reportDisplay({
          count: Math.min(1000, marked.size + Number(Boolean(badge))),
        });
    } catch {
      known.clear();
      refreshMarks(new Map(), url);
      retryAfter = Date.now() + 15_000;
      reportDisplay({ reason: "browser_error" });
    } finally {
      scanning = false;
      if (rescan) {
        rescan = false;
        schedule();
      }
    }
  }

  function schedule() {
    if (!runtime.live() || scanTimer || document.hidden) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      void scan();
    }, 160);
  }

  const hasLinks = (node) =>
    node instanceof Element &&
    (node.matches("a[href]") || node.querySelector("a[href]"));
  const observer = new MutationObserver((changes) => {
    if (
      changes.some(({ target, type, addedNodes, removedNodes }) =>
        type === "attributes"
          ? target.matches("a")
          : [...addedNodes, ...removedNodes].some(hasLinks),
      )
    )
      schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href"],
  });
  document.addEventListener("pointerover", showTooltip, listeners);
  document.addEventListener(
    "pointerout",
    (event) => {
      if (
        tooltipLink?.contains(event.target) &&
        !tooltipLink.contains(event.relatedTarget)
      )
        delayHide();
    },
    listeners,
  );
  document.addEventListener("focusin", showTooltip, listeners);
  document.addEventListener(
    "focusout",
    (event) => {
      if (tooltipLink?.contains(event.target)) hideTooltip();
    },
    listeners,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") hideTooltip();
    },
    listeners,
  );
  window.addEventListener("scroll", hideTooltip, {
    ...listeners,
    passive: true,
  });
  window.addEventListener("pageshow", schedule, listeners);
  window.addEventListener("popstate", schedule, listeners);
  document.addEventListener("visibilitychange", schedule, listeners);
  const timer = window.setInterval(() => {
    if (
      location.href !== activeUrl ||
      (known.get(activeUrl)?.expires ?? 0) <= Date.now()
    )
      schedule();
  }, 1500);
  runtime.signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      clearInterval(timer);
      clearTimeout(scanTimer);
      known.clear();
      refreshMarks(new Map(), "");
      hideTooltip();
    },
    { once: true },
  );
  schedule();
})();
