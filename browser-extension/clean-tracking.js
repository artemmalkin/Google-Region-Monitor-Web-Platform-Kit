(() => {
  const links = "a[href], area[href]";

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
    if (cleaned !== address) link.setAttribute("href", cleaned);
  }

  function cleanLinks(root) {
    if (root instanceof Element && root.matches(links)) cleanLink(root);
    root.querySelectorAll(links).forEach(cleanLink);
  }

  new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === "attributes") {
        if (change.target.matches(links)) cleanLink(change.target);
      } else {
        for (const node of change.addedNodes)
          if (node instanceof Element) cleanLinks(node);
      }
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href"],
  });
  cleanLinks(document);

  function cleanActivatedLink(event) {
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
    window.addEventListener(type, cleanActivatedLink, true);

  window.addEventListener("copy", (event) => {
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
  });

  function cleanLocation() {
    const address = location.href;
    const cleaned = cleanAddress(address);
    if (cleaned === address) return;
    try {
      history.replaceState(history.state, "", cleaned);
    } catch (error) {
      if (error.name !== "SecurityError") throw error;
    }
  }
  window.addEventListener("pageshow", cleanLocation);
  window.navigation?.addEventListener("currententrychange", cleanLocation);
  cleanLocation();
})();
