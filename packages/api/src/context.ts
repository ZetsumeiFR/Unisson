import type { Session } from "@unisson/auth";
import type { Database } from "@unisson/db";

export interface Context {
  db: Database;
  session: Session | null;
}
