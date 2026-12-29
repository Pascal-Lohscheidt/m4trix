import { ChatCircleText, Prohibit, XCircle } from '@phosphor-icons/react/dist/ssr';
import { Fragment } from 'react';
import { Caption, RunBar } from './parts';

const NOW = 330;
const START = 214;
const TOP = 62;
const ROW = 84;
const BAR = 26;

interface Row {
  mode: string;
  isDefault?: boolean;
  /** Where run 1 ends, and whether it was stopped there. */
  first: { to: number; cut?: boolean };
  /** Where run 2 begins and ends. */
  second?: { from: number; to: number };
  refused?: boolean;
  taken?: boolean;
  text: string;
}

const ROWS: Row[] = [
  {
    mode: 'queue',
    isDefault: true,
    first: { to: 450 },
    second: { from: 456, to: 620 },
    text: 'The second one waits for its turn',
  },
  {
    mode: 'interrupt',
    first: { to: NOW, cut: true },
    second: { from: 340, to: 504 },
    text: 'The first one is cancelled, the second begins',
  },
  {
    mode: 'steer',
    first: { to: 600 },
    taken: true,
    text: 'The agent at work reads it, in the same run',
  },
  {
    mode: 'reject',
    first: { to: 450 },
    refused: true,
    text: 'The second one gets an error',
  },
  {
    mode: 'parallel',
    first: { to: 450 },
    second: { from: NOW, to: 494 },
    text: 'Both at once, side by side',
  },
];

/** concepts/runs: one conversation, a second message, and the five answers to it. */
export function WhenBusy() {
  return (
    <>
      <div className="dv-now" style={{ left: NOW, top: 48, height: TOP + ROW * 5 - 60 }} />
      <Caption at={{ x: NOW, y: 30 }} strong>
        <span className="dv-inline">
          <ChatCircleText size={16} weight="fill" color="var(--dv-network-ink)" />a second message
          comes
        </span>
      </Caption>
      {ROWS.map((row, i) => {
        const y = TOP + i * ROW;
        const upper = y + 12;
        const lower = upper + BAR + 6;
        return (
          <Fragment key={row.mode}>
            {i > 0 ? (
              <div
                className="dv-rule"
                style={{ left: 32, top: y - 1, width: 856, height: 1, opacity: 0.45 }}
              />
            ) : null}
            <Caption at={{ x: 32, y: y + ROW / 2 - (row.isDefault ? 9 : 0) }} align="left" strong>
              '{row.mode}'
            </Caption>
            {row.isDefault ? (
              <Caption at={{ x: 32, y: y + ROW / 2 + 12 }} align="left">
                the default
              </Caption>
            ) : null}
            <RunBar
              run={1}
              box={{
                x: START,
                y: row.second || row.refused ? upper : y + ROW / 2 - BAR / 2,
                w: row.first.to - START,
                h: BAR,
              }}
              label="run 1"
              end={row.first.cut ? 'cut' : 'done'}
            />
            {row.first.cut ? (
              <span className="dv-mark" style={{ left: NOW, top: upper + BAR / 2 }}>
                <XCircle size={20} weight="fill" color="var(--dv-rose-ink)" />
              </span>
            ) : null}
            {row.second && row.second.from > NOW + 40 ? (
              <div
                className="dv-run-wait"
                style={{ left: NOW, top: lower + BAR / 2 - 1, width: row.second.from - NOW - 4 }}
              />
            ) : null}
            {row.second ? (
              <RunBar
                run={2}
                box={{
                  x: row.second.from,
                  y: lower,
                  w: row.second.to - row.second.from,
                  h: BAR,
                }}
                label="run 2"
              />
            ) : null}
            {row.taken ? (
              <>
                <span className="dv-mark" style={{ left: NOW, top: y + ROW / 2 }}>
                  <ChatCircleText size={24} weight="fill" color="var(--dv-event-a)" />
                </span>
                <Caption at={{ x: NOW + 20, y: y + ROW / 2 }} align="left" strong>
                  goes on with both messages
                </Caption>
              </>
            ) : null}
            {row.refused ? (
              <div className="dv-refused" style={{ left: NOW, top: lower, height: BAR }}>
                <Prohibit size={15} weight="bold" />
                ConversationBusyError
              </div>
            ) : null}
            <Caption at={{ x: 664, y: y + ROW / 2 }} align="left" width={228}>
              {row.text}
            </Caption>
          </Fragment>
        );
      })}
    </>
  );
}
