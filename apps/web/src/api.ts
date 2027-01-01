export type Account = { id: string; email: string; displayName: string };
export type Profile = {
  id: string;
  name: string;
  revision: number;
  profileGroup?: string;
  queryCount?: number;
  type: "STANDARD" | "CUSTOM";
  visibility: "SHARED" | "PRIVATE";
  isActive: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canChangeVisibility: boolean;
  monitoring: {
    canReadReports: boolean;
    canQuickSearch: boolean;
    canExport: boolean;
    collectorEnabled: boolean;
    withAi: boolean;
    canGenerate: boolean;
    canForceRefresh: boolean;
    canClassifyMedia?: boolean;
    modes: string[];
    searchTypes: string[];
  };
};
export type ProfileConfig = {
  name: string;
  region?: string;
  interfaceLang?: string;
  resultLangs?: string | string[];
  profileGroup?: string;
  allowedDomains?: string[];
  excludedDomains?: string[];
  queries?: string[];
  rssKeywords?: string[];
  importantKeywords?: string[];
  queryGroups?: { id?: string; name: string; queries: string[] }[];
};
export type ProfileDetail = Profile & { config: ProfileConfig };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super("API request failed");
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/v1/" + path, {
    ...init,
    credentials: "same-origin",
  });
  if (!response.ok) {
    const body =
      response.status === 403
        ? await response.json().catch(() => undefined)
        : undefined;
    throw new ApiError(
      response.status,
      typeof body?.code === "string" ? body.code : undefined,
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function messageFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "REPORT_EXTENSION_REQUIRED")
      return "Для доступа к отчётам подключите актуальное расширение.";
    if (error.status === 401) return "Проверьте email и пароль.";
    if (error.status === 429)
      return "Слишком много попыток. Попробуйте через 15 минут.";
    if (error.status === 400) return "Проверьте заполнение полей.";
    if (error.status === 409)
      return "Изменение конфликтует с текущими данными. Проверьте значения и обновите страницу.";
    if (error.status === 403 || error.status === 404)
      return "Нет доступа к запрошенным данным.";
  }
  return "Не удалось связаться с сервером. Попробуйте ещё раз.";
}

export function write<T>(
  path: string,
  method: "POST" | "PATCH" | "PUT",
  body?: unknown,
) {
  return api<T>(path, {
    method,
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
