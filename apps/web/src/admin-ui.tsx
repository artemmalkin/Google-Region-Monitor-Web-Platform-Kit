import { useSessionSelection } from "./session-selection";
import { Pagination, pageSize, type Page } from "./pagination";
import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { dateLabel, ErrorNotice, useAction, type Access } from "./security-ui";
import { CompanionLogs } from "./companion-logs-ui";

type Group = {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  isArchived: boolean;
  permissions: { permissionKey: string }[];
};
type User = {
  id: string;
  email: string;
  displayName: string;
  status: "ACTIVE" | "BLOCKED" | "DISABLED" | "INVITED";
  reportsRequireExtension: boolean;
  canSetInitialPassword: boolean;
  groupAssignment?: { group: Pick<Group, "id" | "name" | "isSystem"> };
  overrides: {
    permissionKey: string;
    scope: string;
    effect: "ALLOW" | "DENY";
  }[];
};
type Invite = { invitationUrl: string; expiresAt: string };
type Groups = { groups: Group[]; permissions: Record<string, string> };
type Audit = {
  id: string;
  actor: { displayName: string } | null;
  action: string;
  targetId: string;
  createdAt: string;
};

const statuses = {
  ACTIVE: "Активна",
  BLOCKED: "Заблокирована",
  DISABLED: "Отключена",
  INVITED: "Приглашена",
};
const privileged = (key: string) =>
  key.startsWith("admin.") ||
  [
    "profiles.manage_standard",
    "tasks.view_all",
    "tasks.cancel_all",
    "tasks.retry",
    "reports.view_all",
    "reports.force_refresh",
  ].includes(key);

function UserPanel({
  user,
  groups,
  labels,
  access,
  onChanged,
  onInvite,
}: {
  user: User;
  groups: Group[];
  labels: Record<string, string>;
  access: Access;
  onChanged(): Promise<void>;
  onInvite(invite: Invite): void;
}) {
  const action = useAction();
  const base = "admin/users/" + user.id;
  const assignedGroup = groups.find(
    (group) => group.id === user.groupAssignment?.group.id,
  );
  const editable =
    access.system ||
    (!assignedGroup?.isSystem &&
      !assignedGroup?.permissions.some(({ permissionKey }) =>
        privileged(permissionKey),
      ) &&
      !user.overrides.some(
        (rule) => rule.effect === "ALLOW" && privileged(rule.permissionKey),
      ));
  const canEdit = editable && access.permissions.includes("admin.users.manage");
  const canOverride =
    editable && access.permissions.includes("admin.permissions.manage");
  const assignable = groups.filter(
    (group) =>
      !group.isArchived &&
      (access.system ||
        (!group.isSystem &&
          !group.permissions.some((rule) => privileged(rule.permissionKey)))),
  );

  function edit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const groupId = form.get("groupId");
    void action.run(async () => {
      await write(base, "PATCH", {
        displayName: form.get("displayName"),
        ...(groupId && { groupId }),
        reportsRequireExtension: form.has("reportsRequireExtension"),
      });
      await onChanged();
    });
  }

  function override(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const profileId = String(form.get("profileId")).trim();
    void action.run(async () => {
      await write(base + "/permission", "PUT", {
        permission: form.get("permission"),
        profileId: profileId || undefined,
        effect: form.get("effect") || null,
      });
      await onChanged();
    });
  }

  return (
    <details className="panel stack">
      <summary>
        <strong>{user.displayName}</strong> · {statuses[user.status]} ·{" "}
        {user.groupAssignment?.group.name ?? "Группа не задана"}
      </summary>
      <p>{user.email}</p>
      <ErrorNotice>{action.error}</ErrorNotice>
      {access.administrator &&
        access.permissions.includes("admin.logs.view") && (
          <CompanionLogs userId={user.id} />
        )}
      {canEdit && (
        <>
          <form className="stack" onSubmit={edit}>
            <label>
              Имя
              <input
                name="displayName"
                defaultValue={user.displayName}
                maxLength={100}
                required
              />
            </label>
            <label>
              Группа
              <select
                name="groupId"
                defaultValue={user.groupAssignment?.group.id ?? ""}
              >
                <option value="">Не менять группу</option>
                {assignable.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="check-list">
              <label>
                <input
                  type="checkbox"
                  name="reportsRequireExtension"
                  defaultChecked={user.reportsRequireExtension}
                />
                Требовать актуальное расширение для доступа к отчётам
              </label>
            </div>
            <button disabled={action.busy}>Сохранить данные</button>
          </form>
          <div className="actions">
            {user.canSetInitialPassword && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    const next = await write<Invite>(
                      base + "/invitation",
                      "POST",
                    );
                    onInvite(next);
                    await onChanged();
                  })
                }
              >
                Выдать новую ссылку
              </button>
            )}
            {user.status !== "ACTIVE" && !user.canSetInitialPassword && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await write(base, "PATCH", { status: "ACTIVE" });
                    await onChanged();
                  })
                }
              >
                Активировать
              </button>
            )}
            {user.status === "ACTIVE" && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() => {
                  if (
                    window.confirm(
                      "Заблокировать учётную запись и завершить её активные сеансы?",
                    )
                  )
                    void action.run(async () => {
                      await write(base, "PATCH", { status: "BLOCKED" });
                      await onChanged();
                    });
                }}
              >
                Заблокировать
              </button>
            )}
            {user.status !== "DISABLED" && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() => {
                  if (window.confirm("Отключить учётную запись?"))
                    void action.run(async () => {
                      await write(base, "PATCH", { status: "DISABLED" });
                      await onChanged();
                    });
                }}
              >
                Отключить
              </button>
            )}
            {user.status === "ACTIVE" && (
              <button
                className="outline"
                disabled={action.busy}
                onClick={() => {
                  if (
                    window.confirm("Завершить все сеансы этой учётной записи?")
                  )
                    void action.run(() =>
                      write(base + "/sessions/revoke", "POST"),
                    );
                }}
              >
                Завершить все сеансы
              </button>
            )}
          </div>
        </>
      )}
      {user.overrides.length > 0 && (
        <ul>
          {user.overrides.map((rule) => (
            <li key={rule.permissionKey + rule.scope}>
              {labels[rule.permissionKey] ?? rule.permissionKey} ·{" "}
              {rule.scope === "global" ? "Все профили" : rule.scope.slice(8)} ·{" "}
              {rule.effect === "ALLOW" ? "Разрешено" : "Запрещено"}
            </li>
          ))}
        </ul>
      )}
      {canOverride && (
        <form className="stack" onSubmit={override}>
          <h3>Персональное правило</h3>
          <label>
            Право
            <select name="permission">
              {Object.entries(labels)
                .filter(([key]) => access.system || !privileged(key))
                .map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
          <label>
            ID профиля (если правило действует на один профиль)
            <input name="profileId" maxLength={80} />
          </label>
          <label>
            Действие
            <select name="effect">
              <option value="ALLOW">Разрешить</option>
              <option value="DENY">Запретить</option>
              <option value="">Удалить правило</option>
            </select>
          </label>
          <button disabled={action.busy}>Применить правило</button>
        </form>
      )}
    </details>
  );
}

function GroupPanel({
  group,
  labels,
  access,
  onChanged,
  onCopy,
}: {
  group?: Group;
  labels: Record<string, string>;
  access: Access;
  onChanged(): Promise<void>;
  onCopy?(group: Group): void;
}) {
  const action = useAction();
  const editable =
    !group?.isSystem &&
    (access.system ||
      !group?.permissions.some((rule) => privileged(rule.permissionKey)));
  const copying = group && !onCopy;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = event.currentTarget;
    const fields = new FormData(target);
    const path =
      group && !copying ? "admin/groups/" + group.id : "admin/groups";
    void action.run(async () => {
      await write(path, group && !copying ? "PATCH" : "POST", {
        name: fields.get("name"),
        description: fields.get("description"),
        permissions: fields.getAll("permissions"),
      });
      if (!group || copying) target.reset();
      await onChanged();
    });
  }

  return (
    <form className="panel stack" onSubmit={submit}>
      <h3>
        {copying ? "Копировать группу" : (group?.name ?? "Новая группа")}
        {group?.isArchived && !copying ? " · Архив" : ""}
      </h3>
      <ErrorNotice>{action.error}</ErrorNotice>
      <label>
        Название
        <input
          name="name"
          disabled={!editable && !copying}
          defaultValue={copying ? "" : group?.name}
          maxLength={80}
          required
        />
      </label>
      <label>
        Описание
        <input
          name="description"
          disabled={!editable && !copying}
          defaultValue={group?.description}
          maxLength={300}
        />
      </label>
      <fieldset className="check-list">
        <legend>Разрешения</legend>
        {Object.entries(labels)
          .filter(([key]) => access.system || !privileged(key))
          .map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                name="permissions"
                value={key}
                disabled={!editable && !copying}
                defaultChecked={group?.permissions.some(
                  (rule) => rule.permissionKey === key,
                )}
              />
              {label}
            </label>
          ))}
      </fieldset>
      <div className="actions">
        {(editable || copying) && (
          <button disabled={action.busy}>
            {group && !copying ? "Сохранить группу" : "Создать группу"}
          </button>
        )}
        {group && onCopy && (
          <button
            type="button"
            className="outline"
            onClick={() => onCopy(group)}
          >
            Копировать
          </button>
        )}
        {group && onCopy && editable && (
          <button
            type="button"
            className="outline"
            disabled={action.busy}
            onClick={() => {
              if (
                group.isArchived ||
                window.confirm(
                  "Архивировать группу? Её участники потеряют групповые права.",
                )
              )
                void action.run(async () => {
                  await write("admin/groups/" + group.id, "PATCH", {
                    isArchived: !group.isArchived,
                  });
                  await onChanged();
                });
            }}
          >
            {group.isArchived ? "Восстановить" : "Архивировать"}
          </button>
        )}
      </div>
    </form>
  );
}

const auditLabels: Record<string, string> = {
  "daily_links.undo_upload": "Отменена загрузка DOCX",
  "notices.sent": "Отправлено уведомление",
  "notices.edited": "Изменено уведомление",
  "notices.deleted": "Удалено уведомление",
  "daily_links.upload": "Загружены ссылки из DOCX",
  "daily_links.mail_settings_updated":
    "Изменены настройки загрузки DOCX по почте",
  "daily_links.policy": "Изменён срок хранения ежедневных ссылок",
  "daily_links.clear": "Очищена история ежедневных ссылок",
  "transfer.export": "Скачана копия настроек и данных",
  "transfer.import": "Восстановлены настройки или данные",
  "reports.deleted": "Удалена версия отчёта",
  "reports.retention_updated": "Изменены сроки хранения",
  "account.bootstrap": "Создан первый администратор",
  "account.invited": "Выдано приглашение",
  "account.companion_logs_updated": "Изменено журналирование расширения",
  "account.invitation_reissued": "Приглашение перевыпущено",
  "account.invitation_accepted": "Приглашение принято",
  "account.updated": "Учётная запись изменена",
  "account.password_changed": "Пароль изменён",
  "account.sessions_revoked": "Сеансы завершены администратором",
  "account.session_revoked": "Сеанс завершён пользователем",
  "account.permission_updated": "Персональное право изменено",
  "group.created": "Группа создана",
  "group.updated": "Группа изменена",
  "profile.created": "Профиль создан",
  "profile.draft_created": "Черновик сохранён",
  "profile.published": "Версия опубликована",
  "profile.settings_updated": "Настройки профиля изменены",
  "profile.deleted": "Профиль удалён",
  "schedule.updated": "Расписание изменено",
};

export function Admin({
  access,
  accountId,
}: {
  access: Access;
  accountId: string;
}) {
  const can = (key: string) => access.permissions.includes("admin." + key);
  const allowUsers =
    can("users.manage") ||
    can("permissions.manage") ||
    (access.administrator && can("logs.view"));
  const allowGroups = can("groups.manage");
  const allowAudit = can("logs.view");
  const sections = [
    ...(allowUsers ? ["users"] : []),
    ...(allowGroups ? ["groups"] : []),
    ...(allowAudit ? ["audit"] : []),
  ];
  const [savedSection, setSection] = useSessionSelection(
    accountId + ".admin",
    sections[0] ?? "",
    sections,
  );
  const section = sections.includes(savedSection) ? savedSection : sections[0];
  const [data, setData] = useState<Groups>();
  const [users, setUsers] = useState<User[]>();
  const [audit, setAudit] = useState<Page<Audit>>();
  const [auditOffset, setAuditOffset] = useState(0);
  const [usersOffset, setUsersOffset] = useState(0);
  const [groupsOffset, setGroupsOffset] = useState(0);
  const [invite, setInvite] = useState<Invite>();
  const [copy, setCopy] = useState<Group>();
  const [notice, setNotice] = useState("");
  const [loadError, setLoadError] = useState("");
  const action = useAction();

  useEffect(() => {
    const controller = new AbortController();
    if (allowUsers || allowGroups)
      void api<Groups>("admin/groups", { signal: controller.signal })
        .then(setData)
        .catch((failure) => {
          if (!controller.signal.aborted) setLoadError(messageFor(failure));
        });
    if (allowUsers)
      void api<User[]>("admin/users", { signal: controller.signal })
        .then(setUsers)
        .catch((failure) => {
          if (!controller.signal.aborted) setLoadError(messageFor(failure));
        });
    return () => controller.abort();
  }, [allowUsers, allowGroups]);

  useEffect(() => {
    if (section !== "audit" || !allowAudit) return;
    const controller = new AbortController();
    void api<Page<Audit>>("admin/audit?offset=" + auditOffset, {
      signal: controller.signal,
    })
      .then(setAudit)
      .catch((failure) => {
        if (!controller.signal.aborted) setLoadError(messageFor(failure));
      });
    return () => controller.abort();
  }, [section, allowAudit, auditOffset]);

  const assignable = data?.groups.filter(
    (group) =>
      !group.isArchived &&
      (access.system ||
        (!group.isSystem &&
          !group.permissions.some((rule) => privileged(rule.permissionKey)))),
  );

  return (
    <main className="catalog stack">
      <h1>Администрирование</h1>
      <nav className="actions" aria-label="Разделы администрирования">
        {allowUsers && (
          <button
            className="outline"
            aria-pressed={section === "users"}
            onClick={() => setSection("users")}
          >
            Учётные записи
          </button>
        )}
        {allowGroups && (
          <button
            className="outline"
            aria-pressed={section === "groups"}
            onClick={() => setSection("groups")}
          >
            Группы
          </button>
        )}
        {allowAudit && (
          <button
            className="outline"
            aria-pressed={section === "audit"}
            onClick={() => setSection("audit")}
          >
            Журнал
          </button>
        )}
      </nav>
      <ErrorNotice>{loadError || action.error}</ErrorNotice>
      {section === "users" && data && (
        <div className="manage-grid">
          <div className="stack">
            {can("users.manage") && (
              <form
                className="panel stack"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const fields = new FormData(form);
                  void action.run(async () => {
                    const result = await write<Invite>(
                      "admin/users",
                      "POST",
                      Object.fromEntries(fields.entries()),
                    );
                    setInvite(result);
                    setNotice("");
                    form.reset();
                    setUsers(await api("admin/users"));
                  });
                }}
              >
                <h2>Пригласить пользователя</h2>
                <label>
                  Электронная почта
                  <input type="email" name="email" maxLength={254} required />
                </label>
                <label>
                  Имя
                  <input name="displayName" maxLength={100} required />
                </label>
                <label>
                  Группа
                  <select name="groupId" defaultValue="" required>
                    <option value="" disabled>
                      Выберите группу
                    </option>
                    {assignable?.map((group) => (
                      <option value={group.id} key={group.id}>
                        {group.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button disabled={action.busy || !assignable?.length}>
                  Создать приглашение
                </button>
              </form>
            )}
            {invite && (
              <section className="panel stack" aria-label="Ссылка приглашения">
                <h2>Одноразовая ссылка</h2>
                <p>
                  Действует до {dateLabel(invite.expiresAt)}. Передайте её
                  получателю.
                </p>
                <label>
                  Ссылка
                  <input
                    readOnly
                    value={invite.invitationUrl}
                    onFocus={(event) => event.target.select()}
                  />
                </label>
                <button
                  className="outline"
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(invite.invitationUrl)
                      .then(() => setNotice("Ссылка скопирована."))
                      .catch(() =>
                        setNotice("Выделите ссылку и скопируйте вручную."),
                      );
                  }}
                >
                  Скопировать
                </button>
                <p role="status">{notice}</p>
              </section>
            )}
          </div>
          <section className="stack" aria-label="Список пользователей">
            {users?.slice(usersOffset, usersOffset + pageSize).map((user) => (
              <UserPanel
                key={user.id}
                user={user}
                groups={data.groups}
                labels={data.permissions}
                access={access}
                onChanged={async () => setUsers(await api("admin/users"))}
                onInvite={(next) => {
                  setInvite(next);
                  setNotice("");
                }}
              />
            ))}
            <Pagination
              offset={usersOffset}
              nextOffset={
                (users?.length ?? 0) > usersOffset + pageSize
                  ? usersOffset + pageSize
                  : null
              }
              onChange={setUsersOffset}
            />
          </section>
        </div>
      )}
      {section === "groups" && data && (
        <div className="manage-grid">
          <div className="stack">
            <GroupPanel
              key={copy?.id ?? "new"}
              group={copy}
              labels={data.permissions}
              access={access}
              onChanged={async () => {
                setData(await api("admin/groups"));
                setCopy(undefined);
              }}
            />
            {copy && (
              <button className="outline" onClick={() => setCopy(undefined)}>
                Отменить копирование
              </button>
            )}
          </div>
          <div className="stack">
            {data.groups
              .slice(groupsOffset, groupsOffset + pageSize)
              .map((group) => (
                <GroupPanel
                  key={group.id + group.name}
                  group={group}
                  labels={data.permissions}
                  access={access}
                  onChanged={async () => setData(await api("admin/groups"))}
                  onCopy={setCopy}
                />
              ))}
            <Pagination
              offset={groupsOffset}
              nextOffset={
                data.groups.length > groupsOffset + pageSize
                  ? groupsOffset + pageSize
                  : null
              }
              onChange={setGroupsOffset}
            />
          </div>
        </div>
      )}
      {section === "audit" && (
        <section className="panel stack">
          <h2>Последние действия</h2>
          <ul className="record-list">
            {audit?.items.map((event) => (
              <li key={event.id}>
                <div>
                  <strong>{auditLabels[event.action] ?? event.action}</strong>
                  <p>
                    {event.actor?.displayName ?? "Система"} · {event.targetId}
                  </p>
                </div>
                <time dateTime={event.createdAt}>
                  {dateLabel(event.createdAt)}
                </time>
              </li>
            ))}
          </ul>
          <Pagination
            offset={auditOffset}
            nextOffset={audit?.nextOffset ?? null}
            onChange={setAuditOffset}
          />
        </section>
      )}
    </main>
  );
}
