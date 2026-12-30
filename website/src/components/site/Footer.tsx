import Link from 'next/link';
import { GITHUB_REPO, IMPRINT_HREF } from '@/lib/docs/site';
import { PRODUCTS } from './products';

export function Footer() {
  return (
    <footer className="foot">
      <div>
        <Link href="/">m4trix</Link>
        <p>
          Open source under MIT. Some servers were harmed in testing.
          <br />
          Website design heavily inspired by <a href="https://t3.codes">T3 Code</a> 😉
        </p>
      </div>
      <div>
        {PRODUCTS.map(({ href, label }) => (
          <Link key={href} href={href}>
            {label}
          </Link>
        ))}
        <Link href="/docs">Docs</Link>
        <a href={GITHUB_REPO}>GitHub</a>
        <a href={IMPRINT_HREF}>Impressum &amp; Datenschutz</a>
      </div>
    </footer>
  );
}
