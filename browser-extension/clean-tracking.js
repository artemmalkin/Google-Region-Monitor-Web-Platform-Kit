(() => {
  const runtime = globalThis.grmContentRuntime;
  const listeners = { signal: runtime.signal };
  const links = "a[href], area[href]";
  let cleanedCount = 0;
  let reportAt;

  function reportChanged() {
    cleanedCount = Math.min(1000, cleanedCount + 1);
    reportAt ??= setTimeout(() => {
      const count = cleanedCount;
      cleanedCount = 0;
      reportAt = undefined;
      void runtime
        .send({
          channel: "grm-companion",
          version: 1,
          type: "diagnostic",
          action: "tracking",
          count,
        })
        .catch(() => undefined);
    }, 2000);
  }

  function cleanAddress(address) {
    const queryStart = address.indexOf("?");
    const hashStart = address.indexOf("#");
    if (queryStart < 0 || (hashStart >= 0 && hashStart < queryStart))
      return address;

    const queryEnd = hashStart < 0 ? address.length : hashStart;
    const parts = address.slice(queryStart + 1, queryEnd).split("&");
    const retained = parts.filter((part) => {
      const [[name, value] = []] = new URLSearchParams("?" + part);
      return !(
        name?.toLowerCase() === "utm_source" &&
        /^chatgpt(?:\.com)?$/i.test(value)
      );
    });
    if (retained.length === parts.length) return address;
    try {
      if (!/^https?:$/.test(new URL(address, document.baseURI).protocol))
        return address;
    } catch {
      return address;
    }

    const query = retained.join("&");
    // A query-only link needs an explicit query to avoid inheriting the base URL's parameters.
    const suffix = query || queryStart === 0 ? "?" + query : "";
    return address.slice(0, queryStart) + suffix + address.slice(queryEnd);
  }

  function cleanLink(link) {
    const address = link.getAttribute("href");
    const cleaned = cleanAddress(address);
    if (cleaned !== address) {
      link.setAttribute("href", cleaned);
      reportChanged();
    }
  }

  function cleanLinks(root) {
    if (root instanceof Element && root.matches(links)) cleanLink(root);
    root.querySelectorAll(links).forEach(cleanLink);
  }

  const observer = new MutationObserver((changes) => {
    if (!runtime.live()) return;
    for (const change of changes) {
      if (change.type === "attributes") {
        if (change.target.matches(links)) cleanLink(change.target);
      } else {
        for (const node of change.addedNodes)
          if (node instanceof Element) cleanLinks(node);
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href"],
  });
  cleanLinks(document);

  function cleanActivatedLink(event) {
    if (!runtime.live()) return;
    const link = event
      .composedPath()
      .find((node) => node instanceof Element && node.matches(links));
    if (link) cleanLink(link);
  }

  // The event can arrive before a newly inserted or changed link's mutation observer runs.
  for (const type of [
    "focusin",
    "pointerdown",
    "contextmenu",
    "click",
    "auxclick",
  ])
    window.addEventListener(type, cleanActivatedLink, {
      ...listeners,
      capture: true,
    });

  window.addEventListener(
    "copy",
    (event) => {
      if (!runtime.live()) return;
      const field = event.composedPath()[0];
      const selection =
        typeof field?.selectionStart === "number"
          ? field.value.slice(field.selectionStart, field.selectionEnd)
          : (window.getSelection()?.toString() ?? "");
      const address = selection.trim();
      if (!/^https?:\/\/\S+$/i.test(address) || !event.clipboardData) return;
      const cleaned = cleanAddress(address);
      if (cleaned === address) return;
      event.clipboardData.setData(
        "text/plain",
        selection.replace(address, cleaned),
      );
      event.preventDefault();
      reportChanged();
    },
    listeners,
  );

  function cleanLocation() {
    if (!runtime.live()) return;
    const address = location.href;
    const cleaned = cleanAddress(address);
    if (cleaned === address) return;
    try {
      history.replaceState(history.state, "", cleaned);
      reportChanged();
    } catch (error) {
      if (error.name !== "SecurityError") throw error;
    }
  }
  runtime.signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      clearTimeout(reportAt);
    },
    { once: true },
  );
  window.addEventListener("pageshow", cleanLocation, listeners);
  window.navigation?.addEventListener(
    "currententrychange",
    cleanLocation,
    listeners,
  );
  cleanLocation();
})();
