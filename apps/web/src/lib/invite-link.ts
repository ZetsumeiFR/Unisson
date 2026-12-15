import { ENV } from "../env";
import { getServerUrl } from "./server-url";

const INVITE_PREFIX = "/j/";

/** Where an invitation opens: the landing page and the QR code use the same path. */
export const invitePath = (code: string): string => `${INVITE_PREFIX}${code}`;

/** Whether a pathname is an invitation, the page to come back to once signed in. */
export const isInvitePath = (pathname: string): boolean =>
  pathname.startsWith(INVITE_PREFIX);

/** The link a member shares, on the configured public origin of Unisson. */
export const inviteUrl = (code: string): string =>
  new URL(invitePath(code), getServerUrl(ENV.VITE_SERVER_URL)).toString();
