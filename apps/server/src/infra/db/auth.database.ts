import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openAuthDatabase(path: string): DatabaseSync {
  if (path !== ":memory:")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ":memory:") chmodSync(path, 0o600);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS auth_roles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, description TEXT NOT NULL,
      reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE, display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0, locked INTEGER NOT NULL DEFAULT 0,
      last_login_at INTEGER NOT NULL, password_changed_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_user_roles (
      user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES auth_roles(id), PRIMARY KEY(user_id,role_id)
    );
    CREATE TABLE IF NOT EXISTS auth_password_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL, absolute_expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id);
    INSERT OR IGNORE INTO auth_roles(id,name,description,reserved) VALUES
      ('administrator','administrator','Account and permission administration',1),
      ('user','user','Standard account',1);
  `);
  return db;
}
