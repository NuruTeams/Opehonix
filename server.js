import { startServers } from "./srv/index.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./srv/config/paths.js";
const result = await startServers();
if (result.error) {
  process.stderr.write(result.error.message + "\n");
  process.exitCode = 1;
} else {
  writeFileSync(join(root, "reports/server.pid"), String(process.pid));
  process.stdout.write("Phoenix Local started\n");
}
