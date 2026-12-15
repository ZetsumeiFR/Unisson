import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { z } from "zod";

import { AuthBackdrop } from "@/components/auth/auth-backdrop";
import { redirectTarget } from "@/components/auth/redirect-target";
import { SignInForm } from "@/components/auth/sign-in-form";
import { SignUpForm } from "@/components/auth/sign-up-form";
import { BrandLink } from "@/components/header";

export const Route = createFileRoute("/login")({
  component: RouteComponent,
  validateSearch: z.object({
    redirect: redirectTarget,
    // An invitation's "Créer un compte" opens the sign-up form directly.
    view: z.literal("signup").optional().catch(undefined),
  }),
});

function RouteComponent() {
  const { redirect, view } = Route.useSearch();
  const [showSignUp, setShowSignUp] = useState(view === "signup");
  const handleSwitchToSignIn = useCallback(() => setShowSignUp(false), []);
  const handleSwitchToSignUp = useCallback(() => setShowSignUp(true), []);

  return (
    <div className="relative row-span-full flex min-h-svh flex-col">
      <AuthBackdrop />

      <header className="relative flex w-full items-center justify-between px-6 py-5 sm:px-10">
        <BrandLink />
      </header>

      <main className="relative flex flex-1 items-center justify-center px-6 pb-12 sm:px-10">
        {showSignUp ? (
          <SignUpForm
            onSwitchToSignIn={handleSwitchToSignIn}
            redirect={redirect}
          />
        ) : (
          <SignInForm
            onSwitchToSignUp={handleSwitchToSignUp}
            redirect={redirect}
          />
        )}
      </main>
    </div>
  );
}
