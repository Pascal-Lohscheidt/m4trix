import { redirect } from 'next/navigation';
import { ExampleShell } from '@/components/examples/example-shell';
import { SseChat } from './sse-chat';

type SseExamplePageProps = { searchParams: Promise<{ chat?: string }> };

/** The id of the chat is in the address, so a reload or a link shows it again. */
export default async function SseExamplePage({ searchParams }: SseExamplePageProps) {
  const { chat } = await searchParams;
  if (!chat) redirect(`/sse?chat=${crypto.randomUUID()}`);

  return (
    <ExampleShell
      currentPath="/sse"
      title="Core Example: SSE"
      description="A loop agent with tools and approvals, streamed over a plain SSE endpoint."
    >
      <SseChat key={chat} chatId={chat} />
    </ExampleShell>
  );
}
