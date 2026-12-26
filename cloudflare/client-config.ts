// Only these four client settings belong in the authenticated application shell.
// Build jobs have no need for production credentials or access to the database.
export interface ClientBindings {
  VITE_ALGOLIA_APPLICATION_ID?: string;
  VITE_ALGOLIA_SEARCH_API_KEY?: string;
  VITE_ALGOLIA_AGENT_ID?: string;
  VITE_ALGOLIA_TODO_INDEX?: string;
}

export function applicationShell(html: string, env: ClientBindings): string {
  const config = {
    appId: env.VITE_ALGOLIA_APPLICATION_ID,
    apiKey: env.VITE_ALGOLIA_SEARCH_API_KEY,
    agentId: env.VITE_ALGOLIA_AGENT_ID,
    indexName: env.VITE_ALGOLIA_TODO_INDEX,
  };
  if (!Object.values(config).every(Boolean) || !html.includes("</head>")) {
    throw new Error("Incomplete application shell");
  }
  const json = JSON.stringify(config).replaceAll("<", "\\u003c");
  return html.replace("</head>", () =>
    '<script type="application/json" id="fieldnote-client">' + json + "</script></head>");
}
