import {
  ArrowSquareOutIcon,
  DownloadSimpleIcon,
  FilePdfIcon,
  ImageIcon,
  PaperclipIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { client } from '../api/client';
import {
  base64ToBlobUrl,
  collectMediaBlobRefs,
  formatBytes,
  isStoredMediaBlobPayload,
} from '../lib/curation';
import type { PayloadBlobRef, StoredMediaBlob } from '../types';

type PayloadSectionProps = {
  label: string;
  refId?: string;
  payloadCache: Record<string, unknown>;
  loadingRef: string | null;
  onLoad: (ref: string) => void;
  /** When set, used instead of default JSON.stringify for loaded payloads. */
  renderLoaded?: (data: unknown) => ReactNode;
};

/** In-memory cache of fetched media blobs keyed by `$m4trixBlob` ref. */
const mediaBlobCache = new Map<string, StoredMediaBlob>();

export function PayloadSection(props: PayloadSectionProps): ReactNode {
  const { label, refId, payloadCache, loadingRef, onLoad, renderLoaded } = props;
  const loaded = Boolean(refId && payloadCache[refId] !== undefined);
  const data = loaded && refId ? payloadCache[refId] : undefined;
  const mediaRefs = useMemo(() => (loaded ? collectMediaBlobRefs(data) : []), [data, loaded]);

  if (!refId) {
    return (
      <div className="mt-5 text-xs text-zinc-500">
        {label}: <em>no ref</em>
      </div>
    );
  }

  return (
    <div className="mt-5">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-sm font-semibold text-zinc-100">{label}</span>
        <code className="truncate font-mono text-[11px] text-zinc-500">{refId}</code>
        {!loaded && (
          <button
            type="button"
            onClick={() => onLoad(refId)}
            disabled={loadingRef === refId}
            className="glass-chip ml-auto shrink-0 rounded-full px-3 py-1 text-xs font-medium text-zinc-100 transition-colors hover:text-violet-100 disabled:cursor-wait disabled:opacity-70"
          >
            {loadingRef === refId ? 'Loading...' : 'Load JSON'}
          </button>
        )}
      </div>
      {loaded && mediaRefs.length > 0 && <MediaBlobStrip refs={mediaRefs} />}
      {loaded &&
        (renderLoaded ? (
          renderLoaded(data)
        ) : (
          <pre className="glass-well m-0 max-h-80 overflow-auto rounded-2xl p-3 font-mono text-xs leading-relaxed text-zinc-300">
            {JSON.stringify(data, null, 2)}
          </pre>
        ))}
    </div>
  );
}

export function MediaBlobStrip({ refs }: { refs: readonly PayloadBlobRef[] }): ReactNode {
  if (refs.length === 0) return null;
  return (
    <div className="mb-3 rounded-2xl border border-white/[0.07] bg-white/[0.025] p-2.5">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
        <PaperclipIcon aria-hidden="true" weight="bold" className="h-3.5 w-3.5 text-violet-300" />
        <span>Media attachments ({refs.length})</span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {refs.map((blobRef) => (
          <MediaBlobCard key={blobRef.$m4trixBlob} blobRef={blobRef} />
        ))}
      </div>
    </div>
  );
}

export function MediaBlobCard({ blobRef }: { blobRef: PayloadBlobRef }): ReactNode {
  const [blob, setBlob] = useState<StoredMediaBlob | null>(
    () => mediaBlobCache.get(blobRef.$m4trixBlob) ?? null,
  );
  const [loading, setLoading] = useState(!blob);
  const [error, setError] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [decodeError, setDecodeError] = useState(false);

  useEffect(() => {
    const cached = mediaBlobCache.get(blobRef.$m4trixBlob);
    if (cached) {
      setBlob(cached);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await client.traces.getPayload.query({ ref: blobRef.$m4trixBlob });
        if (cancelled) return;
        if (!isStoredMediaBlobPayload(res)) {
          setError('Unexpected media blob payload');
          return;
        }
        mediaBlobCache.set(blobRef.$m4trixBlob, res);
        setBlob(res);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [blobRef.$m4trixBlob]);

  const effectiveMediaType = blob?.mediaType ?? blobRef.mediaType;
  const normalizedMediaType = effectiveMediaType.toLowerCase();
  const isImage = normalizedMediaType.startsWith('image/');
  const isSvg = normalizedMediaType === 'image/svg+xml';
  const isPdf = normalizedMediaType === 'application/pdf';
  const needsBlobUrl = isPdf || isSvg || !isImage;

  useEffect(() => {
    if (!blob || !needsBlobUrl) {
      setBlobUrl(null);
      setDecodeError(false);
      return;
    }
    const safeType = isPdf ? 'application/pdf' : 'application/octet-stream';
    const url = base64ToBlobUrl(blob.data, safeType);
    setBlobUrl(url);
    setDecodeError(url === null);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [blob, isPdf, needsBlobUrl]);

  const dataUrl = blob ? `data:${blob.mediaType};base64,${blob.data}` : null;
  const filename = `${blobRef.sha256 ? blobRef.sha256.slice(0, 12) : 'attachment'}.${
    effectiveMediaType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin'
  }`;

  return (
    <div className="glass-well flex flex-col gap-2 overflow-hidden rounded-xl p-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-zinc-200">
          {isPdf ? (
            <FilePdfIcon
              aria-hidden="true"
              weight="bold"
              className="h-3.5 w-3.5 shrink-0 text-rose-300"
            />
          ) : (
            <ImageIcon
              aria-hidden="true"
              weight="bold"
              className="h-3.5 w-3.5 shrink-0 text-violet-300"
            />
          )}
          <span className="truncate">{effectiveMediaType}</span>
        </span>
        <span className="shrink-0 font-mono text-[10px] text-zinc-500 tabular-nums">
          {formatBytes(blob?.bytes ?? blobRef.bytes)}
        </span>
      </div>

      {loading && <div className="h-24 animate-pulse rounded-lg bg-white/[0.04]" />}

      {error && (
        <div className="rounded-lg bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-300">
          Failed to load media: {error}
        </div>
      )}

      {!loading && !error && blob && isImage && !isSvg && dataUrl && (
        <a
          href={dataUrl}
          target="_blank"
          rel="noreferrer"
          title="Open image in new tab"
          className="group relative block overflow-hidden rounded-lg border border-white/[0.08] bg-black/40"
        >
          <img
            src={dataUrl}
            alt={`Attachment ${effectiveMediaType}`}
            className="max-h-44 w-full object-contain transition-transform duration-200 group-hover:scale-[1.01]"
          />
        </a>
      )}

      {!loading && !error && blob && isSvg && dataUrl && (
        <div className="flex flex-col gap-1.5">
          <div className="overflow-hidden rounded-lg border border-white/[0.08] bg-black/40">
            <img
              src={dataUrl}
              alt={`Attachment ${effectiveMediaType}`}
              className="max-h-44 w-full object-contain"
            />
          </div>
          {blobUrl && (
            <a
              href={blobUrl}
              download={filename}
              className="glass-chip inline-flex w-fit items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:text-zinc-50"
            >
              <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
              Download SVG
            </a>
          )}
        </div>
      )}

      {!loading && !error && blob && isPdf && blobUrl && (
        <div className="flex flex-wrap items-center gap-1.5">
          <a
            href={blobUrl}
            target="_blank"
            rel="noreferrer"
            className="glass-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition-colors hover:text-violet-100"
          >
            <ArrowSquareOutIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            Preview PDF
          </a>
          <a
            href={blobUrl}
            download={filename}
            className="glass-chip inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:text-zinc-50"
          >
            <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
            Download
          </a>
        </div>
      )}

      {!loading && !error && blob && !isImage && !isPdf && blobUrl && (
        <a
          href={blobUrl}
          download={filename}
          className="glass-chip inline-flex w-fit items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:text-zinc-50"
        >
          <DownloadSimpleIcon aria-hidden="true" weight="bold" className="h-3 w-3" />
          Download attachment
        </a>
      )}

      {!loading && !error && blob && decodeError && (
        <div className="rounded-lg bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200">
          Unable to decode attachment payload (invalid base64 data).
        </div>
      )}
    </div>
  );
}
