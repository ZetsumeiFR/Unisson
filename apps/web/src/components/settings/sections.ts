import type { LucideIcon } from "lucide-react";
import {
  LaptopIcon,
  Music2Icon,
  Trash2Icon,
  UserRoundIcon,
} from "lucide-react";

/** The settings rail, in order. An id is also the `section` of the URL. */
export const SECTIONS = [
  { icon: UserRoundIcon, id: "profil", label: "Profil" },
  { icon: Music2Icon, id: "services", label: "Services" },
  { icon: LaptopIcon, id: "appareils", label: "Appareils" },
  { icon: Trash2Icon, id: "zone-sensible", label: "Zone sensible" },
] as const satisfies readonly {
  icon: LucideIcon;
  id: string;
  label: string;
}[];

export type SectionId = (typeof SECTIONS)[number]["id"];
