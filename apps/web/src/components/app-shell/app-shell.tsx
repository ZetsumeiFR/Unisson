import { useRouterState } from "@tanstack/react-router";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@unisson/ui/components/sidebar";
import type * as React from "react";

import Header from "@/components/header";

import { AppSidebar, SIDEBAR_TOGGLE_LABEL } from "./app-sidebar";

const getShellTitle = (pathname: string): string => {
  if (pathname.startsWith("/reglages")) {
    return "Réglages";
  }
  if (pathname.startsWith("/appairage")) {
    return "Appairage";
  }
  if (pathname.startsWith("/onboarding")) {
    return "Configuration";
  }
  if (pathname.startsWith("/jams")) {
    return "Session";
  }
  return "Tableau de bord";
};

export interface AppShellProps {
  readonly children: React.ReactNode;
}

export const AppShell = ({ children }: AppShellProps) => {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const title = getShellTitle(pathname);

  return (
    <SidebarProvider className="col-span-full row-span-full">
      <AppSidebar />
      <SidebarInset className="min-w-0">
        <Header
          inShell
          leading={
            <SidebarTrigger aria-label={SIDEBAR_TOGGLE_LABEL} type="button" />
          }
          title={title}
        />
        <div className="flex min-h-0 flex-1 flex-col gap-6 p-4 md:p-6">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
};
