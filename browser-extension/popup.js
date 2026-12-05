import {
  connectionSettings,
  extensionRequest,
  registerSiteBridge,
} from "./connection.js";
import { historyOrigins, historyScript, requestHistory } from "./history.js";
import { siteOrigin } from "./protocol.js";

const form = document.querySelector("form");
const field = document.querySelector("#website");
const keyField = document.querySelector("#companion-token");
const message = document.querySelector("#status");
const remove = document.querySelector("#remove");
const release = document.querySelector("#release");
const releaseStatus = document.querySelector("#release-status");
const releaseDownload = document.querySelector("#download-release");
const updates = document.querySelector("#update-instructions");
const section = document.querySelector("#history");
const historyForm = document.querySelector("#history-form");
const historyMessage = document.querySelector("#history-status");
const historyRemove = document.querySelector("#history-remove");
const saved = await chrome.storage.local.get([
  "website",
  "companionToken",
  "historyToken",
  "historyEnabled",
]);
let connection = connectionSettings(saved);
let dailyEnabled = saved.historyEnabled ?? Boolean(saved.historyToken);
let capabilities;
const pattern = (origin) => {
  const url = new URL(origin);
  return url.protocol + "//" + url.hostname + "/*";
};

function show() {
  field.value = connection?.website ?? saved.website ?? "";
  remove.hidden = !connection;
  release.hidden = !connection;
  section.hidden = !connection || capabilities?.history === false;
  historyRemove.hidden = !dailyEnabled;
  historyForm.querySelector("button[type=submit], button:not([type])").hidden =
    dailyEnabled;
  historyMessage.textContent = dailyEnabled
    ? "Уведомления включены. Обновите уже открытые страницы."
    : "Включите уведомления для проверки обычных страниц.";
  message.textContent = connection
    ? capabilities && !capabilities.goto
      ? "Подключено для проверки ссылок. Для GOTO нужен ключ с правом фонового подключения."
      : "Подключено. Расширение работает и при закрытой вкладке сайта."
    : "Создайте ключ в разделе «Безопасность» на сайте.";
}

async function checkRelease() {
  releaseDownload.hidden = true;
  updates.hidden = true;
  if (!connection) return;
  const { website } = connection;
  const installed = chrome.runtime.getManifest().version;
  releaseStatus.textContent = "Установлена версия " + installed + ".";
  try {
    const response = await fetch(
      new URL("/downloads/companion.json", website),
      {
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!response.ok || connection?.website !== website) return;
    const { version } = await response.json();
    if (typeof version !== "string" || !/^\d+(?:\.\d+){1,3}$/.test(version))
      return;
    const currentParts = installed.split(".").map(Number);
    const latest = version.split(".").map(Number);
    const difference = latest
      .map((part, index) => part - (currentParts[index] ?? 0))
      .find((part) => part !== 0);
    if (!difference || difference < 0) return;
    releaseStatus.textContent = "Доступно обновление " + version + ".";
    releaseDownload.href = new URL("/downloads/companion.zip", website).href;
    releaseDownload.hidden = false;
    updates.hidden = false;
  } catch {
    // The local extension remains usable when the release endpoint is unreachable.
  }
}

async function unregister(id) {
  if (
    (await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).length
  )
    await chrome.scripting.unregisterContentScripts({ ids: [id] });
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const website = siteOrigin(field.value);
  const chosen = connectionSettings({
    website,
    companionToken: keyField.value.trim(),
  });
  if (!chosen) {
    message.textContent = "Укажите адрес сайта и вставьте ключ расширения.";
    return;
  }
  try {
    const origin = pattern(chosen.website);
    if (!(await chrome.permissions.request({ origins: [origin] }))) {
      message.textContent =
        "Для подключения подтвердите доступ к адресу сайта.";
      return;
    }
    const result = await extensionRequest(chosen, "pulse", { claim: false });
    if (!result?.capabilities) throw new Error("Rejected key");
    const previous = connection?.website;
    const keepHistory =
      dailyEnabled &&
      result.capabilities.history &&
      previous === chosen.website;
    if (!keepHistory) await unregister(historyScript);
    await chrome.storage.local.set({
      website: chosen.website,
      companionToken: chosen.token,
      historyEnabled: keepHistory,
    });
    await chrome.storage.local.remove("historyToken");
    if (previous && pattern(previous) !== origin)
      await chrome.permissions.remove({ origins: [pattern(previous)] });
    await registerSiteBridge(chosen.website).catch(() => undefined);
    connection = chosen;
    capabilities = result.capabilities;
    dailyEnabled = keepHistory;
    keyField.value = "";
    show();
    void checkRelease();
  } catch {
    message.textContent =
      "Проверьте адрес, версию сайта и действующий ключ расширения.";
  }
});

remove.addEventListener("click", async () => {
  try {
    await chrome.storage.local.remove([
      "website",
      "companionToken",
      "historyToken",
      "historyEnabled",
    ]);
    await unregister(historyScript);
    await unregister("grm-website");
    await chrome.permissions.remove({
      origins: [
        ...historyOrigins,
        ...(connection ? [pattern(connection.website)] : []),
      ],
    });
    connection = null;
    saved.website = undefined;
    capabilities = undefined;
    dailyEnabled = false;
    show();
  } catch {
    message.textContent = "Не удалось завершить отключение. Повторите попытку.";
  }
});

historyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!connection) return;
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: historyOrigins });
    if (!granted) {
      historyMessage.textContent =
        "Подтвердите доступ к страницам в запросе браузера.";
      return;
    }
    if (
      (await requestHistory(
        connection.website,
        connection.token,
        "0".repeat(64),
      )) === null
    )
      throw new Error("Rejected key");
    if (
      !(
        await chrome.scripting.getRegisteredContentScripts({
          ids: [historyScript],
        })
      ).length
    )
      await chrome.scripting.registerContentScripts([
        {
          id: historyScript,
          matches: historyOrigins,
          js: ["history-badge.js"],
          runAt: "document_idle",
        },
      ]);
    await chrome.storage.local.set({ historyEnabled: true });
    dailyEnabled = true;
    show();
  } catch {
    if (granted && !dailyEnabled)
      await chrome.permissions
        .remove({ origins: historyOrigins })
        .catch(() => undefined);
    historyMessage.textContent =
      "У ключа должен быть доступ к истории ежедневных ссылок.";
  }
});

historyRemove.addEventListener("click", async () => {
  try {
    await chrome.storage.local.set({ historyEnabled: false });
    await unregister(historyScript);
    await chrome.permissions.remove({ origins: historyOrigins });
    dailyEnabled = false;
    show();
    if (
      connection &&
      !(await chrome.permissions.contains({
        origins: [pattern(connection.website)],
      }))
    )
      message.textContent =
        "Уведомления выключены. Подключите адрес сайта снова для фоновой работы.";
  } catch {
    historyMessage.textContent =
      "Не удалось отключить уведомления. Повторите попытку.";
  }
});

show();
void checkRelease();
if (connection) {
  void extensionRequest(connection, "pulse", { claim: false })
    .then((result) => {
      if (result?.capabilities) {
        capabilities = result.capabilities;
        show();
      } else
        message.textContent =
          "Связь с сайтом не подтверждена. Проверьте адрес и ключ.";
    })
    .catch(() => {
      message.textContent =
        "Связь с сайтом не подтверждена. Проверьте подключение.";
    });
}
