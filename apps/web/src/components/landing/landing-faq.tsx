import { useQuery } from "@tanstack/react-query";
import { cn } from "@unisson/ui/lib/utils";

import { orpc } from "@/utils/orpc";

import { LandingSection } from "./landing-section";

interface FaqItem {
  readonly answer: string;
  readonly id: string;
  /** Shown only when this provider is enabled on the instance. */
  readonly provider?: "spotify" | "apple" | "youtube";
  readonly question: string;
}

const FAQ_ITEMS: readonly FaqItem[] = [
  {
    id: "premium",
    question: "Faut-il un abonnement Premium ?",
    answer:
      "Oui pour écouter : chaque service demande son abonnement payant. Sans service lié, tu peux quand même rejoindre un jam en spectateur et suivre la file d'attente.",
  },
  {
    id: "audio",
    question: "L'audio passe-t-il par Unisson ?",
    answer:
      "Non. Unisson synchronise seulement la lecture : chaque participant entend le son de son propre service, sur son propre compte.",
  },
  {
    id: "agent-youtube",
    provider: "youtube",
    question: "Pourquoi un agent pour YouTube Music ?",
    answer:
      "YouTube Music ne propose pas de commande de lecture à distance. Un petit agent Windows pilote l'application YTMDesktop sur ton ordinateur : tu l'appaires une fois, et les autres participants n'en ont pas besoin.",
  },
  {
    id: "comptes-spotify",
    provider: "spotify",
    question: "Combien de comptes Spotify ?",
    answer:
      "Cinq au maximum par instance : l'application Spotify d'Unisson est en mode Personal, et l'administrateur ajoute chaque compte à la main. Les autres participants utilisent un autre service ou rejoignent en spectateur.",
  },
];

export const LandingFaq = () => {
  const config = useQuery(orpc.config.get.queryOptions());
  const providers = config.data?.providers;
  const items = FAQ_ITEMS.filter(
    (item) => !item.provider || providers?.[item.provider]
  );

  return (
    <LandingSection id="faq" labelledBy="faq-title">
      <h2
        className="text-foreground mb-8 text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-3xl"
        id="faq-title"
      >
        Questions fréquentes
      </h2>

      {/* An open, separated two-column grid (no box). */}
      <div className="border-border/60 grid border-t md:grid-cols-2">
        {items.map((item, index) => (
          <div
            className={cn(
              "border-border/60 flex flex-col gap-2 border-b py-6 md:py-7",
              index % 2 === 0 ? "md:border-r md:pr-8" : "md:pl-8"
            )}
            key={item.id}
          >
            <h3 className="text-foreground text-base font-semibold">
              {item.question}
            </h3>
            <p className="text-muted-foreground max-w-prose text-sm leading-relaxed text-pretty">
              {item.answer}
            </p>
          </div>
        ))}
      </div>
    </LandingSection>
  );
};
