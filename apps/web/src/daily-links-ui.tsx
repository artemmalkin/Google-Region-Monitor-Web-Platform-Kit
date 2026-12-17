import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError, messageFor, write } from "./api";
import { DailyMailSettings } from "./daily-mail-settings-ui";
import { DailyUploads } from "./daily-uploads-ui";
import { DailyLinkCheck, DailyLinkSources } from "./daily-link-check-ui";
import { CompanionKey, ErrorNotice, useAction } from "./security-ui";

type Overview = {
  count: number;
  days: number | null;
  hasUploads: boolean;
  mailAddress?: string;
};
type FileResult =
  | { name: string; error: string }
  | { name: string; added: number; duplicates: string[] };
type UploadResult = {
  files: FileResult[];
  count: number;
  duplicateSources?: Record<string, string[]>;
};

const viewPermission = "daily_links.view";
const uploadPermission = "daily_links.upload";
const managePermission = "admin.daily_links.manage";

export function canOpenDailyLinks(
  permissions: string[],
  administrator = false,
) {
  return (
    permissions.includes(viewPermission) ||
    permissions.includes(uploadPermission) ||
    (administrator && permissions.includes(managePermission))
  );
}

export function DailyLinks({
  permissions,
  administrator,
}: {
  permissions: string[];
  administrator: boolean;
}) {
  const canManage = administrator && permissions.includes(managePermission);
  const [uploadRevision, setUploadRevision] = useState(0);
  const [overview, setOverview] = useState<Overview>();
  const [loadError, setLoadError] = useState("");
  const [uploadResult, setUploadResult] = useState<UploadResult>();
  const files = uploadResult?.files ?? [];
  const uploadAction = useAction();
  const manageAction = useAction();
  const [notice, setNotice] = useState("");
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<Overview>("daily-links", { signal: controller.signal })
      .then((value) => {
        setOverview(value);
        setEnabled(value.days !== null);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, []);

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = new FormData(form);
    const selection = body.getAll("files") as File[];
    setUploadResult(undefined);
    void uploadAction.run(
      async () => {
        if (selection.length > 6)
          throw new Error("Выберите не более 6 файлов за одну загрузку.");
        const tooLarge = selection.find((file) => file.size > 5 * 1024 * 1024);
        if (tooLarge)
          throw new Error("Файл «" + tooLarge.name + "» превышает 5 МБ.");
        const result = await api<UploadResult>("daily-links/upload", {
          method: "POST",
          body,
        });
        setUploadResult(result);
        setUploadRevision((value) => value + 1);
        setOverview((value) => value && { ...value, count: result.count });
        form.reset();
      },
      (failure) => {
        if (failure instanceof ApiError && failure.status === 413)
          return "Слишком большой файл или партия файлов.";
        return failure instanceof ApiError || !(failure instanceof Error)
          ? messageFor(failure)
          : failure.message;
      },
    );
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setNotice("");
    void manageAction.run(async () => {
      const policy = await write<{ days: number | null }>(
        "daily-links/policy",
        "PUT",
        {
          days: enabled ? Number(fields.get("days")) : null,
        },
      );
      setOverview((value) => value && { ...value, days: policy.days });
      setNotice("Срок хранения сохранён.");
    });
  }

  function clear() {
    if (!window.confirm("Удалить все ссылки из истории ежедневных отчётов?"))
      return;
    setNotice("");
    void manageAction.run(async () => {
      const { count } = await api<{ count: number }>("daily-links", {
        method: "DELETE",
      });
      setOverview((value) => value && { ...value, count: 0 });
      setUploadResult(undefined);
      setUploadRevision((value) => value + 1);
      setNotice("Удалено ссылок — " + count + ".");
    });
  }

  return (
    <main className="catalog stack">
      <h1>Ежедневные отчёты</h1>
      <ErrorNotice>{loadError}</ErrorNotice>
      {overview && (
        <p>Ссылок в истории — {overview.count.toLocaleString("ru-RU")}</p>
      )}
      {permissions.includes(viewPermission) && <DailyLinkCheck />}
      {permissions.includes(uploadPermission) && (
        <section className="panel stack">
          <h2>Загрузить DOCX</h2>
          <p>
            Выберите до 6 документов за раз. Размер одного файла — до 5 МБ. Сайт
            сохранит найденные ссылки.
          </p>
          <form className="stack" onSubmit={upload}>
            <label>
              Файлы DOCX
              <input
                name="files"
                type="file"
                accept=".docx"
                multiple
                required
                disabled={uploadAction.busy}
              />
            </label>
            <button disabled={uploadAction.busy}>
              {uploadAction.busy ? "Читаем документы…" : "Добавить ссылки"}
            </button>
          </form>
          <ErrorNotice>{uploadAction.error}</ErrorNotice>
          {files.length > 0 && (
            <section aria-label="Результаты загрузки" className="stack">
              {files.map((file, index) => (
                <div key={index} className="panel stack compact daily-files">
                  <strong>
                    <bdi>{file.name}</bdi>
                  </strong>
                  {"error" in file ? (
                    <ErrorNotice>{file.error}</ErrorNotice>
                  ) : (
                    <>
                      <span>
                        {file.added || file.duplicates.length
                          ? "Добавлено — " +
                            file.added +
                            ". Уже в истории — " +
                            file.duplicates.length +
                            "."
                          : "Ссылки в документе не найдены."}
                      </span>
                      {file.duplicates.length > 0 && (
                        <details open={file.duplicates.length <= 20}>
                          <summary>Ссылки, добавленные ранее</summary>
                          <ul>
                            {file.duplicates.map((url) => (
                              <li key={url}>
                                {url}
                                {uploadResult?.duplicateSources?.[url] && (
                                  <DailyLinkSources
                                    names={uploadResult.duplicateSources[url]}
                                  />
                                )}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </>
                  )}
                </div>
              ))}
            </section>
          )}
        </section>
      )}
      {overview?.mailAddress && (
        <p>
          Отправляйте файлы DOCX на <strong>{overview.mailAddress}</strong>.
          Подойдут письма с любой темой.
        </p>
      )}
      {canManage && (
        <DailyMailSettings
          onSaved={(mailAddress) => {
            setOverview((current) => current && { ...current, mailAddress });
          }}
        />
      )}
      {(permissions.includes(uploadPermission) ||
        canManage ||
        overview?.hasUploads) && (
        <DailyUploads
          admin={canManage}
          viaMail={Boolean(overview?.mailAddress)}
          revision={uploadRevision}
          onChange={(count) => {
            setOverview((value) => value && { ...value, count });
            setUploadResult(undefined);
          }}
        />
      )}
      <CompanionKey permissions={permissions} />
      {canManage && overview && (
        <section className="panel stack">
          <h2>Хранение ссылок</h2>
          <form className="stack" onSubmit={save}>
            <div className="check-list">
              <label>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(event) => setEnabled(event.target.checked)}
                />
                Автоматически удалять старые ссылки
              </label>
            </div>
            <label>
              Дней со дня первого добавления
              <input
                name="days"
                type="number"
                min={1}
                max={3650}
                defaultValue={overview.days ?? 90}
                disabled={!enabled}
                required
              />
            </label>
            <button disabled={manageAction.busy}>Сохранить срок</button>
          </form>
          <button
            className="outline"
            type="button"
            disabled={manageAction.busy || !overview.count}
            onClick={clear}
          >
            Очистить историю ссылок
          </button>
          {notice && <p role="status">{notice}</p>}
          <ErrorNotice>{manageAction.error}</ErrorNotice>
        </section>
      )}
    </main>
  );
}
