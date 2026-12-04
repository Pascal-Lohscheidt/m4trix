import {
  DatabaseIcon,
  GearSixIcon,
  ListChecksIcon,
  MoonIcon,
  SunIcon,
  TreeStructureIcon,
} from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import type { ViewerMode } from '../lib/url-state';
import { cx } from '../lib/viewer';
import { useTheme } from '../state/theme-context';

type NavRailProps = {
  mode: ViewerMode;
  onModeChange: (mode: ViewerMode) => void;
  unreviewedCount: number;
  onOpenSettings: () => void;
};

type NavItem = {
  id: ViewerMode;
  label: string;
  title: string;
  badgeCount?: number;
  icon: (active: boolean) => ReactNode;
};

export function NavRail({
  mode,
  onModeChange,
  unreviewedCount,
  onOpenSettings,
}: NavRailProps): ReactNode {
  const { resolved, toggleTheme } = useTheme();
  const isDark = resolved === 'dark';

  const items: NavItem[] = [
    {
      id: 'traces',
      label: 'Traces',
      title: 'Traces',
      icon: (active) => (
        <TreeStructureIcon
          aria-hidden="true"
          weight={active ? 'fill' : 'bold'}
          className="h-[18px] w-[18px]"
        />
      ),
    },
    {
      id: 'review',
      label: 'Review',
      title: unreviewedCount > 0 ? `Review (${unreviewedCount} unreviewed)` : 'Review',
      badgeCount: unreviewedCount > 0 ? unreviewedCount : undefined,
      icon: (active) => (
        <ListChecksIcon
          aria-hidden="true"
          weight={active ? 'fill' : 'bold'}
          className="h-[18px] w-[18px]"
        />
      ),
    },
    {
      id: 'dataset',
      label: 'Dataset',
      title: 'Dataset',
      icon: (active) => (
        <DatabaseIcon
          aria-hidden="true"
          weight={active ? 'fill' : 'bold'}
          className="h-[18px] w-[18px]"
        />
      ),
    },
  ];

  return (
    <nav
      aria-label="Workspace navigation"
      className="relative z-30 flex h-full w-12 shrink-0 flex-col items-center border-r border-[var(--border-subtle)] bg-[var(--surface-rail)] select-none"
    >
      {/* Top emblem slot aligned with the 48px top bar */}
      <div
        className="flex h-12 w-full shrink-0 items-center justify-center border-b border-[var(--border-subtle)]"
        title="m4trix"
      >
        <div
          aria-hidden="true"
          className="flex h-6 w-6 items-center justify-center rounded-md border border-indigo-400/35 bg-indigo-500/15"
        >
          <span className="h-2 w-2 rounded-[2px] bg-indigo-400 shadow-[0_0_8px_rgb(129_140_248_/_0.65)]" />
        </div>
      </div>

      {/* Primary workspace navigation */}
      <div className="flex w-full flex-col items-center gap-1.5 py-2">
        {items.map((item) => {
          const active = mode === item.id;
          return (
            <div key={item.id} className="relative flex w-full items-center justify-center">
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute top-1/2 left-0 h-5 w-[2px] -translate-y-1/2 rounded-r-full bg-indigo-500"
                />
              )}
              <button
                type="button"
                onClick={() => onModeChange(item.id)}
                aria-label={item.title}
                aria-current={active ? 'page' : undefined}
                title={item.title}
                className={cx(
                  'group relative inline-flex h-9 w-9 items-center justify-center rounded-md transition-colors active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60',
                  active
                    ? 'bg-[var(--surface-active)] text-zinc-50'
                    : 'text-zinc-400 hover:bg-[var(--surface-hover)] hover:text-zinc-100',
                )}
              >
                {item.icon(active)}

                {item.badgeCount !== undefined && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-amber-400 ring-2 ring-[var(--surface-rail)]"
                  />
                )}

                <span
                  role="tooltip"
                  className="pointer-events-none absolute left-full z-50 ml-2.5 flex -translate-x-0.5 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface-card)] px-2 py-1 text-[11px] font-medium whitespace-nowrap text-zinc-100 opacity-0 shadow-[var(--shadow-popover)] transition-[opacity,transform] duration-150 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100"
                >
                  <span>{item.label}</span>
                  {item.badgeCount !== undefined && (
                    <span className="rounded-full bg-amber-400/15 px-1.5 py-px font-mono text-[10px] text-amber-300 tabular-nums">
                      {item.badgeCount}
                    </span>
                  )}
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {/* Bottom utility slot */}
      <div className="mt-auto flex w-full flex-col items-center gap-1.5 border-t border-[var(--border-muted)] py-2.5">
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          title={isDark ? 'Light mode' : 'Dark mode'}
          className="group relative inline-flex h-9 w-9 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-[var(--surface-hover)] hover:text-zinc-100 active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
        >
          {isDark ? (
            <SunIcon aria-hidden="true" weight="bold" className="h-[18px] w-[18px]" />
          ) : (
            <MoonIcon aria-hidden="true" weight="bold" className="h-[18px] w-[18px]" />
          )}
          <span
            role="tooltip"
            className="pointer-events-none absolute left-full z-50 ml-2.5 -translate-x-0.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface-card)] px-2 py-1 text-[11px] font-medium whitespace-nowrap text-zinc-100 opacity-0 shadow-[var(--shadow-popover)] transition-[opacity,transform] duration-150 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100"
          >
            {isDark ? 'Light mode' : 'Dark mode'}
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="Open settings"
          title="Settings"
          className="group relative inline-flex h-9 w-9 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-[var(--surface-hover)] hover:text-zinc-100 active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60"
        >
          <GearSixIcon aria-hidden="true" weight="bold" className="h-[18px] w-[18px]" />
          <span
            role="tooltip"
            className="pointer-events-none absolute left-full z-50 ml-2.5 -translate-x-0.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface-card)] px-2 py-1 text-[11px] font-medium whitespace-nowrap text-zinc-100 opacity-0 shadow-[var(--shadow-popover)] transition-[opacity,transform] duration-150 group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100"
          >
            Settings
          </span>
        </button>
      </div>
    </nav>
  );
}
