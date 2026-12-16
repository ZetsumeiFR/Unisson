import type { MemberQueue } from "@unisson/sync/protocol";

/**
 * The jam's queue as its stream gives it to one member: each track as their
 * own service knows it.
 */
export type Queue = MemberQueue;
export type QueueEntry = Queue["upcoming"][number];

/**
 * A track with no match on the member's service comes with its canonical
 * title only: no other service's metadata reaches this member.
 */
export const entryTitle = ({ match }: QueueEntry): string =>
  match.unavailable ? match.canonicalTitle : match.title;

export const entryArtist = ({ match }: QueueEntry): string =>
  match.unavailable ? match.canonicalArtist : match.artist;
