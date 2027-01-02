import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createSandbox, type Sandbox } from "../testing/sandbox.ts";

describe("pilot runner", () => {
  let box: Sandbox;
  beforeEach(() => {
    box = createSandbox();
  });
  afterEach(() => rmSync(box.root, { recursive: true, force: true }));

  for (const cwd of [".", "scripts"]) {
    it(`sends nothing to an opted-out domain when started from ${cwd}`, () => {
      box.write("data/optouts.txt", "# comment\nexcluded.invalid\n");
      const result = box.run(cwd, "pilot/run.ts", "--domains", "excluded.invalid");
      assert.equal(box.network(), "");
      assert.match(result.stderr, /opt-outs 1\b/);
      assert.match(result.stderr, /GUARD VIOLATION/);
      assert.equal(result.status, 0);
    });

    it(`writes to scripts/out/pilot by default when started from ${cwd}`, () => {
      box.write("data/optouts.txt", "# comment only\n");
      const input = box.write("empty.txt", "");
      const result = box.run(cwd, "pilot/run.ts", "--input", input);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /opt-outs 0\b/);
      assert.ok(existsSync(join(box.root, "scripts/out/pilot/results.csv")));
    });
  }

  it("does reach for the network when the domain is not opted out", () => {
    box.write("data/optouts.txt", "excluded.invalid\n");
    box.run("scripts", "pilot/run.ts", "--domains", "other.invalid");
    assert.match(box.network(), /other\.invalid/);
  });

  it("stops before any request when the default opt-out list is missing", () => {
    const result = box.run("scripts", "pilot/run.ts", "--domains", "other.invalid");
    assert.equal(box.network(), "");
    assert.match(result.stderr, /ENOENT/);
    assert.notEqual(result.status, 0);
  });

  it("resolves an explicit --optouts against the current directory", () => {
    box.write("data/optouts.txt", "");
    box.write("scripts/mine.txt", "excluded.invalid\n");
    const args = ["--domains", "excluded.invalid", "--optouts", "mine.txt"];
    assert.match(box.run("scripts", "pilot/run.ts", ...args).stderr, /opt-outs 1\b/);

    const missing = box.run(".", "pilot/run.ts", ...args);
    assert.match(missing.stderr, /ENOENT/);
    assert.notEqual(missing.status, 0);
    assert.equal(box.network(), "");
  });
});
