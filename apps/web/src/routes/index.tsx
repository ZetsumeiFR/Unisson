import { createFileRoute } from "@tanstack/react-router";

import { LandingCta } from "@/components/landing/landing-cta";
import { LandingFaq } from "@/components/landing/landing-faq";
import { LandingHero } from "@/components/landing/landing-hero";
import { LandingHowItWorks } from "@/components/landing/landing-how-it-works";
import { LandingProviders } from "@/components/landing/landing-providers";
import { MarketingPage } from "@/components/landing/marketing-page";

const LandingRoute = () => (
  <MarketingPage>
    <LandingHero />
    <LandingHowItWorks />
    <LandingProviders />
    <LandingFaq />
    <LandingCta />
  </MarketingPage>
);

export const Route = createFileRoute("/")({
  component: LandingRoute,
});
