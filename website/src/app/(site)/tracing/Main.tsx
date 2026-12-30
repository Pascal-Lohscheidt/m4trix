'use client';

import type { ReactNode } from 'react';
import { useMotion } from '@/components/site/useMotion';
import { start } from './motion';

export function Main({ children }: { children: ReactNode }) {
  return (
    <main ref={useMotion(start)} className="site-tracing">
      {children}
    </main>
  );
}
