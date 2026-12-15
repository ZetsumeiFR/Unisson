import type { ProviderId } from "@/components/app-shell/provider-logo";

/**
 * The music services, keyed as `config.get` and `providers.status` key them.
 * `connectLabel` names the action that links the service.
 */
export const SERVICES = [
  {
    connectLabel: "Connecter Spotify",
    id: "spotify",
    logo: "spotify",
    name: "Spotify",
    requirement: "Spotify Premium requis",
  },
  {
    connectLabel: "Connecter Apple Music",
    id: "apple",
    logo: "apple_music",
    name: "Apple Music",
    requirement: "Abonnement Apple Music requis",
  },
  {
    connectLabel: "Appairer l'agent",
    id: "youtube",
    logo: "youtube_music",
    name: "YouTube Music",
    requirement: "Premium et agent Windows requis",
  },
] as const satisfies readonly {
  connectLabel: string;
  id: string;
  logo: ProviderId;
  name: string;
  requirement: string;
}[];

export type Service = (typeof SERVICES)[number];
export type ServiceId = Service["id"];
