import { deviceAuthorizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

import { ENV } from "../env";
import { getServerUrl } from "./server-url";

export const authClient = createAuthClient({
  plugins: [deviceAuthorizationClient()],
  baseURL: new URL("/api/auth", getServerUrl(ENV.VITE_SERVER_URL)).toString(),
});
