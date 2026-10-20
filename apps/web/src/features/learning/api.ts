const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export async function learningRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && !["GET", "HEAD"].includes(init.method.toUpperCase())) {
    headers.set("Content-Type", "application/json");
    headers.set("X-Requested-With", "ai-tutor");
  }
  const response = await fetch(`${BASE}${path}`, { ...init, headers, credentials: "same-origin", cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message ?? `请求失败（${response.status}）`);
  return body as T;
}
