import { ENV } from "../env";
import { getServerUrl } from "./server-url";

const INVITE_PREFIX = "/j/";

export const invitePath = (code: string): string => `${INVITE_PREFIX}${code}`;

export const isInvitePath = (pathname: string): boolean =>
  pathname.startsWith(INVITE_PREFIX);

export const inviteUrl = (code: string): string =>
  new URL(invitePath(code), getServerUrl(ENV.VITE_SERVER_URL)).toString();
