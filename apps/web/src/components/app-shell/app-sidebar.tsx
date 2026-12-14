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
} from "@unisson/ui/components/sidebar";
import {
  LayoutDashboardIcon,
  Link2Icon,
  RadioIcon,
  SettingsIcon,
} from "lucide-react";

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

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              render={<Link to="/" />}
              size="sm"
              tooltip="Unisson"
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
                      tooltip={item.label}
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
      <SidebarRail />
    </Sidebar>
  );
};
