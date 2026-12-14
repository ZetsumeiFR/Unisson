import { createAuth } from "@unisson/auth";
import { createDb } from "@unisson/db";

import { desktopOrigins, ENV } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db, desktopOrigins);
