import { createAuth } from "@unisson/auth";
import { createDb } from "@unisson/db";

import { ENV, desktopOrigins } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db, desktopOrigins);
