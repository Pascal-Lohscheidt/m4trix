import type { ReactNode, Ref } from 'react';
import { cx } from '../../lib/viewer';

/** Edge-to-edge workbench pane with a compact header bar and its own scroll area. */
export function GlassCard({
  title,
  actions,
  className,
  bodyRef,
  children,
}: {
  title: ReactNode;
  actions?: ReactNode;
  className?: string;
  bodyRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}): ReactNode {
  return (
    <section
      className={cx(
        'flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--surface-rail)]',
        className,
      )}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-muted)] bg-[var(--surface-panel)] px-4">
        <h2 className="text-[13px] font-semibold tracking-tight text-zinc-200">{title}</h2>
        {actions}
      </div>
      <div ref={bodyRef} className="relative min-h-0 flex-1 overflow-auto p-3">
        {children}
      </div>
    </section>
  );
}
