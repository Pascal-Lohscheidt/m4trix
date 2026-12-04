import {
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  GitDiffIcon,
  PencilSimpleIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../api/client';
import { loadSavedAuthor, saveAuthor } from '../lib/curation';
import { computeLineDiff, summarizeDiff } from '../lib/text-diff';
import { cx, formatTimestamp } from '../lib/viewer';
import type { CorrectedOutput, CorrectedToolCall, ModelCall, TraceCorrection } from '../types';

export type CorrectionEditorProps = {
  traceId: string;
  runId: string;
  /** Optional pre-fetched ModelCall (e.g. from ReviewWorkspace). Fetched on expand when omitted. */
  modelCall?: ModelCall | null;
  existingCorrection?: TraceCorrection;
  onSaved: () => void | Promise<void>;
  defaultOpen?: boolean;
  /** Optional controlled open state (e.g. toggled via keyboard shortcut in ReviewWorkspace). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Incrementing signal that scrolls to and focuses the correction textarea when open. */
  focusSignal?: number;
};

function extractTextFromBlocks(blocks: ModelCall['output']['content'] | undefined): string {
  if (!blocks || blocks.length === 0) return '';
  return blocks
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function serializeToolCalls(toolCalls: readonly CorrectedToolCall[] | undefined): string {
  if (!toolCalls || toolCalls.length === 0) return '';
  return JSON.stringify(toolCalls, null, 2);
}

function buildDiffDocument(text: string, toolCallsJson: string): string {
  const parts: string[] = [];
  if (text.trim().length > 0) {
    parts.push(text);
  }
  const trimmedTools = toolCallsJson.trim();
  if (trimmedTools.length > 0 && trimmedTools !== '[]') {
    parts.push('--- toolCalls ---');
    parts.push(trimmedTools);
  }
  return parts.join('\n');
}

function parseToolCallsInput(
  raw: string,
): { ok: true; toolCalls: CorrectedToolCall[] | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, toolCalls: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: `Invalid toolCalls JSON: ${(e as Error).message}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: 'toolCalls must be a JSON array' };
  }
  const calls: CorrectedToolCall[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: `toolCalls[${i}] must be an object` };
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string' || !record.name.trim()) {
      return { ok: false, error: `toolCalls[${i}].name must be a non-empty string` };
    }
    calls.push({
      ...(typeof record.id === 'string' && record.id.trim() ? { id: record.id.trim() } : {}),
      name: record.name.trim(),
      args: record.args ?? {},
    });
  }
  return { ok: true, toolCalls: calls.length > 0 ? calls : undefined };
}

export function CorrectionEditor({
  traceId,
  runId,
  modelCall: providedModelCall,
  existingCorrection,
  onSaved,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  focusSignal = 0,
}: CorrectionEditorProps): ReactNode {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(open) : next;
      if (controlledOpen === undefined) {
        setInternalOpen(resolved);
      }
      onOpenChange?.(resolved);
    },
    [controlledOpen, onOpenChange, open],
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [fetchedCall, setFetchedCall] = useState<ModelCall | null>(null);
  const [loadingCall, setLoadingCall] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const [text, setText] = useState('');
  const [toolCallsJson, setToolCallsJson] = useState('');
  const [author, setAuthor] = useState(() => loadSavedAuthor());
  const [note, setNote] = useState('');
  const [showDiff, setShowDiff] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState(false);

  const modelCall = providedModelCall !== undefined ? providedModelCall : fetchedCall;

  useEffect(() => {
    if (focusSignal <= 0 || !open) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusSignal, open]);

  // Fetch ModelCall on demand when the editor is opened without a pre-fetched call.
  useEffect(() => {
    if (providedModelCall !== undefined) return;
    if (!open) return;

    let cancelled = false;
    setLoadingCall(true);
    setLoadErr(null);
    void (async () => {
      try {
        const res = await client.traces.getModelCall.query({
          traceId,
          runId,
          includeToolOutputs: false,
          inlineMedia: false,
        });
        if (cancelled) return;
        setFetchedCall(res as ModelCall | null);
      } catch (e) {
        if (cancelled) return;
        setLoadErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoadingCall(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, providedModelCall, runId, traceId]);

  const originalText = useMemo(
    () => extractTextFromBlocks(modelCall?.output.content),
    [modelCall?.output.content],
  );
  const originalToolCallsJson = useMemo(
    () => serializeToolCalls(modelCall?.output.toolCalls),
    [modelCall?.output.toolCalls],
  );

  // Pre-populate draft from existing correction (if present) or original output whenever run/call changes.
  useEffect(() => {
    if (!modelCall) return;
    const corrOutput = modelCall.correction?.output;
    if (corrOutput) {
      const corrText =
        typeof corrOutput.text === 'string'
          ? corrOutput.text
          : extractTextFromBlocks(corrOutput.content);
      setText(corrText);
      setToolCallsJson(serializeToolCalls(corrOutput.toolCalls));
      setNote(modelCall.correction?.note ?? '');
    } else {
      setText(originalText);
      setToolCallsJson(originalToolCallsJson);
      setNote(existingCorrection?.note ?? '');
    }
    setSaveErr(null);
    setSavedToast(false);
  }, [existingCorrection?.note, modelCall, originalText, originalToolCallsJson]);

  const toolCallsValidation = useMemo(() => parseToolCallsInput(toolCallsJson), [toolCallsJson]);

  const diffLines = useMemo(() => {
    const origDoc = buildDiffDocument(originalText, originalToolCallsJson);
    const nextDoc = buildDiffDocument(text, toolCallsJson);
    return computeLineDiff(origDoc, nextDoc);
  }, [originalText, originalToolCallsJson, text, toolCallsJson]);

  const diffSummary = useMemo(() => summarizeDiff(diffLines), [diffLines]);

  const activeCorrection = modelCall?.correction ?? existingCorrection;

  const handleSave = useCallback(async () => {
    const trimmedAuthor = author.trim();
    if (!trimmedAuthor) {
      setSaveErr('Author is required to save a correction.');
      return;
    }
    if (!toolCallsValidation.ok) {
      setSaveErr(toolCallsValidation.error);
      return;
    }

    const output: CorrectedOutput = {
      ...(text.length > 0 ? { text } : {}),
      ...(toolCallsValidation.toolCalls ? { toolCalls: toolCallsValidation.toolCalls } : {}),
      ...(modelCall?.output.stopReason ? { stopReason: modelCall.output.stopReason } : {}),
    };

    if (output.text === undefined && output.toolCalls === undefined) {
      setSaveErr('Provide corrected assistant text or at least one tool call.');
      return;
    }

    setSaving(true);
    setSaveErr(null);
    setSavedToast(false);
    try {
      saveAuthor(trimmedAuthor);
      await client.traces.addCorrection.mutate({
        traceId,
        runId,
        output,
        author: trimmedAuthor,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setSavedToast(true);
      await onSaved();
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [
    author,
    modelCall?.output.stopReason,
    note,
    onSaved,
    runId,
    text,
    toolCallsValidation,
    traceId,
  ]);

  const handleResetToOriginal = () => {
    setText(originalText);
    setToolCallsJson(originalToolCallsJson);
    setSaveErr(null);
  };

  return (
    <div className="glass-well rounded-lg p-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="inline-flex min-w-0 items-center gap-1.5 text-left text-xs font-semibold text-zinc-100 transition-colors hover:text-indigo-200"
        >
          {open ? (
            <CaretDownIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-zinc-400" />
          ) : (
            <CaretRightIcon
              aria-hidden="true"
              weight="bold"
              className="h-3.5 w-3.5 text-zinc-400"
            />
          )}
          <PencilSimpleIcon
            aria-hidden="true"
            weight="bold"
            className="h-3.5 w-3.5 text-indigo-400"
          />
          <span>Output correction</span>
        </button>

        {activeCorrection && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-200 ring-1 ring-emerald-400/25 ring-inset"
            title={`Corrected by ${activeCorrection.author} at ${activeCorrection.createdAt}`}
          >
            <CheckCircleIcon aria-hidden="true" weight="fill" className="h-3 w-3" />
            Corrected by {activeCorrection.author}
          </span>
        )}
      </div>

      {activeCorrection && !open && (
        <div className="mt-1.5 pl-5 text-[11px] text-zinc-500">
          {formatTimestamp(activeCorrection.createdAt)}
          {activeCorrection.note ? ` · ${activeCorrection.note}` : ''}
        </div>
      )}

      {open && (
        <div className="mt-3 space-y-3">
          {loadingCall && (
            <div className="space-y-2">
              <div className="h-20 animate-pulse rounded-md bg-[var(--surface-hover)]" />
              <div className="h-8 animate-pulse rounded-md bg-[var(--surface-hover)]" />
            </div>
          )}

          {loadErr && (
            <div className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-300 ring-1 ring-rose-400/20">
              Could not load model call: {loadErr}
            </div>
          )}

          {!loadingCall && !loadErr && !modelCall && (
            <div className="text-xs text-zinc-500">
              No model call payload available to correct for this run.
            </div>
          )}

          {!loadingCall && modelCall && (
            <>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label
                    htmlFor={`corr-text-${runId}`}
                    className="text-[11px] font-medium text-zinc-400"
                  >
                    Corrected assistant text
                  </label>
                  <button
                    type="button"
                    onClick={handleResetToOriginal}
                    className="text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
                  >
                    Reset to original
                  </button>
                </div>
                <textarea
                  ref={textareaRef}
                  id={`corr-text-${runId}`}
                  rows={5}
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    setSavedToast(false);
                  }}
                  placeholder="Enter corrected assistant response…"
                  className="w-full resize-y rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-3 py-2 font-mono text-xs leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                />
              </div>

              <div>
                <label
                  htmlFor={`corr-tools-${runId}`}
                  className="mb-1 block text-[11px] font-medium text-zinc-400"
                >
                  Tool calls JSON{' '}
                  <span className="font-normal text-zinc-500">(optional array)</span>
                </label>
                <textarea
                  id={`corr-tools-${runId}`}
                  rows={toolCallsJson ? 4 : 2}
                  value={toolCallsJson}
                  onChange={(event) => {
                    setToolCallsJson(event.target.value);
                    setSavedToast(false);
                  }}
                  placeholder='[{"id":"call_1","name":"search","args":{"q":"..."}}]'
                  className={cx(
                    'w-full resize-y rounded-md border bg-[var(--surface-panel)] px-3 py-2 font-mono text-xs leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600',
                    toolCallsValidation.ok
                      ? 'border-[var(--border-subtle)] focus:border-indigo-500/60'
                      : 'border-rose-400/50 focus:border-rose-400',
                  )}
                />
                {!toolCallsValidation.ok && (
                  <p className="mt-1 text-[11px] text-rose-300">{toolCallsValidation.error}</p>
                )}
              </div>

              {/* Line-level diff against original */}
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowDiff((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium text-zinc-300 hover:text-zinc-100"
                  >
                    <GitDiffIcon
                      aria-hidden="true"
                      weight="bold"
                      className="h-3.5 w-3.5 text-indigo-400"
                    />
                    <span>Diff vs original</span>
                    {diffSummary.hasChanges ? (
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums">
                        <span className="text-emerald-300">+{diffSummary.added}</span>
                        <span className="text-rose-300">-{diffSummary.removed}</span>
                      </span>
                    ) : (
                      <span className="text-[10px] text-zinc-500">(identical)</span>
                    )}
                  </button>
                </div>
                {showDiff && (
                  <div className="max-h-48 overflow-auto rounded-lg border border-[var(--border-muted)] bg-[var(--surface-rail)] font-mono text-[11px] leading-relaxed">
                    {diffLines.length === 0 ? (
                      <div className="px-3 py-2 text-zinc-500">Empty output.</div>
                    ) : (
                      diffLines.map((line) => (
                        <div
                          key={`${line.kind}-${line.oldLine ?? 'x'}-${line.newLine ?? 'y'}`}
                          className={cx(
                            'flex gap-2 px-2.5 py-0.5 whitespace-pre-wrap break-words',
                            line.kind === 'add' && 'bg-emerald-500/12 text-emerald-200',
                            line.kind === 'remove' && 'bg-rose-500/12 text-rose-200',
                            line.kind === 'same' && 'text-zinc-400',
                          )}
                        >
                          <span className="w-3 shrink-0 select-none opacity-75">
                            {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                          </span>
                          <span className="min-w-0 flex-1">{line.text || ' '}</span>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Author + Note */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor={`corr-author-${runId}`}
                    className="mb-1 block text-[11px] font-medium text-zinc-400"
                  >
                    Author
                  </label>
                  <input
                    id={`corr-author-${runId}`}
                    type="text"
                    value={author}
                    onChange={(event) => {
                      setAuthor(event.target.value);
                      saveAuthor(event.target.value);
                    }}
                    placeholder="your-name"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                  />
                </div>
                <div>
                  <label
                    htmlFor={`corr-note-${runId}`}
                    className="mb-1 block text-[11px] font-medium text-zinc-400"
                  >
                    Note <span className="font-normal text-zinc-500">(optional)</span>
                  </label>
                  <input
                    id={`corr-note-${runId}`}
                    type="text"
                    value={note}
                    onChange={(event) => setNote(event.target.value)}
                    placeholder="Why was this output corrected?"
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-indigo-500/60"
                  />
                </div>
              </div>

              {/* Explicit amber PII reset reminder */}
              <div className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 ring-1 ring-amber-400/25 ring-inset">
                <WarningIcon
                  aria-hidden="true"
                  weight="fill"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                />
                <span>
                  Saving a correction resets this run&apos;s PII label to{' '}
                  <code className="rounded bg-amber-400/15 px-1 font-mono text-amber-100">
                    unreviewed
                  </code>
                  .
                </span>
              </div>

              {saveErr && (
                <div className="rounded-lg bg-rose-500/10 px-3 py-2 text-xs text-rose-300 ring-1 ring-rose-400/20">
                  {saveErr}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-0.5">
                {savedToast ? (
                  <span className="inline-flex items-center gap-1 text-xs text-emerald-300">
                    <CheckCircleIcon aria-hidden="true" weight="fill" className="h-3.5 w-3.5" />
                    Correction saved
                  </span>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  disabled={saving || !toolCallsValidation.ok}
                  onClick={() => void handleSave()}
                  className="btn-primary rounded-md px-3.5 py-1.5 text-xs font-medium whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {saving ? 'Saving…' : activeCorrection ? 'Update correction' : 'Save correction'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
