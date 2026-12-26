import { registerAgentFiles } from "../server/agent-files.ts";
import prompt from "../agent-studio/system-prompt.txt";
import block from "../agent-studio/system-prompt-block.txt";
import tools from "../agent-studio/tools/client-tools.json" with { type:"json" };
import search from "../agent-studio/tools/algolia-search.json" with { type:"json" };
import memories from "../agent-studio/indices/memories.settings.json" with { type:"json" };
import messages from "../agent-studio/indices/messages.settings.json" with { type:"json" };
import todos from "../agent-studio/indices/todos.settings.json" with { type:"json" };
import products from "../agent-studio/indices/products.settings.json" with { type:"json" };

registerAgentFiles({
  "system-prompt.txt":prompt,
  "system-prompt-block.txt":block,
  "tools/client-tools.json":JSON.stringify(tools),
  "tools/algolia-search.json":JSON.stringify(search),
  "indices/memories.settings.json":JSON.stringify(memories),
  "indices/messages.settings.json":JSON.stringify(messages),
  "indices/todos.settings.json":JSON.stringify(todos),
  "indices/products.settings.json":JSON.stringify(products),
});
