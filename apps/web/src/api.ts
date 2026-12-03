export type Account = { id: string; email: string; displayName: string };
export type Profile = { id: string; name: string; revision: number };
export type ProfileDetail = Profile & {
  config: {
    region?: string;
    interfaceLang?: string;
    resultLangs?: string | string[];
    profileGroup?: string;
    allowedDomains?: string[];
    excludedDomains?: string[];
    queries?: string[];
    queryGroups?: { id?: string; name: string; queries: string[] }[];
  };
};

export class ApiError extends Error {
  constructor(readonly status: number) {
    super("API request failed");
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/v1/" + path, {
    ...init,
    credentials: "same-origin",
  });
  if (!response.ok) throw new ApiError(response.status);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function messageFor(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Проверьте email и пароль.";
    if (error.status === 429)
      return "Слишком много попыток. Попробуйте через 15 минут.";
    if (error.status === 400) return "Проверьте заполнение полей.";
    if (error.status === 403 || error.status === 404)
      return "Нет доступа к запрошенным данным.";
  }
  return "Не удалось связаться с сервером. Попробуйте ещё раз.";
}
