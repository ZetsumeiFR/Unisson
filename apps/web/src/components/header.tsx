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

/** Public pages that render their own navbar (`components/landing`, sign-in). */
const OWN_HEADER_PATHNAMES: readonly string[] = [
  "/",
  "/confidentialite",
  "/login",
];

const isShellPathname = (pathname: string): boolean => {
  for (const prefix of AUTH_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
};

// The sign-in page puts this link over a photo, where the default ring fades.
export const BrandLink = () => (
  <Link
    className="focus-visible:outline-foreground flex min-w-0 items-center gap-2 py-1 text-sm font-semibold tracking-tight outline-offset-2 focus-visible:outline-2"
    to="/"
  >
    <RadioIcon aria-hidden="true" className="size-4 shrink-0" />
    <span className="truncate">Unisson</span>
  </Link>
);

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
    isShellPathname(pathname) || OWN_HEADER_PATHNAMES.includes(pathname);

  if (!inShell && hasOwnHeader) {
    return null;
  }

  return (
    <header className="bg-background flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b px-4 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        {leading ? (
          <>
            {leading}
            <Separator className="my-auto h-4" orientation="vertical" />
          </>
        ) : null}
        {title ? (
          <h1 className="text-sm font-semibold tracking-tight wrap-anywhere">
            {title}
          </h1>
        ) : (
          <BrandLink />
        )}
      </div>
      <div className="ms-auto flex items-center gap-2">
        <UserMenu />
        <ModeToggle />
      </div>
    </header>
  );
};

export default Header;
