import { useEffect, useState, type FormEvent } from "react";
import { api, messageFor, write } from "./api";
import { Pagination, type Page } from "./pagination";
import { ErrorNotice, useAction } from "./security-ui";
import { useSnapshot } from "./system-panels";

type Policy = {
  enabled: boolean;
  accountsDefault: boolean;
  waitSeconds: number;
  pollSeconds: number;
  perAccount: number;
  maxKiB: number;
  online: number;
};
type Account = {
  id: string;
  displayName: string;
  email: string;
  status: string;
  rssBrowserEnabled: boolean | null;
};

const path = "admin/rss/browser";

function BrowserAccounts({ accountDefault }: { accountDefault: boolean }) {
  const [offset, setOffset] = useState(0);
  const [q, setQ] = useState("");
  const [accounts, setAccounts] = useState<Page<Account>>();
  const [error, setError] = useState("");
  const action = useAction();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q, offset: String(offset) });
      void api<Page<Account>>(path + "/users?" + params, {
        signal: controller.signal,
      }).then(
        (result) => {
          if (!controller.signal.aborted) {
            setAccounts(result);
            setError("");
          }
        },
        (failure) => {
          if (!controller.signal.aborted) setError(messageFor(failure));
        },
      );
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [q, offset]);

  function update(id: string, value: string) {
    void action.run(async () => {
      const { enabled } = await write<{ enabled: boolean | null }>(
        path + "/users/" + id,
        "PUT",
        {
          enabled: value === "default" ? null : value === "yes",
        },
      );
      setAccounts(
        (previous) =>
          previous && {
            ...previous,
            items: previous.items.map((row) =>
              row.id === id ? { ...row, rssBrowserEnabled: enabled } : row,
            ),
          },
      );
    });
  }

  return (
    <section className="stack compact">
      <h3>Участие пользователей</h3>
      <ErrorNotice>{error || action.error}</ErrorNotice>
      <label>
        Найти пользователя
        <input
          type="search"
          value={q}
          maxLength={100}
          onChange={(event) => {
            setQ(event.target.value);
            setOffset(0);
          }}
        />
      </label>
      <ul className="record-list">
        {accounts?.items.map((account) => (
          <li key={account.id}>
            <label>
              <strong>{account.displayName}</strong> · {account.email}
              {account.status !== "ACTIVE" && (
                <span className="muted"> · учётная запись неактивна</span>
              )}
              <select
                aria-label={
                  "Участие в сканировании RSS — " + account.displayName
                }
                value={
                  account.rssBrowserEnabled === null
                    ? "default"
                    : account.rssBrowserEnabled
                      ? "yes"
                      : "no"
                }
                disabled={action.busy}
                onChange={(event) => update(account.id, event.target.value)}
              >
                <option value="default">
                  По общей настройке ·{" "}
                  {accountDefault ? "разрешено" : "выключено"}
                </option>
                <option value="yes">Разрешить браузерам пользователя</option>
                <option value="no">Выключить для пользователя</option>
              </select>
            </label>
          </li>
        ))}
      </ul>
      {accounts?.items.length === 0 && <p>Пользователи не найдены.</p>}
      {accounts && (
        <Pagination
          offset={offset}
          nextOffset={accounts.nextOffset}
          onChange={setOffset}
        />
      )}
    </section>
  );
}

function BrowserPolicyForm({
  policy,
  online,
}: {
  policy: Policy;
  online: number;
}) {
  const [defaults, setDefaults] = useState(policy.accountsDefault);
  const [notice, setNotice] = useState("");
  const action = useAction();
  const inputs = [
    {
      name: "waitSeconds",
      label: "Ожидание результата браузера, секунд",
      min: 5,
      max: 15,
    },
    {
      name: "pollSeconds",
      label: "Интервал получения заданий, секунд",
      min: 3,
      max: 6,
    },
    {
      name: "perAccount",
      label: "Одновременных заданий на аккаунт",
      min: 1,
      max: 4,
    },
    {
      name: "maxKiB",
      label: "Максимальный размер ответа, КиБ",
      min: 64,
      max: 768,
    },
  ] as const;

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setNotice("");
    void action.run(async () => {
      const waitSeconds = Number(fields.get("waitSeconds"));
      const pollSeconds = Number(fields.get("pollSeconds"));
      if (waitSeconds < pollSeconds + 2) {
        setNotice(
          "Ожидание должно быть хотя бы на две секунды длиннее интервала получения заданий.",
        );
        return;
      }
      const saved = await write<Policy>(path, "PUT", {
        enabled: fields.has("enabled"),
        accountsDefault: fields.has("accountsDefault"),
        waitSeconds,
        pollSeconds,
        perAccount: Number(fields.get("perAccount")),
        maxKiB: Number(fields.get("maxKiB")),
      });
      setDefaults(saved.accountsDefault);
      setNotice("Настройки сохранены.");
    });
  }

  return (
    <div className="stack">
      <p>
        Браузеров на связи для RSS · <strong>{online}</strong>
      </p>
      <ErrorNotice>{action.error}</ErrorNotice>
      <form className="stack compact" onSubmit={save}>
        <div className="check-list">
          <label>
            <input
              name="enabled"
              type="checkbox"
              defaultChecked={policy.enabled}
            />{" "}
            Включить сканирование через расширения
          </label>
          <label>
            <input
              name="accountsDefault"
              type="checkbox"
              defaultChecked={policy.accountsDefault}
            />{" "}
            Разрешить всем пользователям по умолчанию
          </label>
        </div>
        <p className="muted">
          При сетевой ошибке сервер сначала обращается к доступному расширению,
          затем использует прокси, если он включён. Поддерживаются публичные
          HTTPS-адреса источников. Для Google Новостей сервер ждёт результат до
          25 секунд, а сам запрос браузера может длиться до 18 секунд.
        </p>
        <div className="field-grid">
          {inputs.map(({ name, label, min, max }) => (
            <label key={name}>
              {label}
              <input
                name={name}
                type="number"
                min={min}
                max={max}
                defaultValue={policy[name]}
                required
              />
            </label>
          ))}
        </div>
        <div className="actions">
          <button disabled={action.busy}>Сохранить настройки расширений</button>
        </div>
        {notice && <p role="status">{notice}</p>}
      </form>
      <BrowserAccounts accountDefault={defaults} />
    </div>
  );
}

export function RssBrowserPanel() {
  const [open, setOpen] = useState(false);
  const snapshot = useSnapshot<Policy>(open ? path : null, 10_000);
  return (
    <details
      className="system-detail"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Сканирование RSS через расширения</summary>
      <ErrorNotice>{snapshot?.error}</ErrorNotice>
      {snapshot?.data && (
        <BrowserPolicyForm
          policy={snapshot.data}
          online={snapshot.data.online}
        />
      )}
    </details>
  );
}
