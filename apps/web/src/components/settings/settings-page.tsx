import { getRouteApi } from "@tanstack/react-router";
import { useSidebar } from "@unisson/ui/components/sidebar";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@unisson/ui/components/tabs";
import { cn } from "@unisson/ui/lib/utils";
import type { ComponentType } from "react";
import { useCallback, useEffect } from "react";

import { DangerSection } from "./danger-section";
import { DevicesSection } from "./devices-section";
import { ProfileSection } from "./profile-section";
import type { SectionId } from "./sections";
import { SECTIONS } from "./sections";
import { ServicesSection } from "./services-section";

const route = getRouteApi("/_auth/reglages");

const tabId = (section: SectionId) => `settings-tab-${section}`;

const PANELS: Record<SectionId, ComponentType> = {
  appareils: DevicesSection,
  profil: ProfileSection,
  services: ServicesSection,
  "zone-sensible": DangerSection,
};

/**
 * The settings: a rail of sections and the one that is open. The open section
 * is not stored: the URL names it, so each one can be linked to.
 */
export const SettingsPage = () => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // The shell already follows the viewport: the rail lies flat when it does.
  const { isMobile } = useSidebar();
  // Spotify sends the browser back here without naming a section.
  const returned = search.linked ?? search.linkError;
  const active = search.section ?? (returned ? "services" : "profil");
  // Lying flat, the rail scrolls sideways: the open section's tab stays in view.
  useEffect(() => {
    if (isMobile) {
      document
        .querySelector(`#${tabId(active)}`)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [active, isMobile]);
  const handleChange = useCallback(
    (value: unknown) => {
      const section = SECTIONS.find(({ id }) => id === value);
      if (section) {
        navigate({ search: { section: section.id } });
      }
    },
    [navigate]
  );

  return (
    <div className="mx-auto w-full max-w-5xl wrap-anywhere">
      <Tabs
        className="w-full gap-5 lg:gap-8"
        onValueChange={handleChange}
        orientation={isMobile ? "horizontal" : "vertical"}
        value={active}
      >
        <div className={cn("min-w-0", isMobile ? "w-full" : "w-44 shrink-0")}>
          <div
            className={isMobile ? "-mx-1 overflow-x-auto px-1 pb-1" : undefined}
          >
            <TabsList
              aria-label="Sections des réglages"
              className={cn(
                "h-auto gap-1 bg-transparent p-0",
                isMobile
                  ? "w-max min-w-max justify-start"
                  : "w-full flex-col items-stretch"
              )}
            >
              {SECTIONS.map(({ icon: Icon, id, label }) => (
                <TabsTrigger
                  className="data-active:bg-muted dark:data-active:bg-muted/50 w-full justify-start gap-3 px-3 py-1.5"
                  id={tabId(id)}
                  key={id}
                  value={id}
                >
                  <Icon aria-hidden="true" />
                  <span className="truncate">{label}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        </div>
        <div className="min-w-0 flex-1">
          {SECTIONS.map(({ id }) => {
            const Panel = PANELS[id];
            return (
              <TabsContent key={id} value={id}>
                <Panel />
              </TabsContent>
            );
          })}
        </div>
      </Tabs>
    </div>
  );
};
