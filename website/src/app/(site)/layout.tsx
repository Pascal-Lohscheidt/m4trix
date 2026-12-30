import localFont from 'next/font/local';
import type { ReactNode } from 'react';
import { Footer } from '@/components/site/Footer';
import { Nav } from '@/components/site/Nav';
import './site.css';

const geist = localFont({
  src: '../../fonts/geist.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-geist',
});

const geistMono = localFont({
  src: '../../fonts/geist-mono.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-geist-mono',
});

/** The home page and the three product pages. The docs have their own layout. */
export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className={`site ${geist.variable} ${geistMono.variable}`}>
      <Nav />
      {children}
      <Footer />
    </div>
  );
}
