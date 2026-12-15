import { Card, CardHeader } from "@unisson/ui/components/card";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@unisson/ui/components/item";

import { IconTile } from "@/components/reui/icon-tile";

import { LandingSection } from "./landing-section";

interface HowItWorksStep {
  readonly description: string;
  readonly id: string;
  readonly title: string;
}

/** Rendered in order; the visible numeral is the index, so it never drifts. */
const HOW_IT_WORKS_STEPS: readonly HowItWorksStep[] = [
  {
    id: "cree",
    title: "Crée un jam",
    description:
      "Connecte-toi, lie ton service de musique et ouvre une session en lui donnant un nom.",
  },
  {
    id: "invite",
    title: "Invite tes amis",
    description:
      "Partage le lien ou le QR code. Chacun rejoint avec son propre service, ou en spectateur.",
  },
  {
    id: "ecoutez",
    title: "Écoutez ensemble",
    description:
      "Ajoutez des titres à la file : chaque morceau démarre au même moment chez tout le monde.",
  },
];

export const LandingHowItWorks = () => (
  <LandingSection id="comment-ca-marche" labelledBy="how-it-works-title">
    <Card className="[--card-spacing:--spacing(6)] gap-0 pb-0">
      <CardHeader className="gap-2 pb-(--card-spacing)">
        <h2
          className="text-2xl font-semibold tracking-tight sm:text-3xl"
          id="how-it-works-title"
        >
          Comment ça marche
        </h2>
        <p className="text-muted-foreground max-w-[40rem] text-base">
          Trois étapes entre l'idée d'écouter un album à plusieurs et le premier
          morceau.
        </p>
      </CardHeader>

      {/* A 1px gap over a border-colored sheet draws the hairlines between steps. */}
      <ol className="bg-border border-border grid grid-cols-1 gap-px border-t @4xl:grid-cols-3">
        {HOW_IT_WORKS_STEPS.map((step, index) => (
          <li className="bg-card min-w-0 p-3" key={step.id}>
            <Item className="border-0">
              <IconTile
                className="bg-primary/5 [--icon-tile-inset:--spacing(1)] self-start border-0"
                variant="frame"
              >
                <span aria-hidden="true" className="text-base font-medium">
                  {index + 1}
                </span>
              </IconTile>
              <ItemContent className="gap-px">
                <ItemTitle className="line-clamp-none text-sm leading-5">
                  {step.title}
                </ItemTitle>
                <ItemDescription className="line-clamp-none text-sm leading-5 text-pretty">
                  {step.description}
                </ItemDescription>
              </ItemContent>
            </Item>
          </li>
        ))}
      </ol>
    </Card>
  </LandingSection>
);
