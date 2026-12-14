/**
 * The stdio bridge for AI apps on this computer (out/main/mcp.js): Claude Desktop and Code,
 * Cursor, Gemini CLI, Codex and other MCP clients start it, with this app's binary as Node
 * (`ELECTRON_RUN_AS_NODE=1`), as a local MCP server. Settings → AI apps on this computer
 * shows the exact command. See packages/hub/src/bridge.ts.
 */
import { fileURLToPath } from 'node:url';
import { bridgeArgs, runBridge, spawnHubProcess } from '@workspace/hub/bridge';
import { defaultHubDir } from '@workspace/hub/paths';

try {
  const args = bridgeArgs(process.argv.slice(2));
  const hubScript = fileURLToPath(new URL('./hub.js', import.meta.url));
  await runBridge({ dir: defaultHubDir(), ...args, spawnHub: () => spawnHubProcess(hubScript) });
  process.exit(0);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
