import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const dataDir = resolve(root, "srv/data");
export const ports = [80, 3000, 3004, 3101, 3333, 3334];
