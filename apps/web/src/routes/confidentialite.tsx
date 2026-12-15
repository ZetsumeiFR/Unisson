import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { MarketingPage } from "@/components/landing/marketing-page";

interface ExternalLinkProps {
  readonly children: ReactNode;
  readonly href: string;
}

const ExternalLink = ({ children, href }: ExternalLinkProps) => (
  <a
    className="text-foreground underline underline-offset-4"
    href={href}
    rel="noopener noreferrer"
    target="_blank"
  >
    {children}
  </a>
);

interface PrivacySectionProps {
  readonly children: ReactNode;
  readonly title: string;
}

const PrivacySection = ({ children, title }: PrivacySectionProps) => (
  <section className="flex flex-col gap-3">
    <h2 className="text-foreground text-xl font-semibold tracking-tight">
      {title}
    </h2>
    {children}
  </section>
);

const PrivacyRoute = () => (
  <MarketingPage>
    <article className="text-muted-foreground mx-auto flex w-full max-w-2xl flex-col gap-10 px-4 py-12 text-sm leading-relaxed sm:px-6 sm:py-16">
      <header className="flex flex-col gap-3">
        <h1 className="text-foreground text-3xl font-semibold tracking-tight sm:text-4xl">
          Confidentialité
        </h1>
        <p className="text-base">
          Ce qu'Unisson enregistre, ce qui reste sur ton appareil, et les règles
          des services de musique qui s'appliquent.
        </p>
      </header>

      <PrivacySection title="Données stockées">
        <p>
          Unisson enregistre sur son serveur ce qu'il faut pour fonctionner :
        </p>
        <ul className="flex list-disc flex-col gap-2 pl-5">
          <li>
            <span className="text-foreground font-medium">Ton compte</span> :
            ton nom, ton adresse email et ton mot de passe, conservé sous forme
            hachée.
          </li>
          <li>
            <span className="text-foreground font-medium">Tes liaisons</span> :
            les services de musique que tu as liés à ton compte et l'état de
            chaque liaison.
          </li>
          <li>
            <span className="text-foreground font-medium">La file</span> : les
            jams que tu crées ou rejoins, leurs participants et les titres
            ajoutés à la file d'attente.
          </li>
        </ul>
      </PrivacySection>

      <PrivacySection title="Tokens d'accès">
        <p>
          Les tokens Spotify, nécessaires pour piloter la lecture depuis le
          serveur, y sont stockés chiffrés.
        </p>
        <p>
          Le user token Apple Music reste dans ton navigateur et le token
          YTMDesktop reste sur ton ordinateur : ni l'un ni l'autre n'est envoyé
          au serveur d'Unisson.
        </p>
      </PrivacySection>

      <PrivacySection title="Audio">
        <p>
          Aucun audio ne transite par Unisson. Chaque participant écoute
          directement depuis son service, sur son propre compte.
        </p>
      </PrivacySection>

      <PrivacySection title="Services tiers">
        <p>
          Unisson utilise les services d'API YouTube. En liant YouTube Music, tu
          acceptes les{" "}
          <ExternalLink href="https://www.youtube.com/t/terms">
            conditions d'utilisation de YouTube
          </ExternalLink>{" "}
          et les{" "}
          <ExternalLink href="https://policies.google.com/privacy">
            règles de confidentialité de Google
          </ExternalLink>
          .
        </p>
        <p>
          L'usage de Spotify suit la{" "}
          <ExternalLink href="https://developer.spotify.com/policy">
            politique développeur de Spotify
          </ExternalLink>
          .
        </p>
      </PrivacySection>
    </article>
  </MarketingPage>
);

export const Route = createFileRoute("/confidentialite")({
  component: PrivacyRoute,
  head: () => ({
    meta: [{ title: "Confidentialité - Unisson" }],
  }),
});
