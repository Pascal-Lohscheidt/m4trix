import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
  Switch,
  SwitchGroup,
  SwitchLabel,
} from '@headlessui/react';
import { DesktopIcon, GearIcon, MoonIcon, SunIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import type { ThemePreference } from '../lib/theme';
import { BUILTIN_TRACE_PROFILES, type BuiltinTraceProfileId } from '../lib/trace-profiles';
import { cx } from '../lib/viewer';
import { AUTO_UPDATE_PRESETS, type AutoUpdatePreset } from '../lib/viewer-settings';
import { useTheme } from '../state/theme-context';
import { useViewerSettings } from '../state/viewer-settings-context';
import { CustomProfilesSection } from './CustomProfilesSection';
import { ProviderSettingsPanel } from './mapper/ProviderSettingsPanel';
import { Segmented } from './ui/Segmented';

type SettingsModalProps = {
  open: boolean;
  onClose: () => void;
};

export function SettingsModalTrigger({ onClick }: { onClick: () => void }): ReactNode {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Open settings"
      title="Settings"
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-chip-hover)] hover:text-zinc-50 active:scale-[0.98]"
    >
      <GearIcon aria-hidden="true" className="h-4 w-4" weight="bold" />
    </button>
  );
}

export function SettingsModal({ open, onClose }: SettingsModalProps): ReactNode {
  const { settings, updateSettings } = useViewerSettings();
  const { preference, setPreference } = useTheme();

  const setAutoLoad = (autoLoad: boolean) => updateSettings({ autoLoad });
  const setPreset = (autoUpdatePreset: AutoUpdatePreset) => updateSettings({ autoUpdatePreset });

  const autoUpdateOn = settings.autoUpdatePreset !== 'off';

  const setProfileEnabled = (profileId: BuiltinTraceProfileId, enabled: boolean) => {
    const profile = BUILTIN_TRACE_PROFILES.find((p) => p.id === profileId);
    if (!profile?.removable) return;
    const set = new Set(settings.enabledTraceProfileIds);
    if (enabled) set.add(profileId);
    else set.delete(profileId);
    updateSettings({
      enabledTraceProfileIds: [...set],
    });
  };

  return (
    <Dialog open={open} onClose={onClose} className="relative z-[100]">
      <DialogBackdrop
        transition
        className="fixed inset-0 bg-[var(--scrim)] backdrop-blur-[2px] transition duration-150 ease-out data-closed:opacity-0"
      />
      <div className="fixed inset-0 flex w-screen items-center justify-center p-4">
        <DialogPanel
          transition
          className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-xl border border-[var(--border-strong)] bg-[var(--surface-card)] p-5 shadow-[var(--shadow-modal)] transition duration-150 ease-out data-closed:scale-95 data-closed:opacity-0"
        >
          <DialogTitle className="text-base font-semibold text-zinc-50">Settings</DialogTitle>
          <p className="mt-1 text-xs text-zinc-500">
            Configure appearance, payload loading, trace profiles, and auto-update cadence.
          </p>

          {/* Appearance */}
          <div className="mt-5 flex items-center justify-between gap-4 border-b border-[var(--border-muted)] pb-4">
            <div>
              <div className="text-sm font-medium text-zinc-200">Appearance</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                Match your OS setting or choose a fixed theme.
              </div>
            </div>
            <Segmented<ThemePreference>
              legend="Appearance theme"
              size="md"
              value={preference}
              onChange={setPreference}
              items={[
                {
                  key: 'system',
                  label: (
                    <>
                      <DesktopIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                      System
                    </>
                  ),
                },
                {
                  key: 'light',
                  label: (
                    <>
                      <SunIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                      Light
                    </>
                  ),
                },
                {
                  key: 'dark',
                  label: (
                    <>
                      <MoonIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5" />
                      Dark
                    </>
                  ),
                },
              ]}
            />
          </div>

          <SwitchGroup as="div" className="mt-4 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <SwitchLabel className="text-sm text-zinc-200">
                Auto load payloads
                <span className="mt-0.5 block text-[11px] font-normal text-zinc-500">
                  Selected run input/output and trace-wide payloads for profile aggregates.
                </span>
              </SwitchLabel>
              <Switch
                checked={settings.autoLoad}
                onChange={setAutoLoad}
                className="group relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-active)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/80 data-checked:border-indigo-500/60 data-checked:bg-indigo-500"
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none inline-block h-5 w-5 translate-x-0.5 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-5"
                />
              </Switch>
            </div>

            <div className="flex items-center justify-between gap-4">
              <SwitchLabel className="text-sm text-zinc-200">Auto-update trace list</SwitchLabel>
              <Switch
                checked={autoUpdateOn}
                onChange={(checked) => {
                  if (checked)
                    setPreset(
                      settings.autoUpdatePreset === 'off' ? 's10' : settings.autoUpdatePreset,
                    );
                  else setPreset('off');
                }}
                className="group relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-active)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/80 data-checked:border-indigo-500/60 data-checked:bg-indigo-500"
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none inline-block h-5 w-5 translate-x-0.5 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-5"
                />
              </Switch>
            </div>
          </SwitchGroup>

          <div className="mt-5 border-t border-[var(--border-muted)] pt-4">
            <div className="text-xs font-semibold text-zinc-200">Trace profiles</div>
            <p className="mt-1 text-xs text-zinc-500">
              Enable alternate views for the trace header and run detail panels.{' '}
              <strong className="text-zinc-400">Raw</strong> is always available. Profiles that show
              trace-wide aggregates may need every run payload loaded—use auto load or the
              &quot;Load payloads&quot; action in the header.
            </p>
            <div className="mt-3 space-y-2.5">
              {BUILTIN_TRACE_PROFILES.map((profile) => {
                if (!profile.removable) {
                  return (
                    <div
                      key={profile.id}
                      className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] px-3 py-2"
                    >
                      <div>
                        <div className="text-sm font-medium text-zinc-200">{profile.label}</div>
                        <div className="text-[11px] text-zinc-500">{profile.description}</div>
                        <div className="mt-1 font-mono text-[10px] text-zinc-500">Always on</div>
                      </div>
                    </div>
                  );
                }
                const enabled = settings.enabledTraceProfileIds.includes(profile.id);
                return (
                  <div
                    key={profile.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-zinc-200">{profile.label}</div>
                      <div className="text-[11px] text-zinc-500">{profile.description}</div>
                    </div>
                    <Switch
                      checked={enabled}
                      onChange={(checked) =>
                        setProfileEnabled(profile.id as BuiltinTraceProfileId, checked)
                      }
                      className="group relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--surface-active)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/80 data-checked:border-indigo-500/60 data-checked:bg-indigo-500"
                    >
                      <span
                        aria-hidden="true"
                        className="pointer-events-none inline-block h-5 w-5 translate-x-0.5 rounded-full bg-white shadow-sm transition group-data-checked:translate-x-5"
                      />
                    </Switch>
                  </div>
                );
              })}
            </div>
            <CustomProfilesSection />
          </div>

          <div className="mt-5 border-t border-[var(--border-muted)] pt-4">
            <div className="text-xs font-semibold text-zinc-200">AI mapper provider</div>
            <p className="mt-1 mb-3 text-xs text-zinc-500">
              Bring your own key to generate and improve custom profiles from sampled payloads.
            </p>
            <ProviderSettingsPanel />
          </div>

          <div className="mt-5 border-t border-[var(--border-muted)] pt-4">
            <fieldset className="mt-0 border-0 p-0">
              <legend className="sr-only">Auto-update interval</legend>
              <div className="mb-2 text-xs font-semibold text-zinc-200">Refresh interval</div>
              <div className="flex flex-wrap gap-1.5">
                {AUTO_UPDATE_PRESETS.map(({ value, label }) => {
                  const selected = settings.autoUpdatePreset === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setPreset(value)}
                      className={cx(
                        'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                        selected
                          ? 'border-indigo-400/50 bg-indigo-500/20 text-indigo-100'
                          : 'border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-400 hover:border-[var(--border-strong)] hover:text-zinc-200',
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </fieldset>
            {!autoUpdateOn && (
              <p className="mt-2 text-[11px] text-zinc-500">
                Pick a non-Off interval to enable auto-update, or use the toggle above.
              </p>
            )}
          </div>

          <div className="mt-6 flex justify-end border-t border-[var(--border-muted)] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-chip-hover)] hover:text-zinc-50"
            >
              Done
            </button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
