import { Card } from "@unisson/ui/components/card";

import { LandingActions } from "./landing-actions";
import { LandingSection } from "./landing-section";

export const LandingCta = () => (
  <LandingSection labelledBy="cta-title">
    <Card className="relative isolate w-full overflow-hidden p-0">
      {/* Dot grid backdrop */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 -z-10 hidden w-1/2 bg-[size:18px_18px] bg-[radial-gradient(circle_at_1px_1px,_var(--color-border)_1px,_transparent_0)] [mask-image:radial-gradient(ellipse_at_center,black,transparent_75%)] opacity-60 md:block"
      />
      <div className="flex flex-col justify-center gap-8 p-8 sm:p-10 md:p-12 lg:p-14">
        <div className="flex flex-col gap-4">
          <h2
            className="text-foreground text-2xl font-semibold tracking-tight text-balance sm:text-3xl"
            id="cta-title"
          >
            Prêts pour le premier morceau ?
          </h2>
          <p className="text-muted-foreground max-w-md text-base">
            Ouvre un jam et envoie le lien : tes amis te rejoignent en quelques
            clics, chacun avec son service.
          </p>
        </div>
        <LandingActions />
      </div>
    </Card>
  </LandingSection>
);
