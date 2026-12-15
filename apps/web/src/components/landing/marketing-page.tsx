import { Link } from "@tanstack/react-router";
import type * as React from "react";

import { ModeToggle } from "@/components/mode-toggle";

import { LandingNavbar } from "./landing-navbar";

export interface MarketingPageProps {
  readonly children: React.ReactNode;
}

/** Public shell shared by the landing page and the privacy page. */
export const MarketingPage = ({ children }: MarketingPageProps) => (
  <div className="row-span-full flex min-h-svh min-w-0 flex-col">
    <LandingNavbar />
    <main className="flex min-w-0 flex-1 flex-col">{children}</main>
    <footer className="border-border border-t px-4 py-4 sm:px-6">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4">
        <nav
          aria-label="Pied de page"
          className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm"
        >
          <span className="font-semibold tracking-tight">Unisson</span>
          <Link
            activeProps={{ "aria-current": "page" }}
            className="text-muted-foreground hover:text-foreground underline-offset-4 transition-colors hover:underline"
            to="/confidentialite"
          >
            Confidentialité
          </Link>
        </nav>
        <ModeToggle />
      </div>
    </footer>
  </div>
);
