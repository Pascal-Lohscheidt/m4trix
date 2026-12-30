'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { GITHUB_REPO } from '@/lib/docs/site';
import { Icon } from './Icon';
import { PRODUCTS } from './products';
import { vars } from './vars';

export function Nav() {
  const pathname = usePathname();
  return (
    <nav className="nav" aria-label="Main">
      <Link className="brand" href="/" aria-label="m4trix home">
        <Icon name="mark" size={24} />
        <span>m4trix</span>
      </Link>
      <div className="sw">
        {PRODUCTS.map(({ href, label, color }) => (
          <Link
            key={href}
            href={href}
            aria-current={pathname === href ? 'page' : undefined}
            style={vars({ '--c': color })}
          >
            {label}
          </Link>
        ))}
      </div>
      <div className="r">
        <Link href="/docs">Docs</Link>
        <a href={GITHUB_REPO}>GitHub</a>
      </div>
    </nav>
  );
}
