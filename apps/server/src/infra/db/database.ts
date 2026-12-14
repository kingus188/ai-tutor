import pg from "pg";
import { migrate } from "./migrations";

export type Row = Record<string, unknown>;

/** One SQL session: the pool outside a transaction, or the transaction's connection. */
export interface Queryable {
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /** Returns the number of affected rows. */
  run(sql: string, params?: unknown[]): Promise<number>;
}

export interface Database extends Queryable {
  /**
   * Run `fn` in one transaction. Transactions are serialized inside this process:
   * the service is single-instance, and this keeps the former single-writer
   * semantics for multi-statement checks. Never await network or model work
   * inside, and use `tx` (not the database) for every statement in the body.
   */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface Driver {
  execute(
    sql: string,
    params: unknown[],
  ): Promise<{ rows: Row[]; affected: number }>;
}

// PostgreSQL text cannot hold U+0000 (SQLite could). Chat input is normalized to U+FFFD
// by the request schema; model output or tool text that still carries one is too, here.
const storable = (params: unknown[]) =>
  params.map((value) =>
    typeof value === "string" && value.includes("\u0000")
      ? value.replaceAll("\u0000", "\uFFFD")
      : value,
  );

function session(driver: Driver): Queryable {
  const execute = (sql: string, params: unknown[]) =>
    driver.execute(sql, storable(params));
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await execute(sql, params)).rows as T[];
    },
    async one<T>(sql: string, params: unknown[] = []) {
      return (await execute(sql, params)).rows[0] as T | undefined;
    },
    async run(sql: string, params: unknown[] = []) {
      return (await execute(sql, params)).affected;
    },
  };
}

/** A FIFO async mutex; the holder runs alone until it settles. */
export class Serializer {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

// int8 holds millisecond timestamps, counters and identities, all within 2^53.
const INT8 = 20;

// Pool sizing and timeouts, with durations in milliseconds.
const MAX_POOL_CONNECTIONS = 10;
const CONNECTION_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 30_000;
const IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS = 60_000;
const parseInt8 = (value: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("int8 value exceeds 2^53");
  return n;
};

export async function openDatabase(url: string): Promise<Database> {
  if (!/^postgres(?:ql)?:\/\//.test(url))
    throw new Error("DATABASE_URL must be a postgres:// connection string");
  const pool = new pg.Pool({
    connectionString: url,
    max: MAX_POOL_CONNECTIONS,
    // A stalled connection or lock wait must fail, not hold the transaction queue.
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
    types: {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        oid === INT8
          ? parseInt8
          : pg.types.getTypeParser(
              oid,
              format,
            )) as typeof pg.types.getTypeParser,
    },
  });
  // An idle client's network error must not crash the process.
  pool.on("error", (error) => console.error("postgres: idle client", error));
  const run = (client: pg.Pool | pg.PoolClient): Driver => ({
    async execute(sql, params) {
      const result = await client.query(sql, params);
      return { rows: result.rows, affected: result.rowCount ?? 0 };
    },
  });
  const serializer = new Serializer();
  const database: Database = {
    ...session(run(pool)),
    transaction(fn) {
      return serializer.run(async () => {
        const client = await pool.connect();
        let broken = false;
        try {
          await client.query("BEGIN");
          const result = await fn(session(run(client)));
          await client.query("COMMIT");
          return result;
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {
            broken = true;
          }
          throw error;
        } finally {
          client.release(broken);
        }
      });
    },
    close: () => pool.end(),
  };
  await migrate(database);
  return database;
}

/** Wrap an in-process PGlite instance (tests and tools) in the same interface. */
export function pgliteDatabase(instance: {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; affectedRows?: number }>;
  transaction<T>(
    fn: (tx: {
      query(
        sql: string,
        params?: unknown[],
      ): Promise<{ rows: unknown[]; affectedRows?: number }>;
    }) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}): Database {
  const run = (client: {
    query(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: unknown[]; affectedRows?: number }>;
  }): Driver => ({
    async execute(sql, params) {
      const result = await client.query(sql, params);
      return { rows: result.rows as Row[], affected: result.affectedRows ?? 0 };
    },
  });
  const serializer = new Serializer();
  return {
    ...session(run(instance)),
    transaction: (fn) =>
      serializer.run(() => instance.transaction((tx) => fn(session(run(tx))))),
    close: () => instance.close(),
  };
}
