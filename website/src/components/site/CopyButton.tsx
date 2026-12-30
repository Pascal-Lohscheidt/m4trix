'use client';

import { useEffect, useState } from 'react';

/** A command that copies itself. */
export function CopyButton({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(id);
  }, [copied]);

  return (
    <button
      type="button"
      className={`btn g mono ${copied ? 'ok' : ''}`.trim()}
      title="Copy"
      onClick={() => {
        navigator.clipboard?.writeText(command).then(
          () => setCopied(true),
          () => {},
        );
      }}
    >
      {command}
    </button>
  );
}
