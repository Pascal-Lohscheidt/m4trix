import Link from 'next/link';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { Chat } from './chat';

type Props = { searchParams: Promise<{ chat?: string }> };

export default function Page({ searchParams }: Props) {
  return (
    <main>
      <Link href="/">New chat</Link>
      <Suspense>
        <CurrentChat searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

/** The chat in the address. Without one, a new chat with an address of its own. */
async function CurrentChat({ searchParams }: Props) {
  const { chat } = await searchParams;
  if (chat) return <Chat id={chat} />;
  await connection(); // so that every visitor gets another id
  redirect(`/?chat=${crypto.randomUUID()}`);
}
