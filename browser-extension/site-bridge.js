(() => {
  const channel = "grm-companion";
  const version = 1;
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      message?.channel !== channel ||
      message.version !== version ||
      message.from !== "site" ||
      !["hello", "goto.resolve"].includes(message.type) ||
      typeof message.id !== "string"
    )
      return;
    chrome.runtime
      .sendMessage({
        channel,
        version,
        type: message.type,
        url: message.url,
      })
      .then((result) => {
        window.postMessage(
          { channel, version, from: "extension", id: message.id, result },
          location.origin,
        );
      })
      .catch(() => undefined);
  });
})();
