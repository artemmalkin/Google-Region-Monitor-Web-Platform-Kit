import type { ProfileDetail } from "./api";

export function ProfileSheet({ profile }: { profile: ProfileDetail }) {
  const { config } = profile;
  const resultLangs = Array.isArray(config.resultLangs)
    ? config.resultLangs.join(", ")
    : config.resultLangs;
  const queryGroups = config.queryGroups?.length
    ? config.queryGroups
    : [{ name: "Запросы", queries: config.queries ?? [] }];

  return (
    <article className="sheet">
      <h2>Настройки профиля</h2>
      {!profile.canEdit && (
        <span className="settings-badge">Только просмотр</span>
      )}
      <dl>
        <div>
          <dt>Регион</dt>
          <dd>{config.region || "—"}</dd>
        </div>
        <div>
          <dt>Язык интерфейса</dt>
          <dd>{config.interfaceLang || "—"}</dd>
        </div>
        <div>
          <dt>Языки результатов</dt>
          <dd>{resultLangs || "—"}</dd>
        </div>
      </dl>
      <h3>Поисковые запросы</h3>
      {queryGroups.map((group, index) => (
        <details key={group.name + index} open={index === 0}>
          <summary>
            {group.name} <span>({group.queries.length})</span>
          </summary>
          <ul>
            {group.queries.map((query, queryIndex) => (
              <li key={queryIndex}>{query}</li>
            ))}
          </ul>
        </details>
      ))}
      <h3>Фильтры доменов</h3>
      <dl>
        <div>
          <dt>Разрешённые</dt>
          <dd>{config.allowedDomains?.join(", ") || "—"}</dd>
        </div>
        <div>
          <dt>Исключённые</dt>
          <dd>{config.excludedDomains?.join(", ") || "—"}</dd>
        </div>
      </dl>
      <details>
        <summary>Идентификатор и версия</summary>
        <dl>
          <div>
            <dt>ID профиля</dt>
            <dd>
              <code>{profile.id}</code>
            </dd>
          </div>
          <div>
            <dt>Версия профиля</dt>
            <dd>{profile.revision}</dd>
          </div>
        </dl>
      </details>
    </article>
  );
}
