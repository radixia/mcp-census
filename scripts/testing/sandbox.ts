/**
 * A throwaway copy of `scripts/` beside a synthetic `data/`, so a test can
 * exercise the default paths without reading or writing the real ones.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPTS = fileURLToPath(new URL("..", import.meta.url));

/** Any attempt to reach the network is recorded, then ends the process. */
const NO_NETWORK = `
import { appendFileSync } from "node:fs";
import { Resolver } from "node:dns/promises";
const stop = (what) => {
  appendFileSync(process.env.NETWORK_LOG, what + "\\n");
  process.exit(99);
};
globalThis.fetch = (url) => stop("fetch " + url);
Resolver.prototype.resolveTxt = (name) => stop("dns " + name);
`;

export interface Sandbox {
  readonly root: string;
  write(path: string, text: string): string;
  run(cwd: string, script: string, ...args: string[]): { status: number | null; stderr: string };
  /** One line per attempted request or lookup. */
  network(): string;
}

export function createSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "mcpc-"));
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  for (const entry of ["package.json", "pilot", "export"]) {
    cpSync(join(SCRIPTS, entry), join(scripts, entry), { recursive: true });
  }
  symlinkSync(join(SCRIPTS, "node_modules"), join(scripts, "node_modules"), "dir");

  const write = (path: string, text: string) => {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    return full;
  };
  const preload = write("no-network.mjs", NO_NETWORK);
  const log = write("network.log", "");

  return {
    root,
    write,
    run: (cwd, script, ...args) =>
      spawnSync(
        process.execPath,
        ["--import", pathToFileURL(preload).href, join(scripts, script), ...args],
        { cwd: join(root, cwd), encoding: "utf8", env: { ...process.env, NETWORK_LOG: log } },
      ),
    network: () => readFileSync(log, "utf8"),
  };
}
