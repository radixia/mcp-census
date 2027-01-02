import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createSandbox, type Sandbox } from "../testing/sandbox.ts";

const DATE = "2000-01-01";
const UNIVERSE = "data/universe/R-registry-2026-08-05.csv";
const HEADER = "apex,kind,evidence,server_count,foreign_hosted";

const row = (apex: string) =>
  JSON.stringify({
    apex,
    methodologyVersion: "0.0.0",
    candidatesVersion: "0",
    checks: [],
    score: { assessed: true, score: 0, band: "none" },
  });

describe("release", () => {
  let box: Sandbox;
  let jsonl: string;
  const dir = () => join(box.root, "data/releases", DATE);
  const read = (file: string) => readFileSync(join(dir(), file), "utf8");
  const release = (cwd: string) =>
    box.run(cwd, "export/release.ts", "--jsonl", jsonl, "--date", DATE);

  beforeEach(() => {
    box = createSandbox();
    const apexes = ["kept.invalid", "gone.invalid", "sub.Gone.invalid", "notgone.invalid"];
    jsonl = box.write("results.jsonl", `${apexes.map(row).join("\n")}\n`);
    // One opted-out name was never measured: it is in the population only.
    const population = [...apexes, "unmeasured.gone.invalid"];
    box.write(UNIVERSE, `${[HEADER, ...population.map((a) => `${a},org,x,1,0`)].join("\n")}\n`);
  });
  afterEach(() => rmSync(box.root, { recursive: true, force: true }));

  for (const cwd of [".", "scripts"]) {
    it(`leaves opted-out names out of every file when started from ${cwd}`, () => {
      box.write("data/optouts.txt", "# comment\nGone.invalid # by email\n");
      const result = release(cwd);
      assert.equal(result.status, 0, result.stderr);

      const files = readdirSync(dir());
      assert.ok(files.includes("census.csv") && files.includes("universe.csv"));
      for (const file of files) {
        assert.doesNotMatch(read(file), /(^|[^a-z])gone\.invalid/im, file);
      }
      assert.equal(
        read("universe.csv"),
        `${HEADER}\nkept.invalid,org,x,1,0\nnotgone.invalid,org,x,1,0\n`,
      );
      assert.equal(JSON.parse(read("summary.json")).domains, 2);
      assert.match(read("README.md"), /\| Removed on opt-out \| 3 \|/);
    });
  }

  it("copies the universe byte for byte when nobody has opted out", () => {
    box.write("data/optouts.txt", "# comment only\n");
    assert.equal(release("scripts").status, 0);
    assert.equal(read("universe.csv"), readFileSync(join(box.root, UNIVERSE), "utf8"));
    assert.match(read("README.md"), /\| Removed on opt-out \| 0 \|/);
  });

  it("stops without writing anything when the opt-out list is missing", () => {
    const result = release("scripts");
    assert.match(result.stderr, /ENOENT.*optouts\.txt/);
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(dir()), false);
  });
});
