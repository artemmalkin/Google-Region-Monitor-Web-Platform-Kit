const storageKey = "grmCompanionDiagnostics";
let pending = Promise.resolve();

export function versionHeader() {
  const version = globalThis.chrome?.runtime?.getManifest?.().version;
  return version ? { "X-GRM-Extension-Version": version } : {};
}

export function requestFailure(error) {
  if (error?.name === "TimeoutError") return { reason: "timeout" };
  if (error instanceof SyntaxError) return { reason: "bad_response" };
  return { reason: "network" };
}

function useBuffer(settings, update) {
  const storage = globalThis.chrome?.storage?.session;
  if (!settings || !storage) return Promise.resolve();
  const operation = pending.then(async () => {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(settings.website + "\n" + settings.token),
    );
    const key = btoa(String.fromCharCode(...new Uint8Array(digest)));
    const stored = (await storage.get(storageKey))[storageKey];
    const state =
      stored?.key === key ? stored : { key, enabled: false, events: [] };
    return update(state, () => storage.set({ [storageKey]: state }));
  });
  pending = operation.catch(() => undefined);
  return pending;
}

export function diagnosticBatch(settings) {
  return useBuffer(settings, ({ events }) => events.slice(0, 20));
}

export function updateDiagnostics(settings, enabled, sent) {
  return useBuffer(settings, async (state, save) => {
    if (!enabled && !state.enabled) return;
    state.enabled = enabled;
    const accepted = new Set(sent.map(({ id }) => id));
    state.events = enabled
      ? state.events.filter(({ id }) => !accepted.has(id))
      : [];
    await save();
  });
}

export function recordDiagnostic(settings, action, details) {
  return useBuffer(settings, async (state, save) => {
    if (!state.enabled) return;
    state.events.push({
      id: crypto.randomUUID(),
      event: { action, ...details, at: Date.now() },
    });
    state.events = state.events.slice(-80);
    await save();
  });
}
