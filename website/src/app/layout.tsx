import clsx from 'clsx';
import type { Metadata } from 'next';
import localFont from 'next/font/local';

import CookieNotice from '@/components/CookieNotice';
import '@/styles/tailwind.css';

// Fonts are committed to the repo: neither visitors nor builds contact Google Fonts.
const inter = localFont({
  src: '../fonts/inter.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-inter',
});

const jetbrainsMono = localFont({
  src: '../fonts/jetbrains-mono.woff2',
  weight: '100 800',
  display: 'swap',
  variable: '--font-jetbrains-mono',
});

const lexend = localFont({
  src: '../fonts/lexend.woff2',
  display: 'swap',
  variable: '--font-lexend',
});

export const metadata: Metadata = {
  title: {
    template: '%s | m4trix',
    default: 'm4trix tracing: agent tracing without the platform',
  },
  description:
    'Open-source tracing for LangGraph and LangChain. Traces stay in your files or your AWS account, with a local viewer and an MCP server for coding agents.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      data-mode="dark"
      data-pkg="tracing"
      className={clsx('h-full', inter.variable, lexend.variable, jetbrainsMono.variable)}
      suppressHydrationWarning
    >
      <body className="flex min-h-full antialiased">
        {children}
        <CookieNotice />
      </body>
    </html>
  );
}
