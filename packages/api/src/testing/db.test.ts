import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb } from "@unisson/db";
import { jam } from "@unisson/db/schema/unisson";
import { sql } from "drizzle-orm";
import { Client } from "pg";

import {
  closeTestDb,
  createTestDb,
  getTestDatabaseUrl,
  truncateAll,
} from "./db";

let db: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  db = await createTestDb();
  await truncateAll(db);
});

afterAll(async () => {
  if (!db) {
    return;
  }
  await truncateAll(db);
  await closeTestDb(db);
});

test("uses the dedicated test database", async () => {
  const { rows } = await db.execute<{ name: string }>(
    sql`SELECT current_database() AS name`
  );
  expect(rows[0]?.name.endsWith("_test")).toBe(true);
});

test("inserts a jam then truncates it", async () => {
  await db
    .insert(jam)
    .values({ id: "jam-1", name: "Témoin", inviteCode: "ABC123" });
  expect(await db.select().from(jam)).toHaveLength(1);
  await truncateAll(db);
  expect(await db.select().from(jam)).toHaveLength(0);
});

test("refuses to truncate a database that is not a _test database", async () => {
  const probeUrl = new URL(getTestDatabaseUrl());
  const probeName = `unisson_guardprobe_${crypto.randomUUID().replaceAll("-", "")}`;
  probeUrl.pathname = `/${probeName}`;

  const adminUrl = new URL(probeUrl);
  adminUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: adminUrl.toString() });
  const seed = new Client({ connectionString: probeUrl.toString() });
  const probe = createDb({ DATABASE_URL: probeUrl.toString() });
  let created = false;
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    await admin.connect();
    const { rowCount } = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [probeName]
    );
    if (rowCount) {
      throw new Error(`Refusing to use existing probe database "${probeName}"`);
    }
    await admin.query(`CREATE DATABASE "${probeName}"`);
    created = true;
    await seed.connect();
    await seed.query("CREATE TABLE IF NOT EXISTS guard_witness (id int)");
    await seed.query("TRUNCATE guard_witness");
    await seed.query("INSERT INTO guard_witness VALUES (1)");

    await expect(truncateAll(probe)).rejects.toThrow(
      `Refusing to truncate database "${probeName}"`
    );
    const { rows } = await seed.query(
      "SELECT count(*)::int AS n FROM guard_witness"
    );
    expect(rows[0].n).toBe(1);
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  }
  const cleanupErrors: unknown[] = [];
  try {
    await probe.$client.end();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await seed.end();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    if (created) {
      await admin.query(
        `DROP DATABASE "${probeName.replaceAll('"', '""')}" WITH (FORCE)`
      );
    }
  } catch (error) {
    cleanupErrors.push(error);
  } finally {
    try {
      await admin.end();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length > 0) {
    if (hasPrimaryError) {
      throw new AggregateError(
        [primaryError, ...cleanupErrors],
        "Probe operation and cleanup failed",
        { cause: primaryError }
      );
    }
    if (cleanupErrors.length === 1) {
      throw cleanupErrors[0];
    }
    throw new AggregateError(cleanupErrors, "Probe cleanup failed");
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
});
