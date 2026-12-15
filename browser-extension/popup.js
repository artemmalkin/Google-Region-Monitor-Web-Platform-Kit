import {
  connectionKeys,
  connectionSettings,
  extensionRequest,
} from "./connection.js";
import { requestFailure } from "./diagnostics.js";
import { channel, pageAccess, protocolVersion } from "./protocol.js";

const form = document.querySelector("#connection");
const access = document.querySelector("#page-access");
const grant = document.querySelector("#grant-access");
const field = document.querySelector("#website");
const keyField = document.querySelector("#companion-token");
const message = document.querySelector("#status");
const diagnosticsStatus = document.querySelector("#diagnostics-status");
const remove = document.querySelector("#remove");
const connect = form.querySelector("button[type=submit]");
const release = document.querySelector("#release");
const releaseStatus = document.querySelector("#release-status");
const releaseDownload = document.querySelector("#download-release");
const updates = document.querySelector("#update-instructions");
const section = document.querySelector("#history");
const historyMessage = document.querySelector("#history-status");
const saved = await chrome.storage.local.get(connectionKeys);
let connection = connectionSettings(saved);
let permitted = await chrome.permissions.contains(pageAccess);
let capabilities;
let diagnosticsEnabled = false;
field.value = connection?.website ?? saved.website ?? "";

async function diagnostic(action, details) {
  try {
    await chrome.runtime.sendMessage({
      channel,
      version: protocolVersion,
      type: "diagnostic",
      action,
      ...details,
    });
  } catch {
    // Diagnostics should not interrupt the connection form.
  }
}

function show() {
  access.hidden = permitted;
  form.hidden = !permitted;
  remove.hidden = !connection;
  diagnosticsStatus.hidden = !permitted || !connection || !diagnosticsEnabled;
  release.hidden = !permitted || !connection;
  section.hidden = !permitted || !connection;
  historyMessage.textContent =
    capabilities?.history === false
      ? "Для отметок на страницах нужен ключ с доступом к истории ежедневных ссылок."
      : "Совпадения и названия файлов появятся на страницах автоматически. Обновите уже открытые вкладки.";
  message.textContent = !permitted
    ? connection
      ? "Подключение сохранено."
      : ""
    : connection
      ? capabilities && !capabilities.goto
        ? "Подключено для проверки ссылок. Для GOTO нужен ключ с правом фонового подключения."
        : "Подключено. Расширение работает и при закрытой вкладке сайта."
      : "Создайте ключ в разделе «Безопасность» на сайте.";
}

async function checkRelease() {
  releaseDownload.hidden = true;
  updates.hidden = true;
  if (!connection || !permitted) return;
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
    if (connection?.website !== website) return;
    if (!response.ok) {
      void diagnostic("update", {
        reason: "http",
        statusCode: response.status,
      });
      return;
    }
    const { version } = await response.json();
    if (typeof version !== "string" || !/^\d+(?:\.\d+){1,3}$/.test(version)) {
      void diagnostic("update", { reason: "bad_response" });
      return;
    }
    void diagnostic("update");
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
  } catch (error) {
    void diagnostic("update", requestFailure(error));
  }
}

async function checkConnection() {
  if (!connection || !permitted) return;
  const checked = connection;
  try {
    const result = await extensionRequest(
      checked,
      "pulse",
      { claim: false },
      undefined,
      (details) => void diagnostic("connection", details),
    );
    if (connection !== checked || !permitted) return;
    if (!result?.capabilities) throw new Error("Rejected key");
    capabilities = result.capabilities;
    diagnosticsEnabled = result.diagnostics === true;
    void diagnostic("connection", { diagnostics: result.diagnostics });
    show();
  } catch {
    if (connection === checked && permitted)
      message.textContent =
        "Связь с сайтом не подтверждена. Проверьте адрес и срок действия ключа.";
  }
}

grant.addEventListener("click", async () => {
  grant.disabled = true;
  try {
    permitted = await chrome.permissions.request(pageAccess);
    void diagnostic(
      "permissions",
      permitted ? undefined : { reason: "no_permission" },
    );
    show();
    if (!permitted) {
      message.textContent = "Подтвердите доступ в запросе браузера.";
      return;
    }
    void checkConnection();
    void checkRelease();
  } catch {
    void diagnostic("permissions", { reason: "browser_error" });
    message.textContent =
      "Не удалось запросить доступ. Откройте настройки расширения и повторите попытку.";
  } finally {
    grant.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!permitted) return;
  const chosen = connectionSettings({
    website: field.value,
    companionToken: keyField.value.trim(),
  });
  if (!chosen) {
    message.textContent = "Укажите адрес сайта и вставьте ключ расширения.";
    return;
  }
  connect.disabled = true;
  remove.disabled = true;
  try {
    const result = await extensionRequest(
      chosen,
      "pulse",
      { claim: false },
      undefined,
      (details) => {
        if (
          connection?.website === chosen.website &&
          connection.token === chosen.token
        )
          void diagnostic("connection", details);
      },
    );
    if (!result?.capabilities) throw new Error("Rejected key");
    await chrome.storage.local.set({
      website: chosen.website,
      companionToken: chosen.token,
    });
    connection = chosen;
    capabilities = result.capabilities;
    diagnosticsEnabled = result.diagnostics === true;
    void diagnostic("connection", { diagnostics: result.diagnostics });
    field.value = chosen.website;
    keyField.value = "";
    show();
    void checkRelease();
  } catch {
    message.textContent =
      "Проверьте адрес, версию сайта и действующий ключ расширения.";
  } finally {
    connect.disabled = false;
    remove.disabled = false;
  }
});

remove.addEventListener("click", async () => {
  try {
    await diagnostic("disconnect");
    await chrome.storage.local.remove(connectionKeys);
    connection = null;
    field.value = "";
    keyField.value = "";
    capabilities = undefined;
    diagnosticsEnabled = false;
    show();
  } catch {
    message.textContent = "Не удалось завершить отключение. Повторите попытку.";
  }
});

show();
void checkRelease();
void checkConnection();
