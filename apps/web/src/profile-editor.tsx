import { googleSearchUrl } from "../../../packages/core/src/search-url";
import {
  InterfaceLanguageSelect,
  ProfileGroupSelect,
  RegionSelect,
  ResultLanguages,
} from "./profile-choices";
import { Pagination } from "./pagination";
import { useEffect, useRef, useState, type FormEvent } from "react";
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

function QueryEditor({
  label,
  name,
  initial,
  config,
}: {
  label: string;
  name: string;
  initial: string;
  config?: ProfileConfig;
}) {
  const [lines, setLines] = useState(initial);
  const queries = split(lines);
  return (
    <div className="stack compact">
      <label>
        {label}
        <textarea
          name={name}
          rows={4}
          value={lines}
          onChange={(event) => setLines(event.target.value)}
        />
      </label>
      {queries.length > 0 && (
        <details>
          <summary>Открыть запросы в Google ({queries.length})</summary>
          <ul className="profile-query-links">
            {queries.map((query, index) => (
              <li key={index}>
                <a
                  href={googleSearchUrl(query, config ?? {}).href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {query}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ConfigForm({
  config,
  label,
  onSave,
  canDraft = false,
}: {
  config?: ProfileConfig;
  label: string;
  canDraft?: boolean;
  onSave(config: ProfileConfig, publish: boolean): Promise<void>;
}) {
  const action = useAction();
  const [groups, setGroups] = useState(() =>
    (config?.queryGroups ?? []).map((group, index) => ({
      key: crypto.randomUUID(),
      group: { ...group, id: group.id || "group-" + (index + 1) },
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
  const [linkLocale, setLinkLocale] = useState({
    region: config?.region,
    interfaceLang: config?.interfaceLang,
    resultLangs,
  });
  const linkConfig = { name: config?.name ?? "", ...linkLocale };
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
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const publish = submitter?.getAttribute("value") !== "draft";
    void action.run(() => onSave(payload, publish));
  }

  return (
    <form className="stack profile-config-form" onSubmit={submit}>
      <h3>Основные настройки</h3>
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
        <ProfileGroupSelect
          value={config?.profileGroup}
          choices={profileGroups}
        />
        <RegionSelect
          value={config?.region}
          onValue={(region) =>
            setLinkLocale((previous) => ({ ...previous, region }))
          }
        />
        <InterfaceLanguageSelect
          value={config?.interfaceLang}
          onValue={(interfaceLang) =>
            setLinkLocale((previous) => ({ ...previous, interfaceLang }))
          }
        />
        <ResultLanguages
          value={resultLangs}
          onValue={(resultLangs) =>
            setLinkLocale((previous) => ({ ...previous, resultLangs }))
          }
        />
      </div>
      <details className="profile-domains">
        <summary>Фильтры доменов</summary>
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
      </details>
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
            <QueryEditor
              label="Запросы группы, по одному на строку"
              name={key + "-queries"}
              config={config}
              initial={group.queries.join("\n")}
            />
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
                group: {
                  id: crypto.randomUUID(),
                  name: "",
                  queries: [],
                } satisfies Group,
              },
            ])
          }
          disabled={groups.length >= 100}
        >
          Добавить группу запросов
        </button>
      </section>
      <details open={!groups.length}>
        <summary>
          {groups.length > 0 ? "Исходный список запросов" : "Поисковые запросы"}
        </summary>
        {groups.length > 0 && (
          <p className="muted">
            Поиск использует запросы из групп. Исходный список доступен для
            старых профилей.
          </p>
        )}
        <QueryEditor
          label="Запросы без групп, по одному на строку"
          name="queries"
          config={linkConfig}
          initial={config?.queries?.join("\n") ?? ""}
        />
      </details>
      <ErrorNotice>{action.error}</ErrorNotice>
      <div className="actions profile-save">
        <button disabled={action.busy}>{label}</button>
        {canDraft && (
          <button
            className="outline"
            type="submit"
            value="draft"
            disabled={action.busy}
          >
            Сохранить черновик
          </button>
        )}
      </div>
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
  onCancel,
}: {
  profile: ProfileDetail;
  onChanged(profile: Profile): void;
  onCancel(): void;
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
  const [refresh, setRefresh] = useState(0);
  const pendingDraft = useRef<
    { payload: string; revision: number } | undefined
  >(undefined);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<History>(base + "/revisions?offset=" + historyOffset, {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setHistory(result);
          setError("");
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(messageFor(failure));
      });
    return () => controller.abort();
  }, [base, open, profile.revision, historyOffset, refresh]);

  async function publish(revision: number) {
    onChanged(
      await write<Profile>(
        base + "/revisions/" + revision + "/publish",
        "POST",
      ),
    );
  }

  async function save(config: ProfileConfig, publishNow: boolean) {
    const payload = JSON.stringify(config);
    if (pendingDraft.current?.payload !== payload) {
      const { revision } = await write<{ revision: number }>(
        base + "/revisions",
        "POST",
        {
          baseRevision: profile.revision,
          config,
        },
      );
      pendingDraft.current = { payload, revision };
    }
    const { revision } = pendingDraft.current;
    setHistoryOffset(0);
    setRefresh((value) => value + 1);
    setOpen(true);
    setNotice(
      "Черновик сохранён. Действующие настройки профиля обновятся после публикации.",
    );
    if (publishNow) await publish(revision);
  }

  return (
    <section className="sheet stack profile-editor-wide">
      <div className="page-heading">
        <h2>Редактирование профиля</h2>
        <button className="outline" onClick={onCancel}>
          К обзору профиля
        </button>
      </div>
      {notice && (
        <p className="success" role="status">
          {notice}
        </p>
      )}
      {preview && (
        <div className="actions">
          <p>Настройки версии {preview.revision}</p>
          <button className="outline" onClick={() => setPreview(undefined)}>
            К текущим настройкам
          </button>
        </div>
      )}
      <ConfigForm
        key={preview?.revision ?? profile.revision}
        config={preview?.configJson ?? profile.config}
        label="Сохранить и опубликовать"
        canDraft
        onSave={save}
      />
      <ErrorNotice>{error || action.error}</ErrorNotice>
      <details
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>История версий</summary>
        {!history && !error && <p role="status">Загружаем версии…</p>}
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
                      window.scrollTo(0, 0);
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
                        void action.run(() => publish(revision.revision))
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
      </details>
      <details>
        <summary>Доступ и архив</summary>
        <div className="actions">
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
                  onChanged(
                    await write<Profile>(base, "PATCH", { visibility }),
                  ),
                );
              }}
            >
              {profile.visibility === "SHARED"
                ? "Сделать личным"
                : "Открыть общий доступ"}
            </button>
          )}
        </div>
      </details>
    </section>
  );
}
