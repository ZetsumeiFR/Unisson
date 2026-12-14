import { createAuthClient } from "better-auth/react";

import { ENV } from "../env";
import { getServerUrl } from "./server-url";

export const authClient = createAuthClient({
  baseURL: new URL("/api/auth", getServerUrl(ENV.VITE_SERVER_URL)).toString(),
});
