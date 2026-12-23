import type { ObjectStore } from "../../src/infra/storage/object-store";
import { PGlite } from "@electric-sql/pglite";
import type { TestContext } from "node:test";
import { pgliteDatabase, type Database } from "../../src/infra/db/database";
import { migrate } from "../../src/infra/db/migrations";
import { ConversationRepository } from "../../src/modules/tutoring/conversation.repository";

/** A syntactically valid URL for configuration tests; nothing connects to it. */
export const TEST_DATABASE_URL = "postgres://test:test@127.0.0.1:5432/test";
/** Storage settings every valid configuration needs; never contacted by unit tests. */
export const TEST_STORAGE_ENV = {
  DATABASE_URL: TEST_DATABASE_URL,
  S3_ENDPOINT: "http://127.0.0.1:9000",
  S3_BUCKET: "ai-tutor-test",
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "test",
};

// Migrate one in-process Postgres once per test process, then clone it per test.
let template: Promise<Blob> | undefined;
function migratedTemplate(): Promise<Blob> {
  template ??= (async () => {
    const instance = await PGlite.create();
    await migrate(pgliteDatabase(instance));
    const dump = await instance.dumpDataDir("none");
    await instance.close();
    return dump;
  })();
  return template;
}

/** Reproduce a row hidden by a previous release for compatibility tests. */
export async function seedLegacyHidden(db: Database, id: string) {
  await db.run("UPDATE agent_conversations SET deleted_at=1 WHERE id=$1", [id]);
}

export interface TestDatabase extends Database {
  /** Run before the database closes, latest first (e.g. stop executions). */
  onClose(cleanup: () => unknown): void;
}

/**
 * A fresh, migrated PostgreSQL database. With a test context it closes after the
 * test, once every `onClose` cleanup has finished; `close()` is idempotent.
 */
export async function testDatabase(t?: TestContext): Promise<TestDatabase> {
  const instance = await PGlite.create({
    loadDataDir: await migratedTemplate(),
  });
  const db = pgliteDatabase(instance);
  const cleanups: (() => unknown)[] = [];
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
      await db.close();
    })());
  t?.after(close);
  return { ...db, close, onClose: (cleanup) => void cleanups.push(cleanup) };
}

/** A migrated database with an initialized conversation repository. */
export async function testRepository(
  t: TestContext,
  options: { images?: ObjectStore } = {},
) {
  const db = await testDatabase(t);
  const conversations = await new ConversationRepository(
    db,
    options.images,
  ).init();
  db.onClose(() => conversations.executions.shutdown());
  return { db, conversations };
}

/**
 * Make inserts into `table` that match the `when` condition fail, as SQLite's
 * RAISE(ABORT) did. Returns a function that removes the trigger.
 */
export async function rejectInserts(
  db: Database,
  table: string,
  when: string,
  message = "synthetic failure",
): Promise<() => Promise<void>> {
  const name = `reject_${table}_${Math.random().toString(36).slice(2, 8)}`;
  await db.run(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION '${message.replace(/'/g, "''")}'; END $$`,
  );
  await db.run(
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW
     WHEN (${when}) EXECUTE FUNCTION ${name}()`,
  );
  return async () => {
    await db.run(`DROP TRIGGER ${name} ON ${table}`);
  };
}
