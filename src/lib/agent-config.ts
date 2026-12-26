// Workers provide the search-only client settings after authentication.
// Local Vite and standalone Node builds use their existing build-time values.
export function agentConfig() {
  const data = document.getElementById("fieldnote-client")?.textContent;
  if (data) {
    return JSON.parse(data) as {appId: string; apiKey: string; agentId: string; indexName: string};
  }
  return {
    appId: import.meta.env.VITE_ALGOLIA_APPLICATION_ID as string,
    apiKey: import.meta.env.VITE_ALGOLIA_SEARCH_API_KEY as string,
    agentId: import.meta.env.VITE_ALGOLIA_AGENT_ID as string,
    indexName: import.meta.env.VITE_ALGOLIA_TODO_INDEX || "devcon_assistant_todos",
  };
}
