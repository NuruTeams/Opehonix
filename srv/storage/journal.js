import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { root } from "../config/paths.js";
mkdirSync(join(root, "reports"), { recursive: true });
export function record(event) {
  appendFileSync(
    join(root, "reports", "server.ndjson"),
    `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`,
  );
}
