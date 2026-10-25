import { API_PREFIX, type AuthCredentials, type AuthRole, type AuthSession, type AuthUser, type AuthUserPage, type ChangePassword, type CreateAccount, type RegisterAccount, type SaveRole, type UpdateAccount } from "@ai-tutor/shared";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export class AuthApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = "AuthApiError";
  }
}

const messages: Record<string, string> = {
  PASSWORD_EXPIRED: "密码已过期，请联系管理员重置密码后登录。",
  ACCOUNT_LOCKED: "账户已锁定，请联系管理员解锁。",
  ACCOUNT_DISABLED: "账户已停用，请联系管理员。",
};

export async function request<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${API_PREFIX}${path}`, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: method === "GET" ? undefined : { "Content-Type": "application/json", "X-Requested-With": "ai-tutor" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("网络连接失败，请检查网络后重试。");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const code: string = result?.error?.code ?? "REQUEST_FAILED";
    throw new AuthApiError(messages[code] ?? result?.error?.message ?? `请求失败（${response.status}），请稍后重试。`, response.status, code);
  }
  return result as T;
}

export const authApi = {
  me: (signal?: AbortSignal) => request<AuthSession>("/auth/me", "GET", undefined, signal),
  login: (body: AuthCredentials) => request<AuthSession>("/auth/login", "POST", body),
  register: (body: RegisterAccount) => request<AuthSession>("/auth/register", "POST", body),
  refresh: () => request<AuthSession>("/auth/refresh", "POST"),
  logout: () => request<{ ok: true }>("/auth/logout", "POST"),
  password: (body: ChangePassword) => request<{ ok: true }>("/auth/password", "POST", body),
  users: (q: string, page: number, signal?: AbortSignal) => request<AuthUserPage>(`/admin/users?${new URLSearchParams({ q, page: String(page), pageSize: "20" })}`, "GET", undefined, signal),
  createUser: (body: CreateAccount) => request<AuthUser>("/admin/users", "POST", body),
  updateUser: (id: string, body: UpdateAccount) => request<AuthUser>(`/admin/users/${encodeURIComponent(id)}`, "PATCH", body),
  deleteUser: (id: string) => request<{ ok: true }>(`/admin/users/${encodeURIComponent(id)}`, "DELETE"),
  resetPassword: (id: string, password: string) => request<{ ok: true }>(`/admin/users/${encodeURIComponent(id)}/reset-password`, "POST", { password }),
  unlock: (id: string) => request<AuthUser>(`/admin/users/${encodeURIComponent(id)}/unlock`, "POST"),
  roles: (signal?: AbortSignal) => request<AuthRole[]>("/admin/roles", "GET", undefined, signal),
  createRole: (body: SaveRole) => request<AuthRole>("/admin/roles", "POST", body),
  updateRole: (id: string, body: SaveRole) => request<AuthRole>(`/admin/roles/${encodeURIComponent(id)}`, "PATCH", body),
  deleteRole: (id: string) => request<{ ok: true }>(`/admin/roles/${encodeURIComponent(id)}`, "DELETE"),
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请重试。";
}
