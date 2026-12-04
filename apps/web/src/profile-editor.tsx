import { Pagination } from "./pagination";
import { useEffect, useState, type FormEvent } from "react";
import {
  api,
  messageFor,
  write,
  type Profile,
  type ProfileConfig,
  type ProfileDetail,
} from "./api";
import { dateLabel, ErrorNotice, useAction } from "./security-ui";

type Group = NonNullable<ProfileConfig["queryGroups"]>[number];
type Revision = {
  revision: number;
  baseRevision: number | null;
  createdAt: string;
  publishedAt: string | null;
};
type History = {
  currentRevision: number;
  revisions: Revision[];
  nextOffset?: number | null;
};

function split(value: FormDataEntryValue | null) {
  return String(value ?? "")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function ConfigForm({
  config,
  label,
  onSave,
}: {
  config?: ProfileConfig;
  label: string;
  onSave(config: ProfileConfig): Promise<void>;
}) {
  const action = useAction();
  const [groups, setGroups] = useState(() =>
    (config?.queryGroups ?? []).map((group) => ({
      key: crypto.randomUUID(),
      group,
    })),
  );
  const [profileGroups, setProfileGroups] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void api<Profile[]>("profiles", { signal: controller.signal })
      .then((profiles) => {
        if (!controller.signal.aborted)
          setProfileGroups(
            [
              ...new Set(profiles.flatMap((item) => item.profileGroup || [])),
            ].sort(),
          );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  const resultLangs = config?.resultLangs;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const read = (key: string) => String(fields.get(key) ?? "").trim();
    const nextGroups = groups.map(({ key, group }) => ({
      ...group,
      name: read(key + "-name"),
      queries: split(fields.get(key + "-queries")),
    }));
    const changedGroups =
      JSON.stringify(nextGroups) !== JSON.stringify(config?.queryGroups ?? []);
    const directQueries = split(fields.get("queries"));
    const nextLangs =
      read("resultLangs") ===
      (Array.isArray(resultLangs)
        ? resultLangs.join(", ")
        : (resultLangs ?? ""))
        ? resultLangs
        : read("resultLangs");
    const payload: ProfileConfig = {
      ...config,
      name: read("name"),
      region: read("region"),
      interfaceLang: read("interfaceLang"),
      resultLangs: nextLangs,
      profileGroup: read("profileGroup"),
      queries:
        nextGroups.length && changedGroups
          ? nextGroups.flatMap((group) => group.queries)
          : directQueries,
      queryGroups:
        config?.queryGroups || nextGroups.length ? nextGroups : undefined,
      allowedDomains: split(fields.get("allowedDomains")),
      excludedDomains: split(fields.get("excludedDomains")),
    };
    void action.run(() => onSave(payload));
  }

  return (
    <form className="stack" onSubmit={submit}>
      <div className="field-grid">
        <label>
          Название профиля
          <input
            name="name"
            defaultValue={config?.name}
            maxLength={100}
            required
          />
        </label>
        <label>
          Группа профилей
          <input
            name="profileGroup"
            list="existing-profile-groups"
            defaultValue={config?.profileGroup}
            maxLength={80}
          />
          <datalist id="existing-profile-groups">
            {profileGroups.map((group) => (
              <option key={group} value={group} />
            ))}
          </datalist>
        </label>
        <label>
          Код региона
          <input
            name="region"
            defaultValue={config?.region}
            maxLength={20}
            placeholder="AR"
          />
        </label>
        <label>
          Язык интерфейса
          <input
            name="interfaceLang"
            defaultValue={config?.interfaceLang}
            maxLength={35}
            placeholder="es-419"
          />
        </label>
        <label>
          Языки результатов
          <input
            name="resultLangs"
            defaultValue={
              Array.isArray(resultLangs) ? resultLangs.join(", ") : resultLangs
            }
            maxLength={2000}
            placeholder="es, en"
          />
        </label>
      </div>
      <div className="field-grid">
        <label>
          Разрешённые домены, по одному на строку
          <textarea
            name="allowedDomains"
            defaultValue={config?.allowedDomains?.join("\n")}
          />
        </label>
        <label>
          Исключённые домены, по одному на строку
          <textarea
            name="excludedDomains"
            defaultValue={config?.excludedDomains?.join("\n")}
          />
        </label>
      </div>
      <section className="stack" aria-label="Группы запросов">
        <h3>Группы запросов</h3>
        {groups.map(({ key, group }, index) => (
          <fieldset className="stack query-group" key={key}>
            <legend>{group.name || "Новая группа запросов"}</legend>
            <label>
              Название группы запросов
              <input
                name={key + "-name"}
                required
                maxLength={80}
                defaultValue={group.name}
              />
            </label>
            <label>
              Запросы группы, по одному на строку
              <textarea
                name={key + "-queries"}
                defaultValue={group.queries.join("\n")}
              />
            </label>
            <button
              type="button"
              className="outline"
              aria-label={"Удалить группу запросов " + (index + 1)}
              onClick={() =>
                setGroups((items) => items.filter((item) => item.key !== key))
              }
            >
              Удалить группу
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="outline"
          onClick={() =>
            setGroups((items) => [
              ...items,
              {
                key: crypto.randomUUID(),
                group: { name: "", queries: [] } satisfies Group,
              },
            ])
          }
          disabled={groups.length >= 100}
        >
          Добавить группу запросов
        </button>
      </section>
      <label>
        Плоский список поисковых запросов
        {groups.length > 0 && (
          <span className="muted">
            Если группы изменены, список обновится по их содержимому.
          </span>
        )}
        <textarea name="queries" defaultValue={config?.queries?.join("\n")} />
      </label>
      <ErrorNotice>{action.error}</ErrorNotice>
      <button disabled={action.busy}>{label}</button>
    </form>
  );
}

export function ProfileCreate({
  onCreated,
  onCancel,
}: {
  onCreated(profile: Profile): void;
  onCancel(): void;
}) {
  return (
    <section className="sheet stack">
      <h2>Новый личный профиль</h2>
      <p>
        Личный профиль доступен вам и администраторам с правом управления
        профилями.
      </p>
      <ConfigForm
        label="Создать личный профиль"
        onSave={async (config) => {
          onCreated(await write<Profile>("profiles", "POST", { config }));
        }}
      />
      <button className="outline" onClick={onCancel}>
        Отмена
      </button>
    </section>
  );
}

export function ProfileEditor({
  profile,
  onChanged,
}: {
  profile: ProfileDetail;
  onChanged(profile: Profile): void;
}) {
  const base = "profiles/" + encodeURIComponent(profile.id);
  const action = useAction();
  const [historyOffset, setHistoryOffset] = useState(0);
  const [history, setHistory] = useState<History>();
  const [preview, setPreview] = useState<
    Revision & { configJson: ProfileConfig }
  >();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<History>(base + "/revisions?offset=" + historyOffset, {
      signal: controller.signal,
    })
      .then(setHistory)
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [base, open, profile.revision, historyOffset]);

  async function draft(config: ProfileConfig) {
    await write(base + "/revisions", "POST", {
      baseRevision: profile.revision,
      config,
    });
    setHistoryOffset(0);
    setHistory(await api<History>(base + "/revisions?offset=0"));
    setNotice("Черновик сохранён. Опубликуйте его, чтобы обновить профиль.");
  }

  return (
    <section className="sheet stack">
      <div className="actions">
        <button
          className="outline"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setPreview(undefined);
            setError("");
          }}
        >
          Редактирование и версии
        </button>
        <button
          className="outline"
          disabled={action.busy}
          onClick={() => {
            if (
              profile.isActive &&
              !window.confirm("Архивировать этот профиль?")
            )
              return;
            void action.run(async () =>
              onChanged(
                await write<Profile>(base, "PATCH", {
                  isActive: !profile.isActive,
                }),
              ),
            );
          }}
        >
          {profile.isActive ? "Архивировать профиль" : "Восстановить профиль"}
        </button>
        {profile.canChangeVisibility && (
          <button
            className="outline"
            disabled={action.busy}
            onClick={() => {
              const visibility =
                profile.visibility === "SHARED" ? "PRIVATE" : "SHARED";
              if (
                visibility === "SHARED" &&
                !window.confirm(
                  "Открыть доступ к профилю другим пользователям с правом просмотра?",
                )
              )
                return;
              void action.run(async () =>
                onChanged(await write<Profile>(base, "PATCH", { visibility })),
              );
            }}
          >
            {profile.visibility === "SHARED"
              ? "Сделать личным"
              : "Открыть общий доступ"}
          </button>
        )}
      </div>
      <ErrorNotice>{error || action.error}</ErrorNotice>
      {open && (
        <>
          <h3>История версий</h3>
          <p role="status">{notice}</p>
          <ul className="record-list">
            {history?.revisions.map((revision) => (
              <li key={revision.revision}>
                <div className="stack compact">
                  <strong>Версия {revision.revision}</strong>
                  <span>
                    {revision.revision === history.currentRevision
                      ? "Текущая"
                      : revision.publishedAt
                        ? "Опубликована"
                        : "Черновик"}{" "}
                    · {dateLabel(revision.createdAt)}
                  </span>
                </div>
                <div className="actions">
                  <button
                    className="outline"
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        setPreview(
                          await api(base + "/revisions/" + revision.revision),
                        );
                      })
                    }
                  >
                    Открыть версию {revision.revision}
                  </button>
                  {revision.baseRevision === history.currentRevision &&
                    !revision.publishedAt && (
                      <button
                        disabled={action.busy}
                        onClick={() =>
                          void action.run(async () => {
                            onChanged(
                              await write<Profile>(
                                base +
                                  "/revisions/" +
                                  revision.revision +
                                  "/publish",
                                "POST",
                              ),
                            );
                          })
                        }
                      >
                        Опубликовать версию {revision.revision}
                      </button>
                    )}
                </div>
              </li>
            ))}
          </ul>
          <Pagination
            offset={historyOffset}
            nextOffset={history?.nextOffset ?? null}
            onChange={setHistoryOffset}
          />
          <h3>
            {preview
              ? "Новый черновик на основе версии " + preview.revision
              : "Новый черновик"}
          </h3>
          {preview && (
            <button className="outline" onClick={() => setPreview(undefined)}>
              Вернуться к текущей конфигурации
            </button>
          )}
          <ConfigForm
            key={preview?.revision ?? profile.revision}
            config={preview?.configJson ?? profile.config}
            label="Сохранить черновик"
            onSave={draft}
          />
        </>
      )}
    </section>
  );
}
