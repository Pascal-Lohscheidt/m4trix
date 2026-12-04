import { MagnifyingGlassIcon, SidebarSimpleIcon, XIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import type { ViewerMode } from '../lib/url-state';
import { cx } from '../lib/viewer';
import { Segmented } from './ui/Segmented';

export type LayoutFocus = 'run-tree' | 'detail';

type ToolbarProps = {
  mode: ViewerMode;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  query: string;
  onQueryChange: (query: string) => void;
  layoutFocus: LayoutFocus;
  onLayoutFocusChange: (focus: LayoutFocus) => void;
  activeProjectId?: string;
  filteredTraceCount?: number;
};

const MODE_LABELS: Record<ViewerMode, string> = {
  traces: 'traces',
  review: 'review',
  dataset: 'dataset',
};

export function Toolbar({
  mode,
  sidebarOpen,
  onToggleSidebar,
  query,
  onQueryChange,
  layoutFocus,
  onLayoutFocusChange,
  activeProjectId,
  filteredTraceCount,
}: ToolbarProps): ReactNode {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-3">
      {/* Left: optional sidebar toggle (traces only) + mode breadcrumb */}
      <div className="flex shrink-0 items-center gap-2">
        {mode === 'traces' && (
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-pressed={sidebarOpen}
            aria-label={sidebarOpen ? 'Collapse trace sidebar' : 'Expand trace sidebar'}
            title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
            className={cx(
              'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border transition-colors active:scale-[0.98]',
              sidebarOpen
                ? 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-200 hover:border-[var(--border-strong)] hover:text-zinc-50'
                : 'border-[var(--border-muted)] bg-transparent text-zinc-400 hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)] hover:text-zinc-100',
            )}
          >
            <SidebarSimpleIcon aria-hidden="true" weight="bold" className="h-4 w-4" />
          </button>
        )}

        <div className="flex items-center gap-1.5 pr-1 font-mono text-xs select-none">
          <span className="font-semibold tracking-tight text-zinc-100">m4trix</span>
          <span className="text-zinc-600">/</span>
          <span className="text-zinc-400">{MODE_LABELS[mode]}</span>
        </div>
      </div>

      {/* Center: search bar in traces & review, subtle project scope badge in dataset */}
      <div className="flex min-w-0 flex-1 justify-center">
        {mode !== 'dataset' ? (
          <label className="group flex h-8 w-full max-w-md items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-well)] px-2.5 transition-colors focus-within:border-indigo-500/60 focus-within:ring-1 focus-within:ring-indigo-500/40">
            <MagnifyingGlassIcon
              aria-hidden="true"
              weight="bold"
              className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-focus-within:text-indigo-400"
            />
            <span className="sr-only">
              {mode === 'review' ? 'Filter review queue' : 'Search traces'}
            </span>
            <input
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder={
                mode === 'review'
                  ? 'Filter review queue by trace name, id, project or env'
                  : 'Search traces by name, id, project or env'
              }
              className="h-full min-w-0 flex-1 bg-transparent text-xs text-zinc-100 outline-none placeholder:text-zinc-500"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => onQueryChange('')}
                className="inline-flex h-5 w-5 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-[var(--surface-active)] hover:text-zinc-100"
              >
                <XIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
              </button>
            )}
          </label>
        ) : (
          <div className="hidden items-center gap-2 rounded-md border border-[var(--border-muted)] bg-[var(--surface-well)] px-2.5 py-1 font-mono text-[11px] text-zinc-400 sm:inline-flex">
            <span className="text-zinc-500">project</span>
            <span className="text-zinc-200">{activeProjectId || '_default'}</span>
            {filteredTraceCount !== undefined && (
              <>
                <span aria-hidden="true" className="text-zinc-700">
                  ·
                </span>
                <span className="text-zinc-400 tabular-nums">
                  {filteredTraceCount} filtered {filteredTraceCount === 1 ? 'trace' : 'traces'}
                </span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Right: mode-specific controls */}
      <div className="flex shrink-0 items-center justify-end gap-2">
        {mode === 'traces' && (
          <Segmented<LayoutFocus>
            legend="Layout focus"
            size="sm"
            value={layoutFocus}
            onChange={onLayoutFocusChange}
            items={[
              {
                key: 'run-tree',
                ariaLabel: 'Focus run tree layout',
                title: 'Wide run tree',
                label: (
                  <SidebarSimpleIcon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 rotate-180"
                    weight="bold"
                  />
                ),
              },
              {
                key: 'detail',
                ariaLabel: 'Focus run detail layout',
                title: 'Wide run detail',
                label: (
                  <SidebarSimpleIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
                ),
              },
            ]}
          />
        )}

        {mode === 'review' && (
          <div className="hidden items-center gap-1.5 text-[11px] text-zinc-500 md:flex">
            <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              j/k
            </kbd>
            <span>navigate</span>
            <span aria-hidden="true" className="text-zinc-700">
              ·
            </span>
            <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              1–4
            </kbd>
            <span>PII</span>
            <span aria-hidden="true" className="text-zinc-700">
              ·
            </span>
            <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              e
            </kbd>
            <span>edit</span>
          </div>
        )}
      </div>
    </header>
  );
}
