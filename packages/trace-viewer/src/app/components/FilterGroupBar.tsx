import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import {
  ArrowsInLineVerticalIcon,
  ArrowsOutLineVerticalIcon,
  EyeIcon,
  EyeSlashIcon,
  PencilSimpleIcon,
  PlusIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useId, useMemo, useState } from 'react';
import type { DepthOperator, FilterCondition, FilterGroup } from '../lib/filter-groups';
import {
  createFilterGroupId,
  createHiddenRunsGroup,
  createLangGraphPlumbingGroup,
  HIDDEN_RUNS_GROUP_ID,
  LANGGRAPH_PLUMBING_GROUP_ID,
  validateConditionsForSave,
} from '../lib/filter-groups';
import { cx } from '../lib/viewer';
import { useFilterGroups } from '../state/filter-groups-context';

type DraftRow = {
  id: string;
  condition: FilterCondition;
};

const depthOperators: { value: DepthOperator; label: string }[] = [
  { value: 'eq', label: '=' },
  { value: 'lt', label: '<' },
  { value: 'lte', label: '≤' },
  { value: 'gt', label: '>' },
  { value: 'gte', label: '≥' },
];

function emptyCondition(): FilterCondition {
  return { kind: 'spanType', value: '' };
}

function makeDraftRow(): DraftRow {
  return { id: createFilterGroupId(), condition: emptyCondition() };
}

function conditionsToDraftRows(conditions: FilterCondition[]): DraftRow[] {
  if (conditions.length === 0) return [makeDraftRow()];
  return conditions.map((condition) => ({ id: createFilterGroupId(), condition }));
}

type FilterGroupFormProps = {
  formInstanceId: string;
  initialName: string;
  initialConditions: FilterCondition[];
  submitLabel: string;
  onSubmit: (name: string, conditions: FilterCondition[]) => void;
  close: () => void;
};

function FilterGroupForm({
  formInstanceId,
  initialName,
  initialConditions,
  submitLabel,
  onSubmit,
  close,
}: FilterGroupFormProps): ReactNode {
  const nameFieldId = `${formInstanceId}-name`;
  const [draftName, setDraftName] = useState(initialName);
  const [draftRows, setDraftRows] = useState<DraftRow[]>(() =>
    conditionsToDraftRows(initialConditions),
  );
  const [formError, setFormError] = useState<string | null>(null);

  const conditionsFromRows = useMemo(() => draftRows.map((r) => r.condition), [draftRows]);

  const updateRowCondition = useCallback((rowId: string, next: FilterCondition) => {
    setDraftRows((prev) =>
      prev.map((row) => (row.id === rowId ? { ...row, condition: next } : row)),
    );
  }, []);

  const handleSave = () => {
    const name = draftName.trim();
    if (!name) {
      setFormError('Enter a group name.');
      return;
    }
    const err = validateConditionsForSave(conditionsFromRows);
    if (err) {
      setFormError(err);
      return;
    }
    setFormError(null);
    onSubmit(name, conditionsFromRows);
    close();
  };

  const resetAndClose = () => {
    setDraftName(initialName);
    setDraftRows(conditionsToDraftRows(initialConditions));
    setFormError(null);
    close();
  };

  return (
    <div className="flex flex-col gap-3">
      <div>
        <label htmlFor={nameFieldId} className="mb-1 block text-xs font-medium text-zinc-400">
          Group name
        </label>
        <input
          id={nameFieldId}
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          placeholder="e.g. Hide tools"
          className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-well)] px-2.5 py-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
        />
      </div>
      <div>
        <div className="mb-1 text-xs font-medium text-zinc-400">Conditions (all must match)</div>
        <div className="max-h-48 space-y-2 overflow-y-auto">
          {draftRows.map((row) => {
            const cond = row.condition;
            return (
              <div
                key={row.id}
                className="rounded-lg border border-[var(--border-muted)] bg-[var(--surface-well)] p-2 text-xs"
              >
                <select
                  value={cond.kind}
                  onChange={(e) => {
                    const kind = e.target.value as FilterCondition['kind'];
                    if (kind === 'regex')
                      updateRowCondition(row.id, { kind: 'regex', pattern: '' });
                    else if (kind === 'spanType')
                      updateRowCondition(row.id, { kind: 'spanType', value: '' });
                    else if (kind === 'tag') updateRowCondition(row.id, { kind: 'tag', value: '' });
                    else updateRowCondition(row.id, { kind: 'depth', operator: 'eq', value: 0 });
                  }}
                  className="mb-2 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 text-zinc-200 outline-none focus:border-indigo-500/60"
                >
                  <option value="regex">Regex (name or run id)</option>
                  <option value="spanType">Span type contains</option>
                  <option value="tag">Has tag</option>
                  <option value="depth">Depth</option>
                </select>
                {cond.kind === 'regex' && (
                  <input
                    value={cond.pattern}
                    onChange={(e) =>
                      updateRowCondition(row.id, { kind: 'regex', pattern: e.target.value })
                    }
                    placeholder="Pattern (JS regex)"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 font-mono text-zinc-100 outline-none focus:border-indigo-500/60"
                  />
                )}
                {cond.kind === 'spanType' && (
                  <input
                    value={cond.value}
                    onChange={(e) =>
                      updateRowCondition(row.id, { kind: 'spanType', value: e.target.value })
                    }
                    placeholder="e.g. tool, chain"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 text-zinc-100 outline-none focus:border-indigo-500/60"
                  />
                )}
                {cond.kind === 'tag' && (
                  <input
                    value={cond.value}
                    onChange={(e) =>
                      updateRowCondition(row.id, { kind: 'tag', value: e.target.value })
                    }
                    placeholder="e.g. langsmith:hidden, nostream"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 font-mono text-zinc-100 outline-none focus:border-indigo-500/60"
                  />
                )}
                {cond.kind === 'depth' && (
                  <div className="flex gap-2">
                    <select
                      value={cond.operator}
                      onChange={(e) =>
                        updateRowCondition(row.id, {
                          kind: 'depth',
                          operator: e.target.value as DepthOperator,
                          value: cond.value,
                        })
                      }
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 text-zinc-200 outline-none focus:border-indigo-500/60"
                    >
                      {depthOperators.map((op) => (
                        <option key={op.value} value={op.value}>
                          {op.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      value={Number.isFinite(cond.value) ? String(cond.value) : '0'}
                      onChange={(e) => {
                        const v = Number.parseInt(e.target.value, 10);
                        updateRowCondition(row.id, {
                          kind: 'depth',
                          operator: cond.operator,
                          value: Number.isFinite(v) ? v : 0,
                        });
                      }}
                      className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-card)] px-2 py-1 text-zinc-100 outline-none focus:border-indigo-500/60"
                    />
                  </div>
                )}
                {draftRows.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setDraftRows((prev) => prev.filter((r) => r.id !== row.id))}
                    className="mt-2 text-rose-400 hover:underline"
                  >
                    Remove condition
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => setDraftRows((prev) => [...prev, makeDraftRow()])}
          className="mt-2 text-xs text-indigo-400 hover:text-indigo-300 hover:underline"
        >
          + Add condition
        </button>
      </div>
      {formError && <div className="text-xs text-rose-400">{formError}</div>}
      <div className="flex justify-end gap-2 border-t border-[var(--border-muted)] pt-2">
        <button
          type="button"
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-[var(--surface-chip-hover)]"
          onClick={resetAndClose}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          className="btn-primary rounded-md px-3.5 py-1.5 text-xs font-medium"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

export function FilterGroupBar(): ReactNode {
  const { filterGroups: groups, setFilterGroups: onGroupsChange } = useFilterGroups();
  const addFormId = useId();

  const persist = useCallback(
    (next: FilterGroup[]) => {
      onGroupsChange(next);
    },
    [onGroupsChange],
  );

  const updateGroup = useCallback(
    (id: string, patch: Partial<FilterGroup>) => {
      persist(groups.map((g) => (g.id === id ? { ...g, ...patch } : g)));
    },
    [groups, persist],
  );

  const removeGroup = useCallback(
    (id: string) => {
      persist(groups.filter((g) => g.id !== id));
    },
    [groups, persist],
  );

  const handleCreateSubmit = useCallback(
    (name: string, conditions: FilterCondition[]) => {
      const next: FilterGroup = {
        id: createFilterGroupId(),
        name,
        conditions,
        hideEnabled: false,
        collapseEnabled: false,
      };
      persist([...groups, next]);
    },
    [groups, persist],
  );

  const handleEditSubmit = useCallback(
    (groupId: string, name: string, conditions: FilterCondition[]) => {
      persist(groups.map((g) => (g.id === groupId ? { ...g, name, conditions } : g)));
    },
    [groups, persist],
  );

  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-1.5 border-b border-[var(--border-muted)] pb-2.5">
      <Popover className="relative">
        <PopoverButton
          type="button"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-zinc-300 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--surface-chip-hover)] hover:text-zinc-100"
          aria-label="Add filter group"
        >
          <PlusIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
        </PopoverButton>
        <PopoverPanel
          anchor="bottom start"
          transition
          className="glass-strong z-50 mt-1 w-[min(100vw-2rem,22rem)] rounded-xl p-3 [--anchor-gap:6px] data-closed:scale-95 data-closed:opacity-0 data-enter:duration-150 data-enter:ease-out data-leave:duration-100 data-leave:ease-in"
        >
          {({ close }) => (
            <FilterGroupForm
              key="create"
              formInstanceId={addFormId}
              initialName=""
              initialConditions={[]}
              submitLabel="Save group"
              close={close}
              onSubmit={(name, conditions) => handleCreateSubmit(name, conditions)}
            />
          )}
        </PopoverPanel>
      </Popover>

      {!groups.some((group) => group.id === LANGGRAPH_PLUMBING_GROUP_ID) && (
        <button
          type="button"
          onClick={() => persist([createLangGraphPlumbingGroup(), ...groups])}
          title="Hide ChannelWrite<…>, Branch<…>, __start__ and __end__ spans (errors stay visible)"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-dashed border-[var(--border-strong)] px-2.5 text-xs text-zinc-400 transition-colors hover:border-indigo-400/45 hover:text-indigo-200"
        >
          <EyeSlashIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
          Hide LangGraph plumbing
        </button>
      )}

      {!groups.some((group) => group.id === HIDDEN_RUNS_GROUP_ID) && (
        <button
          type="button"
          onClick={() => persist([...groups, createHiddenRunsGroup()])}
          title="Collapse runs tagged langsmith:hidden (toggle to expand)"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-dashed border-[var(--border-strong)] px-2.5 text-xs text-zinc-400 transition-colors hover:border-indigo-400/45 hover:text-indigo-200"
        >
          <ArrowsInLineVerticalIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
          Collapse hidden runs
        </button>
      )}

      {groups.map((group) => (
        <div
          key={group.id}
          className="flex max-w-full items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-elevated)] py-0.5 pr-1 pl-2 text-xs text-zinc-200"
        >
          <span className="max-w-[10rem] truncate font-medium" title={group.name}>
            {group.name}
          </span>
          <Popover className="relative inline-flex">
            <PopoverButton
              type="button"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-[var(--surface-active)] hover:text-zinc-100"
              aria-label={`Edit filter group ${group.name}`}
            >
              <PencilSimpleIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
            </PopoverButton>
            <PopoverPanel
              anchor="bottom start"
              transition
              className="glass-strong z-50 mt-1 w-[min(100vw-2rem,22rem)] rounded-xl p-3 [--anchor-gap:6px] data-closed:scale-95 data-closed:opacity-0 data-enter:duration-150 data-enter:ease-out data-leave:duration-100 data-leave:ease-in"
            >
              {({ close }) => (
                <FilterGroupForm
                  key={group.id}
                  formInstanceId={`edit-${group.id}`}
                  initialName={group.name}
                  initialConditions={group.conditions}
                  submitLabel="Update group"
                  close={close}
                  onSubmit={(name, conditions) => handleEditSubmit(group.id, name, conditions)}
                />
              )}
            </PopoverPanel>
          </Popover>
          <button
            type="button"
            aria-label={group.hideEnabled ? 'Show matching spans' : 'Hide matching spans'}
            aria-pressed={group.hideEnabled}
            onClick={() => updateGroup(group.id, { hideEnabled: !group.hideEnabled })}
            className={cx(
              'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-[var(--surface-active)] hover:text-zinc-100',
              group.hideEnabled && 'text-amber-300',
            )}
          >
            {group.hideEnabled ? (
              <EyeSlashIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
            ) : (
              <EyeIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
            )}
          </button>
          <button
            type="button"
            aria-label={
              group.collapseEnabled ? 'Stop collapsing matching spans' : 'Collapse matching spans'
            }
            aria-pressed={group.collapseEnabled}
            onClick={() => updateGroup(group.id, { collapseEnabled: !group.collapseEnabled })}
            className={cx(
              'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-[var(--surface-active)] hover:text-zinc-100',
              group.collapseEnabled && 'text-indigo-400',
            )}
          >
            {group.collapseEnabled ? (
              <ArrowsInLineVerticalIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
            ) : (
              <ArrowsOutLineVerticalIcon aria-hidden="true" className="h-3.5 w-3.5" weight="bold" />
            )}
          </button>
          <button
            type="button"
            aria-label={`Remove group ${group.name}`}
            onClick={() => removeGroup(group.id)}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-500 hover:bg-[var(--surface-active)] hover:text-rose-400"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
