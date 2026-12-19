import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

// Installation is explicit here because dependency lifecycle scripts may be disabled.
// The adapter also checks the exact native release on first start.
const require = createRequire(import.meta.url);
try {
  const installer = require.resolve("@agent-wechat/cli/scripts/native-install.mjs");
  const result = spawnSync(process.execPath, [installer], { stdio: "inherit" });
  if (result.status !== 0) {
    console.warn("Native wx installation was deferred. Puppet startup will retry; for offline use set AGENT_WECHAT_NATIVE_BINARY.");
  }
} catch (error) {
  console.warn(`Native wx installation was deferred: ${error.message}`);
}
