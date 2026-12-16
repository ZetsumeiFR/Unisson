import type { Queue, QueueEntry } from "./queue-data";
import { QueueRow } from "./queue-row";

export const ROWS = "flex flex-col gap-0.5";

export interface CurrentRowProps {
  readonly entry: QueueEntry;
  /** Among rows that carry a grip, keeps the cover in their column. */
  readonly indented?: boolean;
  readonly listening: boolean;
}

/** The track being played: it heads the list and can be neither moved nor removed. */
export const CurrentRow = ({
  entry,
  indented = false,
  listening,
}: CurrentRowProps) => (
  <li aria-current="true">
    <QueueRow
      entry={entry}
      leading={
        indented ? (
          <span aria-hidden="true" className="size-7 shrink-0" />
        ) : null
      }
      listening={listening}
      playing
    />
  </li>
);

export interface ReadOnlyQueueProps {
  readonly listening: boolean;
  readonly queue: Queue;
}

/** The queue as every member but the host sees it. */
export const ReadOnlyQueue = ({ listening, queue }: ReadOnlyQueueProps) => (
  <ul className={ROWS}>
    {queue.current ? (
      <CurrentRow entry={queue.current} listening={listening} />
    ) : null}
    {queue.upcoming.map((entry) => (
      <li key={entry.id}>
        <QueueRow entry={entry} listening={listening} />
      </li>
    ))}
  </ul>
);
