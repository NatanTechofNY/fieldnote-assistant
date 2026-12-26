import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

// On Node, preserve custom paths used by the CLI and tests. The Worker has no
// repository at runtime, so its entry point supplies the checked-in resources.
const embedded = new Map<string,string>();

export function registerAgentFiles(files: Record<string, string>) {
  for (const [file, value] of Object.entries(files)) embedded.set(resolve("agent-studio",file),value);
}

export async function readAgentFile(path: string, encoding: "utf8") {
  return embedded.get(resolve(path)) ?? readFile(path,encoding);
}
