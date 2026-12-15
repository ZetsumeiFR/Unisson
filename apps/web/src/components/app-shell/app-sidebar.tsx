import { Link, useRouterState } from "@tanstack/react-router";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@unisson/ui/components/sidebar";
import {
  LayoutDashboardIcon,
  Link2Icon,
  RadioIcon,
  SettingsIcon,
} from "lucide-react";

/** The kit's own labels for these controls are English. */
export const SIDEBAR_TOGGLE_LABEL = "Afficher ou masquer la barre latérale";

interface NavItem {
  readonly href: string;
  readonly icon: typeof LayoutDashboardIcon;
  readonly label: string;
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    href: "/dashboard",
    icon: LayoutDashboardIcon,
    label: "Tableau de bord",
  },
  {
    href: "/reglages",
    icon: SettingsIcon,
    label: "Réglages",
  },
  {
    href: "/appairage",
    icon: Link2Icon,
    label: "Appairage",
  },
] as const;

const isRouteActive = (pathname: string, href: string): boolean =>
  pathname === href || pathname.startsWith(`${href}/`);

export const AppSidebar = () => {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  // The mobile sheet hides tooltips without unmounting them, and a mounted
  // tooltip takes the first Escape, so closing the sheet would need two.
  const { isMobile } = useSidebar();

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              render={<Link to="/" />}
              size="sm"
              tooltip={isMobile ? undefined : "Unisson"}
            >
              <RadioIcon aria-hidden="true" />
              <span className="truncate font-semibold tracking-tight">
                Unisson
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Navigation</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {NAV_ITEMS.map((item) => {
                const active = isRouteActive(pathname, item.href);
                const Icon = item.icon;
                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      aria-current={active ? "page" : undefined}
                      isActive={active}
                      render={<Link to={item.href} />}
                      size="sm"
                      tooltip={isMobile ? undefined : item.label}
                    >
                      <Icon aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarRail
        aria-label={SIDEBAR_TOGGLE_LABEL}
        title={SIDEBAR_TOGGLE_LABEL}
      />
    </Sidebar>
  );
};
