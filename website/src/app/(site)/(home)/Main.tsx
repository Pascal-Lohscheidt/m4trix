'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { PRODUCTS } from '@/components/site/products';
import { useMotion } from '@/components/site/useMotion';
import { start } from './motion';

export function Main({ children }: { children: ReactNode }) {
  const router = useRouter();

  // Old links: the products were tabs of this page, `/#tracing`.
  useEffect(() => {
    const product = PRODUCTS.find(({ href }) => href === location.hash.replace('#', '/'));
    if (product) router.replace(product.href);
  }, [router]);

  return (
    <main ref={useMotion(start)} className="site-home">
      {children}
    </main>
  );
}
