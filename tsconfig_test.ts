/**
 * Tests for `tsconfig.json`.
 *
 * Deno finds a package of the workspace by the `name` and the `exports` of its
 * `deno.json`. Node.js and Bun find it by the `paths` of `tsconfig.json`. The
 * two lists are written by hand: an entry point that only the first one has is
 * imported on Deno, and not found on the two others.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

function read_json(name: string): Record<string, unknown> {
  const path = fileURLToPath(new URL(name, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8"));
}

/** What `deno.json` gives: each specifier, and the file it stands for. */
function entry_points(): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  const { workspace } = read_json("./deno.json") as { workspace: string[] };
  for (const folder of workspace) {
    const { name, exports } = read_json(`${folder}/deno.json`) as {
      name: string;
      exports: string | Record<string, string>;
    };
    const files = typeof exports === "string" ? { ".": exports } : exports;
    for (const [entry, file] of Object.entries(files)) {
      // "./di" of "@chojs/core" in "./core" is "@chojs/core/di", and its
      // file "./di/mod.ts" is "./core/di/mod.ts"
      found[name + entry.slice(1)] = [`${folder}/${file.slice(2)}`];
    }
  }
  return found;
}

describe("tsconfig.json", () => {
  it("has the path of every entry point of the workspace, and no other", () => {
    const { compilerOptions } = read_json("./tsconfig.json") as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    const sorted = (paths: Record<string, string[]>) =>
      Object.entries(paths).sort(([a], [b]) => a < b ? -1 : 1);
    assert.deepEqual(sorted(compilerOptions.paths), sorted(entry_points()));
  });
});
