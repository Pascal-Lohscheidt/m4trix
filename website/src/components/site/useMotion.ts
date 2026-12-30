'use client';

import { useEffect, useRef } from 'react';
import { arrive, createKit, type Kit } from '@/lib/site/kit';

/**
 * Brings the HTML of a page to life: `start` gets a kit for the element with the returned ref, and
 * everything it began stops when the page goes away.
 */
export function useMotion(start: (kit: Kit) => void) {
  const ref = useRef<HTMLElement>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `start` is a function of the module
  useEffect(() => {
    let kit: Kit | undefined;
    // One frame later: in development React mounts twice, and the motion must begin only once.
    const id = requestAnimationFrame(() => {
      if (!ref.current) return;
      kit = createKit(ref.current);
      start(kit);
      arrive(kit);
      // The motion changes heights, so a link into the page has to find its place again.
      const target = location.hash && document.getElementById(location.hash.slice(1));
      if (target) target.scrollIntoView({ block: 'start' });
    });
    return () => {
      cancelAnimationFrame(id);
      kit?.dispose();
    };
  }, []);

  return ref;
}
