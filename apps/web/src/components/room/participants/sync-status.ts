import { providerMessages } from "@unisson/api/providers/messages";
import type { Member } from "@unisson/sync/protocol";

import type { BadgeProps } from "@/components/reui/badge";

interface SyncState {
  readonly label: string;
  readonly variant: NonNullable<BadgeProps["variant"]>;
}

/**
 * How each state of a member's sync reads, and the tone of its badge: in
 * step, getting there, held up by something the member can act on, off on
 * their own track, or with nothing to play.
 */
export const SYNC_STATES: Record<Member["sync"], SyncState> = {
  blocked: { label: "Bloqué", variant: "warning-light" },
  buffering: { label: "Chargement", variant: "info-light" },
  diverged: { label: "Désynchronisé", variant: "destructive-light" },
  inactive: { label: "Inactif", variant: "secondary" },
  needsDevice: { label: "Appareil requis", variant: "warning-light" },
  needsGesture: { label: "Action requise", variant: "warning-light" },
  settling: { label: "Ajustement", variant: "info-light" },
  synced: { label: "Synchronisé", variant: "success-light" },
  syncing: { label: "Synchronisation", variant: "info-light" },
  unavailable: { label: "Indisponible", variant: "secondary" },
  waitingTail: { label: "Attend la suite", variant: "info-light" },
};

/** Why the server cannot keep a member in step, in words for that member. */
export const SYNC_REASONS: Record<NonNullable<Member["syncReason"]>, string> = {
  SPOTIFY_NOT_ALLOWLISTED: providerMessages.SPOTIFY_NOT_ALLOWLISTED,
  SPOTIFY_PREMIUM_REQUIRED: providerMessages.SPOTIFY_PREMIUM_REQUIRED,
  SPOTIFY_TOKEN_INVALID: providerMessages.SPOTIFY_TOKEN_INVALID,
  YOUTUBE_QUOTA_EXHAUSTED:
    "Le quota YouTube du jour est atteint : YouTube Music reprendra demain.",
};
