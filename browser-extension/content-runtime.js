globalThis.grmContentRuntime ??= (() => {
  const lifecycle = new AbortController();

  function live() {
    if (lifecycle.signal.aborted) return false;
    try {
      if (chrome.runtime?.id) return true;
    } catch {
      // Reloading the extension can invalidate Chrome's APIs in an open tab.
    }
    lifecycle.abort();
    return false;
  }

  async function send(message) {
    if (!live()) return;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      if (/extension context invalidated/i.test(error?.message))
        lifecycle.abort();
      else if (live()) throw error;
    }
  }

  return { live, send, signal: lifecycle.signal };
})();
