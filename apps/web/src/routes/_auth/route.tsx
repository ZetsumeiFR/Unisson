import {
  createFileRoute,
  Outlet,
  redirect,
  useRouter,
} from "@tanstack/react-router";
import { useCallback, useState } from "react";

import { AppShell } from "@/components/app-shell/app-shell";
import { LoadFailure } from "@/components/jams/load-failure";
import { authClient } from "@/lib/auth-client";

const AuthLayout = () => (
  <AppShell>
    <Outlet />
  </AppShell>
);

const LOOKUP_FAILED = "The session could not be read";

const readSession = async () => {
  try {
    return await authClient.getSession();
  } catch (error) {
    throw new Error(LOOKUP_FAILED, { cause: error });
  }
};

const SessionFailure = () => {
  const router = useRouter();
  const [retrying, setRetrying] = useState(false);
  const retry = useCallback(async () => {
    setRetrying(true);
    try {
      await router.invalidate();
    } finally {
      setRetrying(false);
    }
  }, [router]);

  return (
    <main className="col-span-full row-span-full mx-auto flex w-full max-w-lg flex-col justify-center p-4">
      <h1 className="sr-only">Session non vérifiée</h1>
      <LoadFailure onRetry={retry} retrying={retrying}>
        Ta session n'a pas pu être vérifiée. Tu es peut-être toujours connecté :
        réessaie dans un instant.
      </LoadFailure>
    </main>
  );
};

export const Route = createFileRoute("/_auth")({
  component: AuthLayout,
  errorComponent: SessionFailure,
  beforeLoad: async ({ location }) => {
    const session = await readSession();
    // A lookup that failed (429, network) says nothing about the session:
    // only an answer without a session sends the visitor to sign in.
    if (session.error) {
      throw new Error(LOOKUP_FAILED, { cause: session.error });
    }
    if (!session.data) {
      throw redirect({
        to: "/login",
        search:
          location.pathname === "/appairage" ? { redirect: location.href } : {},
      });
    }
    return { session };
  },
});
