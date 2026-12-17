import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

type Settings = {
  enabled: boolean;
  address: string;
  host: string;
  port: number;
  user: string;
  intervalSeconds: number;
  lastCheckedAt: string | null;
  lastError: boolean;
};

const path = "daily-links/mail-settings";

export function DailyMailSettings({
  onSaved,
}: {
  onSaved(address?: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const action = useAction();

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { settings: updated } = await api<{ settings: Settings | null }>(
          path,
          {
            signal: controller.signal,
          },
        );
        if (!controller.signal.aborted) {
          setSettings(updated);
          setError("");
        }
      } catch (failure) {
        if (!controller.signal.aborted) setError(messageFor(failure));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 10000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const values = {
      enabled: fields.has("enabled"),
      address: String(fields.get("address")).trim(),
      host: String(fields.get("host")).trim(),
      port: Number(fields.get("port")),
      user: String(fields.get("user")).trim(),
      password: String(fields.get("password")),
      intervalSeconds: Number(fields.get("intervalSeconds")),
    };
    setNotice("");
    void action.run(
      async () => {
        if (
          !values.password &&
          (!settings ||
            settings.host !== values.host ||
            settings.port !== values.port ||
            settings.user !== values.user)
        )
          throw new Error("Укажите пароль для этого подключения.");
        await write(path, "PUT", values);
        const password = form.elements.namedItem("password");
        if (password instanceof HTMLInputElement) password.value = "";
        setSettings((await api<{ settings: Settings }>(path)).settings);
        onSaved(values.enabled ? values.address : undefined);
        setNotice("Настройки сохранены.");
      },
      (failure) =>
        failure instanceof Error &&
        failure.message === "Укажите пароль для этого подключения."
          ? failure.message
          : messageFor(failure),
    );
  }

  return (
    <details
      className="panel stack"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Настройки загрузки по почте</summary>
      {open && (
        <>
          <ErrorNotice>{error || action.error}</ErrorNotice>
          {settings === undefined && !error && (
            <p role="status">Загружаем настройки…</p>
          )}
          {settings !== undefined && (
            <form className="stack" onSubmit={save}>
              <label>
                <input
                  type="checkbox"
                  name="enabled"
                  defaultChecked={settings?.enabled}
                />{" "}
                Принимать DOCX по почте
              </label>
              <div className="field-grid">
                <label>
                  Адрес ящика
                  <input
                    type="email"
                    name="address"
                    required
                    defaultValue={settings?.address}
                  />
                </label>
                <label>
                  Сервер IMAP с TLS
                  <input name="host" required defaultValue={settings?.host} />
                </label>
                <label>
                  Порт IMAP
                  <input
                    type="number"
                    name="port"
                    required
                    min={1}
                    max={65535}
                    defaultValue={settings?.port ?? 993}
                  />
                </label>
                <label>
                  Логин
                  <input name="user" required defaultValue={settings?.user} />
                </label>
                <label>
                  Пароль
                  <input
                    type="password"
                    autoComplete="new-password"
                    name="password"
                    required={!settings}
                    placeholder={
                      settings ? "Использовать сохранённый пароль" : undefined
                    }
                  />
                </label>
                <label>
                  Интервал проверки, секунд
                  <input
                    name="intervalSeconds"
                    type="number"
                    required
                    min={30}
                    max={3600}
                    defaultValue={settings?.intervalSeconds ?? 60}
                  />
                </label>
              </div>
              <div className="actions">
                <button type="submit" disabled={action.busy}>
                  Сохранить настройки почты
                </button>
              </div>
              {notice && <p role="status">{notice}</p>}
              {settings?.lastCheckedAt && (
                <p>
                  {settings.lastError
                    ? "Последняя проверка завершилась ошибкой."
                    : "Последняя проверка прошла успешно."}{" "}
                  {dateLabel(settings.lastCheckedAt, "medium")}
                </p>
              )}
              {settings?.enabled && !settings.lastCheckedAt && (
                <p>Ожидаем первую проверку почты.</p>
              )}
            </form>
          )}
        </>
      )}
    </details>
  );
}
