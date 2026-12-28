import type { ReactNode } from 'react';
import { PinwheelMark } from './marks';
import './og-copy.css';

/**
 * Left half of a link preview image, for a dark 1200 × 630 `<Frame>`: the logo (with a `section`
 * behind a divider), the headline and one line under it.
 */
export function OgCopy({
  section,
  sub,
  children,
}: {
  section?: string;
  sub: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className="dv-og-logo">
        <PinwheelMark size={66} weight={8} aria-hidden />
        <span className="dv-og-wordmark">
          <em>m</em>4trix
        </span>
        {section ? <span className="dv-og-section">{section}</span> : null}
      </div>
      <div className="dv-og-copy">
        <div className="dv-og-headline">{children}</div>
        <div className="dv-og-sub">{sub}</div>
      </div>
    </>
  );
}
