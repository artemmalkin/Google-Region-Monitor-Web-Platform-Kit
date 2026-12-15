import { useEffect, useState } from "react";
import { CompanionKey } from "./security-ui";

type ConnectionState = "checking" | "connected" | "unpaired" | "unavailable";
const guide = [
  {
    title: "Скачайте архив",
    description:
      "Нажмите «Скачать расширение» и распакуйте ZIP в постоянную папку.",
    picture: "download.png",
    alt: "Архив ZIP и папка с распакованным расширением",
  },
  {
    title: "Загрузите папку в браузер",
    description:
      "Откройте chrome://extensions или edge://extensions. Включите режим разработчика, выберите «Загрузить распакованное расширение» и укажите папку с manifest.json.",
    picture: "install.png",
    alt: "Режим разработчика, загрузка распакованного расширения и файл manifest.json",
  },
  {
    title: "Подключите сайт",
    description:
      "В окне расширения нажмите «Разрешить доступ к сайтам» и подтвердите запрос браузера. Создайте ключ ниже, укажите домен сайта и ключ, нажмите «Подключить». Обновите открытую вкладку сайта.",
    picture: "connect.png",
    alt: "Окно расширения с адресом сайта, ключом и кнопкой подключения",
  },
];

export function useCompanionStatus(enabled: boolean) {
  const [status, setStatus] = useState<ConnectionState>("checking");
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    if (!window.isSecureContext) {
      setStatus("unavailable");
      return;
    }
    let id = "";
    let timeout: number | undefined;
    function ask() {
      window.clearTimeout(timeout);
      id = crypto.randomUUID();
      window.postMessage(
        {
          channel: "grm-companion",
          version: 1,
          from: "site",
          type: "hello",
          id,
        },
        location.origin,
      );
      timeout = window.setTimeout(() => setStatus("unavailable"), 1000);
    }
    function receive(event: MessageEvent) {
      const data = event.data;
      if (
        event.source !== window ||
        event.origin !== location.origin ||
        data?.channel !== "grm-companion" ||
        data?.from !== "extension" ||
        data.version !== 1 ||
        data.id !== id ||
        data.result?.status !== "ready"
      )
        return;
      window.clearTimeout(timeout);
      setSeen(true);
      setStatus(data.result.paired === true ? "connected" : "unpaired");
    }
    window.addEventListener("message", receive);
    ask();
    const timer = window.setInterval(ask, 5000);
    return () => {
      window.removeEventListener("message", receive);
      window.clearInterval(timer);
      window.clearTimeout(timeout);
    };
  }, [enabled]);
  return { status, seen };
}

export function ExtensionBanner({
  known,
  status,
  onSetup,
}: {
  known: boolean;
  status: ConnectionState;
  onSetup(): void;
}) {
  if (status === "checking" || status === "connected") return null;
  const needsInstall = !known && status === "unavailable";
  return (
    <aside className="catalog extension-banner-wrap">
      <div className="extension-banner">
        <div>
          <strong>
            {needsInstall
              ? "Подключите расширение браузера"
              : "Расширение в этой вкладке недоступно"}
          </strong>
          <p>
            {needsInstall
              ? "Скачайте ZIP, установите расширение и подключите его к сайту."
              : "Включите или обновите расширение, чтобы продолжить обработку GOTO, затем обновите вкладку."}
          </p>
        </div>
        <button className="outline" type="button" onClick={onSetup}>
          Инструкция с картинками
        </button>
      </div>
    </aside>
  );
}

export function ExtensionSetup({
  permissions,
  status,
}: {
  permissions: string[];
  status: ConnectionState;
}) {
  const [version, setVersion] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/downloads/companion.json", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((response) => (response.ok ? response.json() : undefined))
      .then((release) => {
        if (typeof release?.version === "string") setVersion(release.version);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  return (
    <main className="catalog stack">
      <h1>Расширение браузера</h1>
      <section className="panel stack">
        <div className="actions">
          <a className="primary-link" href="/downloads/companion.zip" download>
            Скачать расширение{version ? " " + version : ""}
          </a>
          <span>
            {status === "connected"
              ? "Расширение подключено в этой вкладке"
              : "Для Chrome и Edge версии 120 или новее"}
          </span>
        </div>
        <p>
          Если расширение уже стоит, распакуйте новый архив в ту же папку с
          заменой файлов. На странице расширений нажмите «Обновить», затем
          обновите вкладку сайта. Адрес и ключ сохранятся. Если браузер попросит
          доступ к сайтам, подтвердите его в окне расширения.
        </p>
      </section>
      <ol className="extension-guide">
        {guide.map(({ title, description, picture, alt }) => (
          <li key={title} className="panel stack">
            <img src={"/companion-guide/" + picture} alt={alt} loading="lazy" />
            <h2>{title}</h2>
            <p>{description}</p>
          </li>
        ))}
      </ol>
      <CompanionKey permissions={permissions} />
    </main>
  );
}
