(() => {
  const channel = "grm-companion";
  const version = 1;
  const runtime = globalThis.grmContentRuntime;
  window.addEventListener(
    "message",
    (event) => {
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
      void runtime
        .send({
          channel,
          version,
          type: message.type,
          url: message.url,
        })
        .then((result) => {
          if (!result || !runtime.live()) return;
          window.postMessage(
            { channel, version, from: "extension", id: message.id, result },
            location.origin,
          );
        })
        .catch(() => undefined);
    },
    { signal: runtime.signal },
  );
})();
