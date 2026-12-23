import { useState, type FormEvent } from "react";
import { ApiError, messageFor } from "./api";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

const sections = ["settings", "profiles", "users"] as const;
type TransferSection = (typeof sections)[number];

const sectionNames: Record<TransferSection, string> = {
  settings: "Настройки сайта",
  profiles: "Профили",
  users: "Пользователи",
};
const maximumFileBytes = 64 * 1024 * 1024;

class TransferUiError extends Error {}

async function transferRequest(
  action: "export" | "import",
  body: FormData | string,
) {
  const response = await fetch("/api/v1/admin/data-transfer/" + action, {
    method: "POST",
    credentials: "same-origin",
    headers:
      typeof body === "string"
        ? { "Content-Type": "application/json" }
        : undefined,
    body,
  });
  if (response.ok) return response;
  const details: { message?: string; code?: string } | null = await response
    .json()
    .catch(() => null);
  const error = new ApiError(response.status);
  if (typeof details?.message === "string" && details.message !== details.code)
    throw new TransferUiError(details.message);
  throw error;
}

function transferMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Сеанс завершился. Войдите в сайт снова.";
    if (error.status === 413) return "Выберите файл .grm размером до 64 МБ.";
    return messageFor(error);
  }
  return error instanceof TransferUiError ? error.message : messageFor(error);
}

function SectionPicker({
  available,
  selected,
  onChange,
  disabled,
}: {
  available: readonly TransferSection[];
  selected: TransferSection[];
  onChange(value: TransferSection[]): void;
  disabled: boolean;
}) {
  return (
    <fieldset className="check-list" disabled={disabled}>
      <legend>Разделы</legend>
      {available.map((name) => (
        <label key={name}>
          <input
            type="checkbox"
            checked={selected.includes(name)}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...selected, name]
                  : selected.filter((item) => item !== name),
              )
            }
          />
          {sectionNames[name]}
        </label>
      ))}
    </fieldset>
  );
}

function ExportTransfer() {
  const action = useAction();
  const [selected, setSelected] = useState<TransferSection[]>([...sections]);
  const [notice, setNotice] = useState("");

  function download(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const passphrase = fields.get("export-password");
    setNotice("");
    void action.run(async () => {
      if (passphrase !== fields.get("repeat-password"))
        throw new TransferUiError("Пароли копии не совпадают.");
      const response = await transferRequest(
        "export",
        JSON.stringify({ sections: selected, passphrase }),
      );
      const attachment = response.headers
        .get("Content-Disposition")
        ?.match(/filename="(grm-transfer-\d{4}-\d{2}-\d{2}\.grm)"/);
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = attachment?.[1] ?? "grm-transfer.grm";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      form.reset();
      setNotice("Копия скачана. Сохраните пароль в надёжном месте.");
    }, transferMessage);
  }

  return (
    <form className="stack" aria-label="Экспорт копии" onSubmit={download}>
      <h3>Скачать копию</h3>
      <SectionPicker
        available={sections}
        selected={selected}
        onChange={setSelected}
        disabled={action.busy}
      />
      <label>
        Пароль новой копии
        <input
          type="password"
          name="export-password"
          autoComplete="new-password"
          minLength={15}
          maxLength={256}
          placeholder="От 15 символов"
          required
          disabled={action.busy}
        />
      </label>
      <label>
        Повторите пароль новой копии
        <input
          type="password"
          name="repeat-password"
          autoComplete="new-password"
          minLength={15}
          maxLength={256}
          required
          disabled={action.busy}
        />
      </label>
      <button disabled={action.busy || !selected.length}>
        {action.busy ? "Готовим файл…" : "Скачать файл .grm"}
      </button>
      {notice && <p role="status">{notice}</p>}
      <ErrorNotice>{action.error}</ErrorNotice>
    </form>
  );
}

type CopyContents = { createdAt: string; available: TransferSection[] };
type ImportResult = { selected: TransferSection[]; signInAgain: boolean };

function ImportTransfer({
  onImported,
}: {
  onImported(signInAgain: boolean): void;
}) {
  const action = useAction();
  const [file, setFile] = useState<File>();
  const [contents, setContents] = useState<CopyContents>();
  const [selected, setSelected] = useState<TransferSection[]>([]);
  const [checked, setChecked] = useState(false);
  const [notice, setNotice] = useState("");

  function resetCheck() {
    setContents(undefined);
    setSelected([]);
    setChecked(false);
    setNotice("");
  }

  async function send(
    form: HTMLFormElement,
    mode: "inspect" | "check" | "apply",
  ) {
    const passphrase = new FormData(form).get("import-password");
    if (!file || typeof passphrase !== "string" || !passphrase)
      throw new TransferUiError("Выберите файл и введите пароль копии.");
    if (file.size > maximumFileBytes)
      throw new TransferUiError("Выберите файл .grm размером до 64 МБ.");
    const body = new FormData();
    body.append("mode", mode);
    body.append("passphrase", passphrase);
    if (mode !== "inspect") body.append("sections", selected.join(","));
    body.append("file", file);
    return transferRequest("import", body);
  }

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    resetCheck();
    void action.run(async () => {
      const response = await send(form, "inspect");
      const data: CopyContents = await response.json();
      setContents(data);
      setSelected(data.available);
    }, transferMessage);
  }

  function verify(form: HTMLFormElement | null) {
    if (!form) return;
    setChecked(false);
    void action.run(async () => {
      await send(form, "check");
      setChecked(true);
    }, transferMessage);
  }

  function apply(form: HTMLFormElement | null) {
    if (!form || !checked) return;
    if (
      !window.confirm(
        "Восстановить выбранные разделы из копии? Совпадающие записи будут обновлены.",
      )
    )
      return;
    setChecked(false);
    void action.run(async () => {
      const response = await send(form, "apply");
      const data: ImportResult = await response.json();
      form.reset();
      setFile(undefined);
      resetCheck();
      setNotice(
        "Восстановлены разделы " +
          data.selected
            .map((name) => "«" + sectionNames[name] + "»")
            .join(", ") +
          ".",
      );
      onImported(data.signInAgain);
    }, transferMessage);
  }

  return (
    <form
      className="stack transfer-import"
      aria-label="Импорт копии"
      onSubmit={open}
    >
      <h3>Восстановить из файла</h3>
      <label>
        Файл копии .grm
        <input
          name="file"
          type="file"
          accept=".grm"
          required
          disabled={action.busy}
          onChange={(event) => {
            setFile(event.target.files?.[0]);
            resetCheck();
          }}
        />
      </label>
      <label>
        Пароль файла копии
        <input
          type="password"
          name="import-password"
          autoComplete="off"
          maxLength={256}
          required
          disabled={action.busy}
          onChange={resetCheck}
        />
      </label>
      <button className="outline" disabled={action.busy}>
        Открыть файл
      </button>
      {contents && (
        <>
          <p>Копия создана {dateLabel(contents.createdAt)}.</p>
          <SectionPicker
            available={contents.available}
            selected={selected}
            disabled={action.busy}
            onChange={(values) => {
              setSelected(values);
              setChecked(false);
            }}
          />
          {selected.includes("users") && (
            <p className="muted">
              После импорта пользователи из копии войдут в сайт заново.
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className="outline"
              disabled={action.busy || !selected.length}
              onClick={(event) => verify(event.currentTarget.form)}
            >
              Проверить импорт
            </button>
            {checked && (
              <button
                type="button"
                disabled={action.busy}
                onClick={(event) => apply(event.currentTarget.form)}
              >
                Импортировать выбранное
              </button>
            )}
          </div>
          {checked && (
            <p role="status">Проверка успешна. Данные сайта не изменились.</p>
          )}
        </>
      )}
      {action.busy && <p role="status">Обрабатываем файл…</p>}
      {notice && <p role="status">{notice}</p>}
      <ErrorNotice>{action.error}</ErrorNotice>
    </form>
  );
}

export function DataTransfer({
  onImported,
}: {
  onImported(signInAgain: boolean): void;
}) {
  return (
    <section className="panel stack">
      <h2>Перенос настроек и данных</h2>
      <p>
        Копируйте группы прав, расписания и часовые пояса, лимиты 2Captcha и
        сроки хранения. При необходимости добавьте профили и пользователей.
      </p>
      <details className="system-detail">
        <summary>Как перенести сайт целиком</summary>
        <p>
          Для переезда используйте полный архив .grmsite. Он включает отчёты,
          ленты RSS, историю ссылок, отметки о прочтении, очередь, настройки
          установки и данные HTTPS. Команды выполняются по SSH в папке проекта.
        </p>
        <ol>
          <li>
            На старом HTTPS-сервере создайте архив и оставьте сайт остановленным
            до переключения адреса.
            <pre className="transfer-command">
              <code>
                python3 deployment/ops/site-transfer.py export
                ../regionmonitor.grmsite --https --keep-stopped
              </code>
            </pre>
            Для локального сайта уберите флаг <code>--https</code>.
          </li>
          <li>
            Перенесите архив и файл <code>deployment/ops/site-transfer.py</code>{" "}
            на новый сервер. Восстановите архив в новой папке.
            <pre className="transfer-command">
              <code>
                python3 site-transfer.py restore regionmonitor.grmsite
                grm-restored
              </code>
            </pre>
          </li>
          <li>
            Проверьте адрес и параметры установки, затем выполните команду
            запуска, которую покажет утилита. При переезде с прежним доменом
            переключите DNS.
          </li>
        </ol>
      </details>
      <div className="manage-grid">
        <ExportTransfer />
        <ImportTransfer onImported={onImported} />
      </div>
    </section>
  );
}
