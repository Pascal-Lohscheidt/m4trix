// #region connect
import { mcpTools } from '@m4trix/core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const client = new Client(
  { name: 'my-app', version: '1.0.0' },
  {
    // The server says that its tools have changed: ask for them again.
    listChanged: { tools: { autoRefresh: false, onChanged: () => github.refresh() } },
  },
);

export const github = mcpTools(client, {
  prefix: 'github', // the model sees `github_create_issue`
  include: ['list_issues', 'get_issue', 'create_issue'], // nothing else, whatever the server adds
  rerunAfterCrash: (name) => name !== 'create_issue', // not twice, also when your server dies
});

await client.connect(
  new StreamableHTTPClientTransport(new URL('https://api.githubcopilot.com/mcp/'), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } },
  }),
);
// #endregion connect
