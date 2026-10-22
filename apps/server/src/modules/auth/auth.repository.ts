import type { DatabaseSync } from "node:sqlite";
import type { AuthRole } from "@ai-tutor/shared";

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  disabled: number;
  failure_count: number;
  locked: number;
  last_login_at: number;
  password_changed_at: number;
  created_at: number;
}
export interface SessionRow {
  id: string;
  user_id: string;
  expires_at: number;
  absolute_expires_at: number;
  revoked: number;
}

export class AuthRepository {
  constructor(readonly db: DatabaseSync) {}

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  user(id: string): UserRow | undefined {
    return this.db
      .prepare("SELECT * FROM auth_users WHERE id=?")
      .get(id) as unknown as UserRow | undefined;
  }
  username(name: string): UserRow | undefined {
    return this.db
      .prepare("SELECT * FROM auth_users WHERE username=? COLLATE NOCASE")
      .get(name) as unknown as UserRow | undefined;
  }
  roles(id?: string): AuthRole[] {
    return (id === undefined
      ? this.db
          .prepare("SELECT id,name,description FROM auth_roles ORDER BY name")
          .all()
      : this.db
          .prepare(
            "SELECT r.id,r.name,r.description FROM auth_roles r JOIN auth_user_roles ur ON ur.role_id=r.id WHERE ur.user_id=? ORDER BY r.name",
          )
          .all(id)) as unknown as AuthRole[];
  }
  revoke(id: string): void {
    this.db
      .prepare("UPDATE auth_sessions SET revoked=1 WHERE user_id=?")
      .run(id);
  }
  setRoles(id: string, roleIds: string[]): void {
    this.db.prepare("DELETE FROM auth_user_roles WHERE user_id=?").run(id);
    const statement = this.db.prepare(
      "INSERT INTO auth_user_roles(user_id,role_id) VALUES (?,?)",
    );
    for (const role of roleIds) statement.run(id, role);
  }
  session(id: string): SessionRow | undefined {
    return this.db
      .prepare("SELECT * FROM auth_sessions WHERE id=?")
      .get(id) as unknown as SessionRow | undefined;
  }
  isAdmin(id: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM auth_user_roles ur JOIN auth_roles r ON r.id=ur.role_id WHERE ur.user_id=? AND r.name='administrator'",
      )
      .get(id);
  }
}
