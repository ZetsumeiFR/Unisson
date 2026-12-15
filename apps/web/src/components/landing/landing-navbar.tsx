import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import { Item, ItemMedia } from "@unisson/ui/components/item";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { RadioIcon } from "lucide-react";

import { authClient } from "@/lib/auth-client";

const NavbarActions = () => {
  const { data: session, isPending } = authClient.useSession();

  if (isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">Chargement de la session</span>
        <Skeleton className="h-8 w-40" />
      </div>
    );
  }

  if (session) {
    return (
      <Button nativeButton={false} render={<Link to="/dashboard" />}>
        Ouvrir mes jams
      </Button>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Button
        nativeButton={false}
        render={<Link to="/login" />}
        variant="ghost"
      >
        Se connecter
      </Button>
      <Button nativeButton={false} render={<Link to="/login" />}>
        Créer un jam
      </Button>
    </div>
  );
};

export const LandingNavbar = () => (
  <header className="border-border bg-background sticky top-0 z-20 flex h-12 w-full shrink-0 items-center justify-between gap-2 border-b px-4">
    <Link
      aria-label="Unisson, accueil"
      className="flex shrink-0 items-center gap-2"
      to="/"
    >
      <Item className="bg-primary text-primary-foreground flex size-7 items-center justify-center p-0">
        <ItemMedia className="size-auto" variant="icon">
          <RadioIcon aria-hidden="true" />
        </ItemMedia>
      </Item>
      <span className="text-sm font-semibold tracking-tight">Unisson</span>
    </Link>
    <NavbarActions />
  </header>
);
