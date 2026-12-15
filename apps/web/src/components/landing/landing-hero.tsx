import { cn } from "@unisson/ui/lib/utils";
import {
  ArrowRightIcon,
  HeadphonesIcon,
  ListMusicIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { IconTile } from "@/components/reui/icon-tile";

import { LandingActions } from "./landing-actions";
import { LandingSection } from "./landing-section";

interface HeroFeature {
  readonly description: string;
  readonly href: string;
  readonly icon: ReactNode;
  readonly title: string;
}

const HERO_FEATURES: readonly HeroFeature[] = [
  {
    title: "Chacun son service",
    description:
      "Chaque invité écoute sur son propre compte, avec le service qu'il a déjà.",
    href: "#services",
    icon: <HeadphonesIcon aria-hidden="true" className="size-4" />,
  },
  {
    title: "Une file partagée",
    description:
      "Tous les participants ajoutent des titres à la même file d'attente.",
    href: "#comment-ca-marche",
    icon: <ListMusicIcon aria-hidden="true" className="size-4" />,
  },
  {
    title: "Aucun audio relayé",
    description:
      "Unisson synchronise la lecture ; le son vient directement de ton service.",
    href: "#faq",
    icon: <ShieldCheckIcon aria-hidden="true" className="size-4" />,
  },
];

export const LandingHero = () => (
  <LandingSection className="pt-8 sm:pt-12" labelledBy="hero-title">
    <div className="border-border w-full overflow-hidden border">
      {/* Content sits low in a tall frame, above the cells that share its hairlines. */}
      <div className="flex flex-col items-start gap-4 px-6 pt-16 pb-6 sm:pt-24 lg:pt-32">
        <h1
          className="text-foreground max-w-3xl text-3xl font-semibold tracking-tight text-balance sm:text-4xl lg:text-5xl lg:leading-[1.05]"
          id="hero-title"
        >
          Écoutez ensemble, chacun sur son service
        </h1>
        <p className="text-muted-foreground max-w-2xl text-base leading-6 text-pretty">
          Un lien d'invitation, et le même morceau démarre au même moment pour
          tout le monde, chacun sur son propre compte.
        </p>
        <div className="pt-2">
          <LandingActions withMotionIcon />
        </div>
      </div>

      {/* A 1px gap over a border-colored sheet draws the hairlines between cells. */}
      <div className="bg-border border-border grid grid-cols-1 gap-px border-t lg:grid-cols-3">
        {HERO_FEATURES.map((feature) => (
          <a
            className="group/feature bg-background hover:bg-muted focus-visible:border-ring focus-visible:ring-ring/50 flex items-start gap-2.5 p-6 transition-colors outline-none focus-visible:ring-[3px]"
            href={feature.href}
            key={feature.href}
          >
            <IconTile
              className={cn(
                "bg-muted dark:bg-muted transition-colors",
                "group-hover/feature:bg-background dark:group-hover/feature:bg-background"
              )}
              size="sm"
              variant="outline"
            >
              {feature.icon}
            </IconTile>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="text-foreground text-sm font-medium">
                {feature.title}
              </p>
              <p className="text-muted-foreground text-sm text-pretty">
                {feature.description}
              </p>
            </div>
            <ArrowRightIcon
              aria-hidden="true"
              className="text-muted-foreground size-4 shrink-0 self-center transition-transform group-hover/feature:translate-x-0.5 motion-reduce:transition-none"
            />
          </a>
        ))}
      </div>
    </div>
  </LandingSection>
);
