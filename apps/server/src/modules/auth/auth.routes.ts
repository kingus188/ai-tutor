import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { AppError, parseJsonBody } from "../../http/errors";
import type { AuthService, IssuedSession } from "./auth.service";
import type { Context } from "hono";

const COOKIE = "ai_tutor_session";
const username = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/);
const password = z.string().min(1).max(128);
const displayName = z.string().trim().min(1).max(100);
const credentials = z.object({ username, password }).strict();
const register = z.object({ username, password, displayName }).strict();
const createUser = register
  .extend({ roleIds: z.array(z.string().min(1).max(100)).min(1).max(100) })
  .strict();
const updateUser = z
  .object({
    displayName,
    disabled: z.boolean(),
    roleIds: z.array(z.string().min(1).max(100)).min(1).max(100),
  })
  .strict();
const role = z
  .object({
    name: z.string().min(1).max(64),
    description: z.string().trim().max(500),
  })
  .strict();
const empty = z.object({}).strict();

function protectedRouter(): Hono {
  const router = new Hono();
  router.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      if (c.req.header("X-Requested-With") !== "ai-tutor")
        throw new AppError(403, "CSRF_REJECTED", "请求未通过安全验证");
      if (c.req.header("Sec-Fetch-Site") === "cross-site")
        throw new AppError(403, "CSRF_REJECTED", "拒绝跨站请求");
      if (
        !/^application\/json(?:\s*;|$)/i.test(
          c.req.header("Content-Type") ?? "",
        )
      )
        throw new AppError(415, "JSON_REQUIRED", "请发送JSON请求");
    }
    await next();
  });
  return router;
}
function sessionResponse(
  c: Context,
  issued: IssuedSession,
  secure: boolean,
): Response {
  setCookie(c, COOKIE, issued.token, {
    httpOnly: true,
    secure,
    sameSite: "Strict",
    path: "/",
    expires: new Date(issued.session.expiresAt),
  });
  return c.json(issued.session);
}

export function authRoutes(
  auth: AuthService,
  options: { cookieSecure?: boolean } = {},
): Hono {
  const router = protectedRouter();
  const secure = options.cookieSecure ?? false;
  router.post("/login", async (c) =>
    sessionResponse(
      c,
      await auth.login(await parseJsonBody(c, credentials)),
      secure,
    ),
  );
  router.post("/register", async (c) =>
    sessionResponse(
      c,
      await auth.register(await parseJsonBody(c, register)),
      secure,
    ),
  );
  router.get("/me", (c) =>
    c.json(auth.authenticate(getCookie(c, COOKIE)).session),
  );
  router.post("/refresh", async (c) => {
    await parseJsonBody(c, empty);
    return sessionResponse(c, auth.refresh(getCookie(c, COOKIE)), secure);
  });
  router.post("/logout", async (c) => {
    await parseJsonBody(c, empty);
    auth.logout(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, {
      path: "/",
      secure,
      httpOnly: true,
      sameSite: "Strict",
    });
    return c.json({ ok: true });
  });
  router.post("/password", async (c) => {
    const input = await parseJsonBody(
      c,
      z.object({ currentPassword: password, newPassword: password }).strict(),
    );
    await auth.changePassword(getCookie(c, COOKIE), input);
    deleteCookie(c, COOKIE, {
      path: "/",
      secure,
      httpOnly: true,
      sameSite: "Strict",
    });
    return c.json({ ok: true });
  });
  return router;
}

// Shared request protection for cookie-authenticated API modules.
export function authenticatedRouter(auth: AuthService | undefined): Hono {
  const router = new Hono();
  router.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    sessionUser(auth, c);
    await next();
  });
  router.route("/", protectedRouter());
  return router;
}

// 供挂在 adminRoutes 下的其他管理接口读取当前管理员，例如写审计记录
export function sessionUser(auth: AuthService | undefined, c: Context) {
  if (!auth) throw new AppError(401, "UNAUTHENTICATED", "请先登录");
  return auth.authenticate(getCookie(c, COOKIE)).session.user;
}

export function adminRoutes(
  auth: AuthService,
  options: {
    beforeDeleteUser?: (userId: string) => void;
    // 其他模块的管理接口，挂在同一套管理员校验和 CSRF 防护之后
    routes?: Record<string, Hono>;
  } = {},
): Hono {
  const router = protectedRouter();
  router.use("*", async (c, next) => {
    const { session } = auth.authenticate(getCookie(c, COOKIE));
    auth.requireAdmin(session.user.id);
    await next();
  });
  for (const [path, routes] of Object.entries(options.routes ?? {}))
    router.route(path, routes);
  const actor = (c: Context) =>
    auth.authenticate(getCookie(c, COOKIE)).session.user.id;
  router.get("/users", (c) => {
    const parsed = z
      .object({
        q: z.string().max(100).default(""),
        page: z.coerce.number().int().min(1).max(1000000).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(20),
      })
      .safeParse(c.req.query());
    if (!parsed.success)
      throw new AppError(400, "INVALID_REQUEST", "分页或查询参数不正确");
    return c.json(
      auth.listUsers(
        actor(c),
        parsed.data.q,
        parsed.data.page,
        parsed.data.pageSize,
      ),
    );
  });
  router.post("/users", async (c) =>
    c.json(
      await auth.createUser(
        getCookie(c, COOKIE),
        await parseJsonBody(c, createUser),
      ),
    ),
  );
  router.patch("/users/:id", async (c) =>
    c.json(
      auth.updateUser(
        actor(c),
        c.req.param("id"),
        await parseJsonBody(c, updateUser),
      ),
    ),
  );
  router.delete("/users/:id", async (c) => {
    await parseJsonBody(c, empty);
    const actorId = actor(c);
    auth.requireAdmin(actorId);
    options.beforeDeleteUser?.(c.req.param("id"));
    auth.deleteUser(actorId, c.req.param("id"));
    return c.json({ ok: true });
  });
  router.post("/users/:id/reset-password", async (c) => {
    const input = await parseJsonBody(c, z.object({ password }).strict());
    await auth.resetPassword(
      getCookie(c, COOKIE),
      c.req.param("id"),
      input.password,
    );
    return c.json({ ok: true });
  });
  router.post("/users/:id/unlock", async (c) => {
    await parseJsonBody(c, empty);
    return c.json(auth.unlock(actor(c), c.req.param("id")));
  });
  router.get("/roles", (c) => c.json(auth.listRoles(actor(c))));
  router.post("/roles", async (c) =>
    c.json(auth.saveRole(actor(c), await parseJsonBody(c, role))),
  );
  router.patch("/roles/:id", async (c) =>
    c.json(
      auth.saveRole(actor(c), await parseJsonBody(c, role), c.req.param("id")),
    ),
  );
  router.delete("/roles/:id", async (c) => {
    await parseJsonBody(c, empty);
    auth.deleteRole(actor(c), c.req.param("id"));
    return c.json({ ok: true });
  });
  return router;
}
