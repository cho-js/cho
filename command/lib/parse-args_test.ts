/**
 * Tests for `parse-args.ts`: the copy of `parseArgs` of `@std/cli`. They hold
 * what the copy is relied on for, and what was changed in it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "./parse-args.ts";

describe("parseArgs, as the library it is copied from", () => {
  it("reads flags, values and positionals", () => {
    assert.deepEqual(
      parseArgs(["copy", "a.txt", "--force", "--mode=644", "-v", "--out", "b"]),
      { _: ["copy", "a.txt"], force: true, mode: 644, v: true, out: "b" },
    );
  });

  it("reads a group of short flags, and a value written next to one", () => {
    assert.deepEqual(parseArgs(["-abc"]), { _: [], a: true, b: true, c: true });
    assert.deepEqual(parseArgs(["-n5"]), { _: [], n: 5 });
    assert.deepEqual(parseArgs(["-o=dir"]), { _: [], o: "dir" });
  });

  it("types a declared flag as it is declared", () => {
    assert.deepEqual(
      parseArgs(["--mode", "644", "--force", "x"], {
        string: ["mode"],
        boolean: ["force"],
      }),
      { _: ["x"], mode: "644", force: true },
    );
    assert.deepEqual(
      parseArgs(["--tag", "a", "--tag", "b"], { collect: ["tag"] }),
      { _: [], tag: ["a", "b"] },
    );
    assert.deepEqual(
      parseArgs(["--no-color"], { boolean: ["color"], negatable: ["color"] }),
      { _: [], color: false },
    );
  });

  it("gives every name of a flag its value", () => {
    assert.deepEqual(
      parseArgs(["-o", "dir"], { string: ["out"], alias: { o: "out" } }),
      { _: [], o: "dir", out: "dir" },
    );
  });

  it("leaves what comes after -- as it is", () => {
    assert.deepEqual(parseArgs(["a", "--", "--force", "-5"]), {
      _: ["a", "--force", "-5"],
    });
    assert.deepEqual(parseArgs(["a", "--", "-x"], { "--": true }), {
      _: ["a"],
      "--": ["-x"],
    });
  });

  it("keeps the positionals as strings when asked", () => {
    assert.deepEqual(parseArgs(["007", "1e3"], { string: ["_"] }), {
      _: ["007", "1e3"],
    });
    assert.deepEqual(parseArgs(["007"]), { _: [7] });
  });

  it("does not write to a prototype", () => {
    const args = parseArgs([
      "--__proto__.polluted",
      "yes",
      "--constructor.x=1",
    ]);
    assert.equal(({} as { polluted?: unknown }).polluted, undefined);
    assert.equal(Object.getPrototypeOf(args), Object.prototype);
  });
});

describe("parseArgs, what is changed in the copy", () => {
  it("takes an empty word as the value of the flag before it", () => {
    assert.deepEqual(parseArgs(["--mode", "", "x"], { string: ["mode"] }), {
      _: ["x"],
      mode: "",
    });
    assert.deepEqual(parseArgs(["-m", "", "x"], { string: ["m"] }), {
      _: ["x"],
      m: "",
    });
    // a flag that is not declared takes the word that follows it
    assert.deepEqual(parseArgs(["--mode", "", "x"]), { _: ["x"], mode: "" });
    // a boolean flag takes no word: the empty one is a positional
    assert.deepEqual(parseArgs(["--force", "", "x"], { boolean: ["force"] }), {
      _: ["", "x"],
      force: true,
    });
  });

  it("reads -f=false of a boolean flag as false", () => {
    assert.deepEqual(parseArgs(["-f=false"], { boolean: ["f"] }), {
      _: [],
      f: false,
    });
    assert.deepEqual(
      parseArgs(["-f=false"], { boolean: ["force"], alias: { f: "force" } }),
      { _: [], f: false, force: false },
    );
    assert.deepEqual(parseArgs(["-f=true"], { boolean: ["f"] }), {
      _: [],
      f: true,
    });
    // as the long form does
    assert.deepEqual(parseArgs(["--force=false"], { boolean: ["force"] }), {
      _: [],
      force: false,
    });
    // a flag that is not boolean keeps the text
    assert.deepEqual(parseArgs(["-f=false"], { string: ["f"] }), {
      _: [],
      f: "false",
    });
  });

  it("reads a negative number as a positional, not as a flag", () => {
    assert.deepEqual(parseArgs(["add", "-5", "3"]), { _: ["add", -5, 3] });
    assert.deepEqual(parseArgs(["-1.5", "-2e3"], { string: ["_"] }), {
      _: ["-1.5", "-2e3"],
    });
    assert.deepEqual(parseArgs(["-v", "-5"], { boolean: ["v"] }), {
      _: [-5],
      v: true,
    });
  });

  it("gives a negative number to the flag before it", () => {
    assert.deepEqual(parseArgs(["--offset", "-5"], { string: ["offset"] }), {
      _: [],
      offset: "-5",
    });
    assert.deepEqual(parseArgs(["-o", "-5", "x"], { string: ["o"] }), {
      _: ["x"],
      o: "-5",
    });
    assert.deepEqual(parseArgs(["--offset", "-5"]), { _: [], offset: -5 });
    // another flag is still not a value
    assert.deepEqual(parseArgs(["--offset", "-v"], { string: ["offset"] }), {
      _: [],
      offset: "",
      v: true,
    });
  });

  it("keeps a flag that is a digit when it is declared", () => {
    assert.deepEqual(parseArgs(["-1"], { boolean: ["1"] }), { _: [], 1: true });
    assert.deepEqual(
      parseArgs(["-1"], { boolean: ["one"], alias: { 1: "one" } }),
      { _: [], 1: true, one: true },
    );
  });
});
