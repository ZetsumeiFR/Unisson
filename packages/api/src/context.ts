import type { Session } from "@unisson/auth";
import type { Database } from "@unisson/db";

export type Context = {
  session: Session | null;
  db: Database;
};
