import { type ReactNode, useRef } from 'react';
import { useSlidingIndicator } from '../../lib/motion';
import { cx } from '../../lib/viewer';

export type SegmentedItem<K extends string> = {
  key: K;
  label: ReactNode;
  ariaLabel?: string;
  title?: string;
};

/** Workbench segmented control with a crisp elevated sliding indicator. */
export function Segmented<K extends string>({
  items,
  value,
  onChange,
  legend,
  size = 'sm',
  className,
}: {
  items: SegmentedItem<K>[];
  value: K | null;
  onChange: (key: K) => void;
  legend: string;
  size?: 'sm' | 'md';
  className?: string;
}): ReactNode {
  const host = useRef<HTMLFieldSetElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  useSlidingIndicator(host, pill, value);

  return (
    <fieldset
      ref={host}
      className={cx('glass-well relative m-0 inline-flex rounded-md border-0 p-0.5', className)}
    >
      <legend className="sr-only">{legend}</legend>
      <span
        ref={pill}
        aria-hidden="true"
        className="pointer-events-none absolute top-0 left-0 rounded-[4px] bg-[var(--surface-segment-active)] opacity-0 shadow-[var(--shadow-segment)] ring-1 ring-[var(--border-subtle)] ring-inset"
      />
      {items.map((item) => {
        const selected = item.key === value;
        return (
          <button
            key={item.key}
            type="button"
            data-active={selected}
            aria-pressed={selected}
            aria-label={item.ariaLabel}
            title={item.title}
            onClick={() => onChange(item.key)}
            className={cx(
              'relative z-10 inline-flex items-center gap-1.5 rounded-[4px] font-medium whitespace-nowrap transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-400/70',
              size === 'sm' ? 'h-6 px-2.5 text-xs' : 'h-7 px-2.5 text-xs',
              selected ? 'text-zinc-50' : 'text-zinc-400 hover:text-zinc-200',
            )}
          >
            {item.label}
          </button>
        );
      })}
    </fieldset>
  );
}
