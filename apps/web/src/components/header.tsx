import { Link, useRouterState } from "@tanstack/react-router";
import { Separator } from "@unisson/ui/components/separator";
import { RadioIcon } from "lucide-react";

import { ModeToggle } from "./mode-toggle";
import UserMenu from "./user-menu";

const AUTH_PREFIXES = [
  "/dashboard",
  "/reglages",
  "/appairage",
  "/onboarding",
  "/jams",
] as const;

/** Public pages that render their own navbar (see `components/landing`). */
const MARKETING_PATHNAMES: readonly string[] = ["/", "/confidentialite"];

const isShellPathname = (pathname: string): boolean => {
  for (const prefix of AUTH_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
};

export interface HeaderProps {
  readonly inShell?: boolean;
  readonly leading?: React.ReactNode;
  readonly title?: string;
}

const Header = ({ inShell = false, leading, title }: HeaderProps) => {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });

  const hasOwnHeader =
    isShellPathname(pathname) || MARKETING_PATHNAMES.includes(pathname);

  if (!inShell && hasOwnHeader) {
    return null;
  }

  return (
    <header className="bg-background flex h-12 shrink-0 items-center justify-between border-b px-4">
      <div className="flex min-w-0 items-center gap-2">
        {leading ? (
          <>
            {leading}
            <Separator className="my-auto h-4" orientation="vertical" />
          </>
        ) : null}
        {title ? (
          <h1 className="truncate text-sm font-semibold tracking-tight">
            {title}
          </h1>
        ) : (
          <Link
            className="flex items-center gap-2 text-sm font-semibold tracking-tight"
            to="/"
          >
            <RadioIcon aria-hidden="true" className="size-4" />
            <span>Unisson</span>
          </Link>
        )}
      </div>
      <div className="flex items-center gap-2">
        <UserMenu />
        <ModeToggle />
      </div>
    </header>
  );
};

export default Header;
