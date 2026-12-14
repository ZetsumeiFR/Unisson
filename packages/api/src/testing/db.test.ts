import { afterAll, beforeAll, expect, test } from "bun:test";
import { jam } from "@unisson/db/schema/unisson";
import { sql } from "drizzle-orm";

import { closeTestDb, createTestDb, truncateAll } from "./db";

let db: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  db = await createTestDb();
  await truncateAll(db);
});

afterAll(async () => {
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
