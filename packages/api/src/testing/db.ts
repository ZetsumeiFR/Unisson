import { fileURLToPath } from "node:url";
import type { Database } from "@unisson/db";

import { createDb } from "@unisson/db";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";

import { ENV } from "../env";

const TEST_SUFFIX = "_test";
const MAINTENANCE_DATABASE = "postgres";
const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("../../../db/src/migrations", import.meta.url)
);

const describeTarget = (url: URL) =>
  `${url.hostname}:${url.port || "5432"}${url.pathname}`;

const describeCause = (cause: unknown) => {
  const code = (cause as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return code;
  }
  return cause instanceof Error ? cause.message : String(cause);
};

/** Derives the test database URL from DATABASE_URL by suffixing its name with _test. */
export const getTestDatabaseUrl = (databaseUrl: string = ENV.DATABASE_URL) => {
  const url = new URL(databaseUrl);
  const name = url.pathname.slice(1);
  if (!name.endsWith(TEST_SUFFIX)) {
    url.pathname = `/${name}${TEST_SUFFIX}`;
  }
  return url.toString();
};

export const ensureDatabaseExists = async (testUrl: URL) => {
  const name = decodeURIComponent(testUrl.pathname.slice(1));
  const adminUrl = new URL(testUrl);
  adminUrl.pathname = `/${MAINTENANCE_DATABASE}`;
  const admin = new Client({ connectionString: adminUrl.toString() });
  try {
    await admin.connect();
  } catch (cause) {
    throw new Error(
      `Cannot connect to Postgres at ${describeTarget(adminUrl)} (${describeCause(cause)}). Is the database running (bun run db:start)?`,
      { cause }
    );
  }
  try {
    const { rowCount } = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name]
    );
    if (!rowCount) {
      await admin.query(`CREATE DATABASE "${name.replaceAll('"', '""')}"`);
    }
  } finally {
    await admin.end();
  }
};

/** Creates the test database if missing, applies migrations, returns a client on it. */
export const createTestDb = async (): Promise<Database> => {
  const testUrl = getTestDatabaseUrl();
  await ensureDatabaseExists(new URL(testUrl));
  const db = createDb({ DATABASE_URL: testUrl });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return db;
};

const assertTestDatabase = async (db: Database) => {
  const { rows } = await db.execute<{ name: string }>(
    sql`SELECT current_database() AS name`
  );
  const name = rows[0]?.name;
  if (!name?.endsWith(TEST_SUFFIX)) {
    throw new Error(
      `Refusing to truncate database "${name}": only databases whose name ends with "${TEST_SUFFIX}" can be truncated.`
    );
  }
};

/**
 * Empties every table of the public schema (domain + auth), resetting identities.
 * Throws before any TRUNCATE unless the handle points at a "_test" database.
 */
export const truncateAll = async (db: Database) => {
  await assertTestDatabase(db);
  await db.execute(sql`
    DO $$
    DECLARE tables text;
    BEGIN
      SELECT string_agg(format('%I.%I', schemaname, tablename), ', ')
        INTO tables FROM pg_tables WHERE schemaname = 'public';
      IF tables IS NOT NULL THEN
        EXECUTE 'TRUNCATE ' || tables || ' RESTART IDENTITY CASCADE';
      END IF;
    END $$;
  `);
};

export const closeTestDb = async (db: Database) => {
  await db.$client.end();
};
