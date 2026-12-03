import { isPlainObject } from './annotation-merge.js';
import { createHistoryEntry, historyAnnotationPatch } from './audit-history.js';
import type {
  LabelFilter,
  LabelValue,
  ProjectTagGroupsConfig,
  TagGroupDefinition,
  TraceAnnotation,
  TraceLabels,
} from './types.js';

export const LABELS_ANNOTATION_KEY = 'labels' as const;

export const BUILTIN_PII_GROUP_NAME = 'pii' as const;

export type PiiLabel = 'unreviewed' | 'freeOfPII' | 'containsPII' | 'redacted';

export const EXPORT_ALLOWED_PII_LABELS: ReadonlySet<PiiLabel> = new Set(['freeOfPII', 'redacted']);

const PII_STRICTNESS_RANK: Record<string, number> = {
  freeOfPII: 0,
  redacted: 1,
  unreviewed: 2,
  containsPII: 3,
};

export const BUILTIN_PII_TAG_GROUP: TagGroupDefinition = {
  name: 'pii',
  values: ['unreviewed', 'freeOfPII', 'containsPII', 'redacted'],
  multiple: false,
  defaultValue: 'unreviewed',
  builtIn: true,
  description: 'Personal data review status; export requires freeOfPII or redacted.',
};

export const DEFAULT_PROJECT_ID = '_default' as const;

export type ValidateTagGroupsConfigInput = {
  projectId: string;
  groups: readonly TagGroupDefinition[];
  previousVersion?: number;
  updatedBy?: string;
};

export type LabelInput = {
  traceId: string;
  runId?: string;
  group: string;
  value: LabelValue | null;
  author?: string;
  note?: string;
  tagGroups?: readonly TagGroupDefinition[];
};

export type LabelAnnotationPatchResult = {
  patch: TraceAnnotation;
  oldValue: LabelValue | null;
  newValue: LabelValue | null;
};

/**
 * Returns a validated list of tag groups with the built-in `pii` group always first.
 * Rejects altering `pii`, empty/duplicate group names, empty/duplicate values, and
 * `defaultValue` outside `values` when `values` is non-empty.
 */
export function ensureBuiltInTagGroups(
  groups?: readonly TagGroupDefinition[],
): TagGroupDefinition[] {
  const pii = cloneTagGroup(BUILTIN_PII_TAG_GROUP);
  if (!groups || groups.length === 0) {
    return [pii];
  }

  const seenNames = new Set<string>();
  const customGroups: TagGroupDefinition[] = [];

  for (const group of groups) {
    const name = typeof group.name === 'string' ? group.name.trim() : '';
    if (!name) {
      throw new Error('Tag group name must not be empty');
    }
    if (seenNames.has(name)) {
      throw new Error(`Duplicate tag group "${name}"`);
    }
    seenNames.add(name);

    const values = validateGroupValues(name, group.values);

    if (name === BUILTIN_PII_GROUP_NAME) {
      assertUnalteredBuiltInPii(group, values);
      continue;
    }

    const normalized: TagGroupDefinition = { name, values };
    if (group.multiple !== undefined) {
      normalized.multiple = Boolean(group.multiple);
    }

    if (group.defaultValue !== undefined) {
      const defaultValue = group.defaultValue.trim();
      if (!defaultValue) {
        throw new Error(`Tag group "${name}" defaultValue must not be empty`);
      }
      if (values.length > 0 && !values.includes(defaultValue)) {
        throw new Error(
          `Tag group "${name}" defaultValue "${defaultValue}" must be one of its allowed values`,
        );
      }
      normalized.defaultValue = defaultValue;
    }

    const description = group.description?.trim();
    if (description) {
      normalized.description = description;
    }

    if (group.builtIn === true) {
      throw new Error(`Custom tag group "${name}" cannot be marked builtIn`);
    }

    customGroups.push(normalized);
  }

  return [pii, ...customGroups];
}

export function validateTagGroupsConfig(
  input: ValidateTagGroupsConfigInput,
  now = new Date(),
): ProjectTagGroupsConfig {
  const projectId = input.projectId.trim();
  if (!projectId) {
    throw new Error('Project ID must not be empty');
  }

  const previousVersion = input.previousVersion ?? 0;
  if (!Number.isInteger(previousVersion) || previousVersion < 0) {
    throw new Error(`previousVersion must be a non-negative integer, got ${previousVersion}`);
  }

  const groups = ensureBuiltInTagGroups(input.groups);

  const config: ProjectTagGroupsConfig = {
    schemaVersion: 1,
    projectId,
    version: previousVersion + 1,
    updatedAt: now.toISOString(),
    groups,
  };

  const updatedBy = input.updatedBy?.trim();
  if (updatedBy) {
    config.updatedBy = updatedBy;
  }

  return config;
}

/**
 * Validates and normalizes a label value for `group`. Always enforces the built-in `pii`
 * definition even when `tagGroups` is omitted. `null` or empty values clear the label (`null`).
 */
export function normalizeLabelValue(
  group: string,
  value: LabelValue | null | undefined,
  tagGroups?: readonly TagGroupDefinition[],
): LabelValue | null {
  const groupName = group.trim();
  if (!groupName) {
    throw new Error('Label group name must not be empty');
  }

  const resolvedGroups = ensureBuiltInTagGroups(tagGroups);
  const definition = resolvedGroups.find((entry) => entry.name === groupName);

  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    assertAllowedValue(groupName, trimmed, definition);
    return definition?.multiple ? [trimmed] : trimmed;
  }

  if (Array.isArray(value)) {
    const cleaned = normalizeStringArray(groupName, value);
    if (cleaned.length === 0) return null;

    if (definition && !definition.multiple) {
      throw new Error(`Label group "${groupName}" does not allow multiple values`);
    }

    for (const item of cleaned) {
      assertAllowedValue(groupName, item, definition);
    }

    return cleaned;
  }

  throw new Error(`Invalid label value for group "${groupName}"`);
}

export function labelAnnotationPatch(
  input: LabelInput,
  existingAnnotation?: TraceAnnotation,
  now = new Date(),
): LabelAnnotationPatchResult {
  const group = input.group.trim();
  if (!group) {
    throw new Error('Label group name must not be empty');
  }

  const newValue = normalizeLabelValue(group, input.value, input.tagGroups);
  const existingLabels = readLabels(existingAnnotation);
  const oldValue: LabelValue | null = existingLabels[group] ?? null;

  const entry = createHistoryEntry(
    {
      kind: 'label',
      target: group,
      oldValue,
      newValue,
      author: input.author,
      note: input.note,
    },
    now,
  );

  const patch: TraceAnnotation = {
    [LABELS_ANNOTATION_KEY]: { [group]: newValue },
    ...historyAnnotationPatch(entry),
  };

  return { patch, oldValue, newValue };
}

/** Reads well-formed, non-empty explicit labels from an annotation. */
export function readLabels(annotation?: TraceAnnotation): TraceLabels {
  const raw = annotation?.[LABELS_ANNOTATION_KEY];
  if (!isPlainObject(raw)) return {};

  const labels: TraceLabels = {};
  for (const [group, value] of Object.entries(raw)) {
    const groupName = group.trim();
    if (!groupName) continue;
    const parsed = parseStoredLabelValue(value);
    if (parsed !== undefined) {
      labels[groupName] = parsed;
    }
  }
  return labels;
}

/**
 * Returns the effective label value for `group`, falling back to its configured `defaultValue`
 * (always `'unreviewed'` for `'pii'` when absent).
 */
export function effectiveLabel(
  labels: TraceLabels | undefined,
  group: string,
  tagGroups?: readonly TagGroupDefinition[],
): LabelValue | undefined {
  const groupName = group.trim();
  if (!groupName) return undefined;

  const explicit = parseStoredLabelValue(labels?.[groupName]);
  if (explicit !== undefined) return explicit;

  const definition = findGroupDefinition(groupName, tagGroups);
  if (definition?.defaultValue !== undefined) {
    return definition.multiple ? [definition.defaultValue] : definition.defaultValue;
  }

  return undefined;
}

/**
 * Resolves the effective curation labels for a run within a trace:
 * - Explicit labels are read with {@link readLabels}, so `null` or absent labels on a run inherit
 *   the trace's label instead of erasing it.
 * - Non-`pii` run labels override trace labels.
 * - For `pii`, when both trace and run carry an explicit value, the stricter (more restrictive)
 *   value wins (`containsPII` > `unreviewed` > `redacted` > `freeOfPII`; unrecognized values rank
 *   like `unreviewed`). When neither has an explicit `pii`, it defaults to `'unreviewed'`.
 */
export function effectiveRunLabels(
  traceAnnotation?: TraceAnnotation,
  runAnnotation?: TraceAnnotation,
): TraceLabels {
  const traceLabels = readLabels(traceAnnotation);
  const runLabels = readLabels(runAnnotation);

  const merged: TraceLabels = {
    ...traceLabels,
    ...runLabels,
  };

  const tracePii = traceLabels[BUILTIN_PII_GROUP_NAME];
  const runPii = runLabels[BUILTIN_PII_GROUP_NAME];

  let resolvedPii: LabelValue;
  if (tracePii !== undefined && runPii !== undefined) {
    resolvedPii = piiStrictnessRank(runPii) >= piiStrictnessRank(tracePii) ? runPii : tracePii;
  } else {
    resolvedPii = runPii ?? tracePii ?? 'unreviewed';
  }

  merged[BUILTIN_PII_GROUP_NAME] = resolvedPii;
  return merged;
}

/**
 * Returns `true` only when the effective `pii` label is export-safe (`freeOfPII` or `redacted`).
 * Accepts either a `TraceLabels` map or a `TraceAnnotation`.
 */
export function isExportSafePii(
  labelsOrAnnotation: TraceLabels | TraceAnnotation | undefined,
): boolean {
  if (!isPlainObject(labelsOrAnnotation)) return false;

  const labels =
    LABELS_ANNOTATION_KEY in labelsOrAnnotation &&
    isPlainObject(labelsOrAnnotation[LABELS_ANNOTATION_KEY])
      ? readLabels(labelsOrAnnotation)
      : (labelsOrAnnotation as TraceLabels);

  const pii = effectiveLabel(labels, BUILTIN_PII_GROUP_NAME);
  return typeof pii === 'string' && EXPORT_ALLOWED_PII_LABELS.has(pii as PiiLabel);
}

/**
 * Evaluates a `LabelFilter` against a trace/run's labels (entries combine with AND).
 * - `null` matches when there is no explicit label set in that group.
 * - `string` matches when the effective value equals or includes that string.
 * - `string[]` matches when the effective value includes every listed string.
 */
export function matchesLabelFilter(
  labels: TraceLabels | undefined,
  filter: LabelFilter | undefined,
  tagGroups?: readonly TagGroupDefinition[],
): boolean {
  if (!filter) return true;

  for (const [rawGroup, expected] of Object.entries(filter)) {
    const group = rawGroup.trim();
    if (!group) continue;

    if (expected === null) {
      const explicit = parseStoredLabelValue(labels?.[group]);
      if (explicit !== undefined) return false;
      continue;
    }

    if (Array.isArray(expected) && expected.length === 0) {
      continue;
    }

    const actual = effectiveLabel(labels, group, tagGroups);
    if (actual === undefined) return false;

    const actualValues = Array.isArray(actual) ? actual : [actual];
    if (typeof expected === 'string') {
      if (!actualValues.includes(expected)) return false;
    } else if (Array.isArray(expected)) {
      if (!expected.every((value) => actualValues.includes(value))) return false;
    }
  }

  return true;
}

function cloneTagGroup(group: TagGroupDefinition): TagGroupDefinition {
  return {
    ...group,
    values: [...group.values],
  };
}

function validateGroupValues(name: string, rawValues: unknown): string[] {
  if (!Array.isArray(rawValues)) {
    throw new Error(`Tag group "${name}" values must be an array`);
  }

  const seen = new Set<string>();
  const values: string[] = [];

  for (const item of rawValues) {
    if (typeof item !== 'string') {
      throw new Error(`Tag group "${name}" values must be strings`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new Error(`Tag group "${name}" contains an empty value`);
    }
    if (seen.has(trimmed)) {
      throw new Error(`Tag group "${name}" contains duplicate value "${trimmed}"`);
    }
    seen.add(trimmed);
    values.push(trimmed);
  }

  return values;
}

function assertUnalteredBuiltInPii(group: TagGroupDefinition, values: string[]): void {
  const expectedValues = BUILTIN_PII_TAG_GROUP.values;
  const sameValues =
    values.length === expectedValues.length &&
    expectedValues.every((expected) => values.includes(expected));

  if (!sameValues) {
    throw new Error(`Built-in tag group "${BUILTIN_PII_GROUP_NAME}" values cannot be altered`);
  }
  if (group.multiple === true) {
    throw new Error(`Built-in tag group "${BUILTIN_PII_GROUP_NAME}" cannot allow multiple values`);
  }
  if (
    group.defaultValue !== undefined &&
    group.defaultValue.trim() !== BUILTIN_PII_TAG_GROUP.defaultValue
  ) {
    throw new Error(
      `Built-in tag group "${BUILTIN_PII_GROUP_NAME}" defaultValue cannot be altered`,
    );
  }
  if (group.builtIn === false) {
    throw new Error(`Built-in tag group "${BUILTIN_PII_GROUP_NAME}" cannot be removed or disabled`);
  }
}

function assertAllowedValue(
  groupName: string,
  value: string,
  definition: TagGroupDefinition | undefined,
): void {
  if (definition && definition.values.length > 0 && !definition.values.includes(value)) {
    throw new Error(
      `Invalid value "${value}" for label group "${groupName}". Allowed values: ${definition.values.join(', ')}`,
    );
  }
}

function normalizeStringArray(groupName: string, items: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of items) {
    if (typeof item !== 'string') {
      throw new Error(`Label values for group "${groupName}" must be strings`);
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
}

function parseStoredLabelValue(value: unknown): LabelValue | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }

  if (Array.isArray(value)) {
    const seen = new Set<string>();
    const items: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      items.push(trimmed);
    }
    return items.length > 0 ? items : undefined;
  }

  return undefined;
}

function piiStrictnessRank(value: LabelValue): number {
  return typeof value === 'string' && value in PII_STRICTNESS_RANK
    ? PII_STRICTNESS_RANK[value]
    : PII_STRICTNESS_RANK.unreviewed;
}

function findGroupDefinition(
  groupName: string,
  tagGroups?: readonly TagGroupDefinition[],
): TagGroupDefinition | undefined {
  if (groupName === BUILTIN_PII_GROUP_NAME) {
    return BUILTIN_PII_TAG_GROUP;
  }
  return tagGroups?.find((entry) => entry.name.trim() === groupName);
}
