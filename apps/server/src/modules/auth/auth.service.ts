import { randomUUID } from "node:crypto";
import type {
  AuthCredentials,
  AuthSession,
  AuthUser,
  AuthUserPage,
  ChangePassword,
  CreateAccount,
  RegisterAccount,
  SaveRole,
  UpdateAccount,
} from "@ai-tutor/shared";
import { AppError } from "../../http/errors";
import { openAuthDatabase } from "../../infra/db/auth.database";
import {
  AuthRepository,
  type SessionRow,
  type UserRow,
} from "./auth.repository";
import {
  ABSOLUTE_AGE,
  DAY,
  PASSWORD_AGE,
  SESSION_AGE,
  assertStrongPassword,
  hashPassword,
  hashPasswordSync,
  signToken,
  verifyPassword,
  verifyToken,
} from "./auth.security";

export interface AuthOptions {
  databasePath: string;
  jwtSecret: string;
  adminUsername?: string;
  adminPassword?: string;
  now?: () => number;
}
export interface IssuedSession {
  token: string;
  session: AuthSession;
}

export function createAuthService(options: AuthOptions): AuthService {
  return new AuthService(options);
}

export class AuthService {
  private readonly repo: AuthRepository;
  private readonly now: () => number;
  private readonly dummyHash: string;
  private readonly jwtSecret: string;
  constructor(options: AuthOptions) {
    if (options.jwtSecret.length < 32)
      throw new Error("AUTH_JWT_SECRET must contain at least 32 characters");
    if (!!options.adminUsername !== !!options.adminPassword)
      throw new Error(
        "AUTH_ADMIN_USERNAME and AUTH_ADMIN_PASSWORD must be supplied together",
      );
    this.now = options.now ?? Date.now;
    this.jwtSecret = options.jwtSecret;
    this.repo = new AuthRepository(openAuthDatabase(options.databasePath));
    try {
      this.repo.transaction(() => {
        const count = this.repo.db
          .prepare("SELECT count(*) AS total FROM auth_users")
          .get()!.total;
        if (count === 0) {
          if (!options.adminUsername || !options.adminPassword)
            throw new Error(
              "An empty auth database requires AUTH_ADMIN_USERNAME and AUTH_ADMIN_PASSWORD",
            );
          this.validUsername(options.adminUsername);
          assertStrongPassword(options.adminPassword);
          this.insertUser(
            {
              username: options.adminUsername,
              displayName: options.adminUsername,
              password: options.adminPassword,
              roleIds: ["administrator"],
            },
            hashPasswordSync(options.adminPassword),
          );
        }
      });
      this.dummyHash = hashPasswordSync(randomUUID());
    } catch (error) {
      this.repo.db.close();
      throw error;
    }
  }
  // Shared infrastructure handle; feature repositories own their own tables.
  get database() {
    return this.repo.db;
  }
  close(): void {
    this.repo.db.close();
  }

  private validUsername(username: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{2,63}$/.test(username))
      throw new AppError(
        400,
        "INVALID_REQUEST",
        "用户名须为3至64位字母、数字或_.@-，并以字母或数字开头",
      );
  }
  private user(id: string): UserRow {
    const user = this.repo.user(id);
    if (!user) throw new AppError(404, "USER_NOT_FOUND", "账户不存在");
    return user;
  }
  private available(user: UserRow): void {
    if (user.disabled)
      throw new AppError(403, "ACCOUNT_DISABLED", "账户已停用");
    if (user.locked || this.now() - user.last_login_at >= PASSWORD_AGE) {
      this.repo.db
        .prepare("UPDATE auth_users SET locked=1 WHERE id=?")
        .run(user.id);
      this.repo.revoke(user.id);
      throw new AppError(423, "ACCOUNT_LOCKED", "账户已锁定，请联系管理员解锁");
    }
    if (this.now() - user.password_changed_at >= PASSWORD_AGE)
      throw new AppError(
        403,
        "PASSWORD_EXPIRED",
        "密码已过期，请联系管理员重置",
      );
  }
  private publicUser(user: UserRow): AuthUser {
    return {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      roles: this.repo.roles(user.id),
      disabled: !!user.disabled,
      failureCount: user.failure_count,
      lastLoginAt: new Date(user.last_login_at).toISOString(),
      passwordChangedAt: new Date(user.password_changed_at).toISOString(),
      passwordExpiresAt: new Date(
        user.password_changed_at + PASSWORD_AGE,
      ).toISOString(),
      passwordExpiring:
        user.password_changed_at + PASSWORD_AGE - this.now() <= 15 * DAY,
      createdAt: new Date(user.created_at).toISOString(),
    };
  }
  private roleIds(ids: string[]): void {
    if (
      ids.length === 0 ||
      ids.length > 100 ||
      new Set(ids).size !== ids.length ||
      ids.some(
        (id) =>
          !this.repo.db.prepare("SELECT 1 FROM auth_roles WHERE id=?").get(id),
      )
    ) {
      throw new AppError(400, "INVALID_ROLES", "请选择有效且不重复的角色");
    }
  }
  private insertUser(input: CreateAccount, hash: string): UserRow {
    this.validUsername(input.username);
    if (this.repo.username(input.username))
      throw new AppError(409, "USERNAME_TAKEN", "用户名已存在");
    this.roleIds(input.roleIds);
    const id = randomUUID();
    const now = this.now();
    this.repo.db
      .prepare(
        "INSERT INTO auth_users(id,username,display_name,password_hash,last_login_at,password_changed_at,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(id, input.username, input.displayName, hash, now, now, now);
    this.repo.setRoles(id, input.roleIds);
    return this.user(id);
  }
  private issue(
    user: UserRow,
    absolute = this.now() + ABSOLUTE_AGE,
  ): IssuedSession {
    const id = randomUUID();
    const expires = Math.min(this.now() + SESSION_AGE, absolute);
    this.repo.db
      .prepare(
        "INSERT INTO auth_sessions(id,user_id,expires_at,absolute_expires_at) VALUES (?,?,?,?)",
      )
      .run(id, user.id, expires, absolute);
    return {
      token: signToken(
        { sid: id, sub: user.id, exp: Math.floor(expires / 1000) },
        this.jwtSecret,
      ),
      session: {
        user: this.publicUser(user),
        expiresAt: new Date(expires).toISOString(),
      },
    };
  }
  async register(input: RegisterAccount): Promise<IssuedSession> {
    this.validUsername(input.username);
    assertStrongPassword(input.password);
    const hash = await hashPassword(input.password);
    return this.repo.transaction(() =>
      this.issue(this.insertUser({ ...input, roleIds: ["user"] }, hash)),
    );
  }
  private recordFailure(id: string): void {
    this.repo.transaction(() => {
      const persisted = this.repo.db
        .prepare(
          "UPDATE auth_users SET failure_count=failure_count+1,locked=CASE WHEN failure_count+1>=5 THEN 1 ELSE locked END WHERE id=? RETURNING locked",
        )
        .get(id);
      if (persisted?.locked) this.repo.revoke(id);
    });
  }
  async login(input: AuthCredentials): Promise<IssuedSession> {
    const original = this.repo.username(input.username);
    const valid = await verifyPassword(
      input.password,
      original?.password_hash ?? this.dummyHash,
    );
    const user = original && this.repo.user(original.id);
    if (!original || !user)
      throw new AppError(401, "INVALID_CREDENTIALS", "用户名或密码不正确");
    this.available(user);
    if (!valid || user.password_hash !== original.password_hash) {
      this.recordFailure(user.id);
      throw new AppError(401, "INVALID_CREDENTIALS", "用户名或密码不正确");
    }
    return this.repo.transaction(() => {
      this.repo.db
        .prepare(
          "UPDATE auth_users SET failure_count=0,last_login_at=? WHERE id=?",
        )
        .run(this.now(), user.id);
      return this.issue(this.user(user.id));
    });
  }
  authenticate(token: string | undefined): {
    session: AuthSession;
    persisted: SessionRow;
  } {
    const claims = verifyToken(token, this.jwtSecret, this.now());
    const session = this.repo.session(claims.sid);
    if (
      !session ||
      session.user_id !== claims.sub ||
      session.revoked ||
      session.expires_at <= this.now() ||
      session.absolute_expires_at <= this.now()
    )
      throw new AppError(401, "UNAUTHENTICATED", "登录已失效，请重新登录");
    const user = this.repo.user(session.user_id);
    if (!user) throw new AppError(401, "UNAUTHENTICATED", "请先登录");
    this.available(user);
    return {
      session: {
        user: this.publicUser(user),
        expiresAt: new Date(session.expires_at).toISOString(),
      },
      persisted: session,
    };
  }
  refresh(token: string | undefined): IssuedSession {
    this.authenticate(token);
    return this.repo.transaction(() => {
      const { persisted } = this.authenticate(token);
      this.repo.db
        .prepare("UPDATE auth_sessions SET revoked=1 WHERE id=?")
        .run(persisted.id);
      return this.issue(
        this.user(persisted.user_id),
        persisted.absolute_expires_at,
      );
    });
  }
  logout(token: string | undefined): void {
    const { persisted } = this.authenticate(token);
    this.repo.db
      .prepare("UPDATE auth_sessions SET revoked=1 WHERE id=?")
      .run(persisted.id);
  }
  private async replacement(user: UserRow, password: string): Promise<string> {
    assertStrongPassword(password);
    const history = this.repo.db
      .prepare(
        "SELECT password_hash FROM auth_password_history WHERE user_id=? ORDER BY id DESC LIMIT 3",
      )
      .all(user.id);
    for (const hash of [
      user.password_hash,
      ...history.map((row) => String(row.password_hash)),
    ]) {
      if (await verifyPassword(password, hash))
        throw new AppError(
          400,
          "PASSWORD_REUSED",
          "不能重复使用当前或最近三次密码",
        );
    }
    return hashPassword(password);
  }
  private savePassword(user: UserRow, hash: string): void {
    this.repo.db
      .prepare(
        "INSERT INTO auth_password_history(user_id,password_hash) VALUES (?,?)",
      )
      .run(user.id, user.password_hash);
    this.repo.db
      .prepare(
        "DELETE FROM auth_password_history WHERE user_id=? AND id NOT IN (SELECT id FROM auth_password_history WHERE user_id=? ORDER BY id DESC LIMIT 3)",
      )
      .run(user.id, user.id);
    this.repo.db
      .prepare(
        "UPDATE auth_users SET password_hash=?,password_changed_at=?,last_login_at=?,failure_count=0,locked=0 WHERE id=?",
      )
      .run(hash, this.now(), this.now(), user.id);
    this.repo.revoke(user.id);
  }
  async changePassword(
    token: string | undefined,
    input: ChangePassword,
  ): Promise<void> {
    const authenticated = this.authenticate(token);
    const user = this.user(authenticated.session.user.id);
    if (!(await verifyPassword(input.currentPassword, user.password_hash))) {
      this.recordFailure(user.id);
      throw new AppError(401, "INVALID_CREDENTIALS", "当前密码不正确");
    }
    const hash = await this.replacement(user, input.newPassword);
    this.repo.transaction(() => {
      this.authenticate(token);
      if (this.user(user.id).password_hash !== user.password_hash)
        throw new AppError(409, "ACCOUNT_CHANGED", "账户已更新，请重试");
      this.savePassword(user, hash);
    });
  }
  requireAdmin(id: string): void {
    const user = this.user(id);
    this.available(user);
    if (!this.repo.isAdmin(id))
      throw new AppError(403, "FORBIDDEN", "需要管理员权限");
  }
  listUsers(
    actor: string,
    q: string,
    page: number,
    pageSize: number,
  ): AuthUserPage {
    this.requireAdmin(actor);
    const search = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const where =
      "WHERE username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'";
    const total = Number(
      this.repo.db
        .prepare(`SELECT count(*) AS total FROM auth_users ${where}`)
        .get(search, search)!.total,
    );
    const rows = this.repo.db
      .prepare(
        `SELECT * FROM auth_users ${where} ORDER BY created_at,id LIMIT ? OFFSET ?`,
      )
      .all(
        search,
        search,
        pageSize,
        (page - 1) * pageSize,
      ) as unknown as UserRow[];
    return {
      items: rows.map((user) => this.publicUser(user)),
      total,
      page,
      pageSize,
    };
  }
  async createUser(
    token: string | undefined,
    input: CreateAccount,
  ): Promise<AuthUser> {
    const actor = this.authenticate(token).session.user.id;
    this.requireAdmin(actor);
    this.validUsername(input.username);
    assertStrongPassword(input.password);
    const hash = await hashPassword(input.password);
    return this.repo.transaction(() => {
      const current = this.authenticate(token).session.user.id;
      this.requireAdmin(current);
      return this.publicUser(this.insertUser(input, hash));
    });
  }
  private protectAdmin(
    actor: string,
    user: UserRow,
    losingAccess: boolean,
  ): void {
    if (!losingAccess) return;
    if (actor === user.id)
      throw new AppError(
        409,
        "ADMIN_PROTECTED",
        "不能删除或撤销自己的管理员权限",
      );
    if (!this.repo.isAdmin(user.id)) return;
    const other = this.repo.db
      .prepare(
        `SELECT 1 FROM auth_users u JOIN auth_user_roles ur ON ur.user_id=u.id JOIN auth_roles r ON r.id=ur.role_id
      WHERE r.name='administrator' AND u.id<>? AND u.disabled=0 AND u.locked=0 AND u.last_login_at>? AND u.password_changed_at>? LIMIT 1`,
      )
      .get(user.id, this.now() - PASSWORD_AGE, this.now() - PASSWORD_AGE);
    if (!other)
      throw new AppError(409, "ADMIN_PROTECTED", "必须保留至少一个可用管理员");
  }
  updateUser(actor: string, id: string, input: UpdateAccount): AuthUser {
    return this.repo.transaction(() => {
      this.requireAdmin(actor);
      const user = this.user(id);
      this.roleIds(input.roleIds);
      this.protectAdmin(
        actor,
        user,
        input.disabled || !input.roleIds.includes("administrator"),
      );
      const changed =
        user.disabled !== Number(input.disabled) ||
        JSON.stringify(
          this.repo
            .roles(id)
            .map((role) => role.id)
            .sort(),
        ) !== JSON.stringify([...input.roleIds].sort());
      this.repo.db
        .prepare("UPDATE auth_users SET display_name=?,disabled=? WHERE id=?")
        .run(input.displayName, Number(input.disabled), id);
      this.repo.setRoles(id, input.roleIds);
      if (changed) this.repo.revoke(id);
      return this.publicUser(this.user(id));
    });
  }
  deleteUser(actor: string, id: string): void {
    this.repo.transaction(() => {
      this.requireAdmin(actor);
      const user = this.user(id);
      this.protectAdmin(actor, user, true);
      this.repo.db.prepare("DELETE FROM auth_users WHERE id=?").run(id);
    });
  }
  async resetPassword(
    token: string | undefined,
    id: string,
    password: string,
  ): Promise<void> {
    const actor = this.authenticate(token).session.user.id;
    this.requireAdmin(actor);
    const user = this.user(id);
    const hash = await this.replacement(user, password);
    this.repo.transaction(() => {
      this.requireAdmin(this.authenticate(token).session.user.id);
      if (this.user(id).password_hash !== user.password_hash)
        throw new AppError(409, "ACCOUNT_CHANGED", "账户已更新，请重试");
      this.savePassword(user, hash);
    });
  }
  unlock(actor: string, id: string): AuthUser {
    this.requireAdmin(actor);
    this.user(id);
    this.repo.db
      .prepare(
        "UPDATE auth_users SET locked=0,failure_count=0,last_login_at=? WHERE id=?",
      )
      .run(this.now(), id);
    return this.publicUser(this.user(id));
  }
  listRoles(actor: string) {
    this.requireAdmin(actor);
    return this.repo.roles();
  }
  saveRole(actor: string, input: SaveRole, id?: string) {
    return this.repo.transaction(() => {
      this.requireAdmin(actor);
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(input.name))
        throw new AppError(
          400,
          "INVALID_REQUEST",
          "角色名称须为小写字母、数字、_或-",
        );
      if (id) {
        const role = this.repo.db
          .prepare("SELECT * FROM auth_roles WHERE id=?")
          .get(id);
        if (!role) throw new AppError(404, "ROLE_NOT_FOUND", "角色不存在");
        if (role.reserved)
          throw new AppError(409, "RESERVED_ROLE", "系统角色不能修改或删除");
      }
      const duplicate = this.repo.db
        .prepare("SELECT id FROM auth_roles WHERE name=? COLLATE NOCASE")
        .get(input.name);
      if (duplicate && duplicate.id !== id)
        throw new AppError(409, "ROLE_EXISTS", "角色名称已存在");
      const roleId = id ?? randomUUID();
      if (id)
        this.repo.db
          .prepare("UPDATE auth_roles SET name=?,description=? WHERE id=?")
          .run(input.name, input.description, id);
      else
        this.repo.db
          .prepare("INSERT INTO auth_roles(id,name,description) VALUES (?,?,?)")
          .run(roleId, input.name, input.description);
      return { id: roleId, ...input };
    });
  }
  deleteRole(actor: string, id: string): void {
    this.repo.transaction(() => {
      this.requireAdmin(actor);
      const role = this.repo.db
        .prepare("SELECT * FROM auth_roles WHERE id=?")
        .get(id);
      if (!role) throw new AppError(404, "ROLE_NOT_FOUND", "角色不存在");
      if (role.reserved)
        throw new AppError(409, "RESERVED_ROLE", "系统角色不能修改或删除");
      if (
        this.repo.db
          .prepare("SELECT 1 FROM auth_user_roles WHERE role_id=? LIMIT 1")
          .get(id)
      )
        throw new AppError(409, "ROLE_IN_USE", "角色仍有账户使用");
      this.repo.db.prepare("DELETE FROM auth_roles WHERE id=?").run(id);
    });
  }
}
