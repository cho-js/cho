/**
 * Tests for the steps: `run` runs real programs, in a temporary folder.
 *
 * The installation is not run here: it downloads packages. It is a command
 * like the others, and `tools/pty.sh` and the release are where it is seen.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { capture } from "@chojs/core/utils/test_utils";
import { isChoError } from "@chojs/command";
import {
  GIT_INIT,
  INSTALL,
  print_dry_run,
  run,
  run_program,
  run_steps,
  spawn_plan,
} from "./steps.ts";
import { with_folder } from "./testing.ts";

describe("run", () => {
  it("is true for a program that succeeds, in the folder it is given", () =>
    with_folder(async (folder) => {
      // git is on the machine of whoever works on this repository
      assert.equal(await run(GIT_INIT, folder), true);
      assert.equal(existsSync(join(folder, ".git")), true);
    }));

  it("is false for a program that fails", () =>
    with_folder(async (folder) => {
      // `false` does nothing, and fails
      assert.equal(await run("false", folder), false);
    }));

  it("is false for a program that is not installed, and throws nothing", () =>
    with_folder(async (folder) => {
      assert.equal(await run("cho-no-such-program --version", folder), false);
    }));
});

describe("run_steps", () => {
  it("runs each step under a line that names it, and gives the ones that failed", () =>
    with_folder(async (folder) => {
      const { result, output } = await capture(() =>
        run_steps(["false", GIT_INIT, "cho-no-such-program"], folder)
      );
      // a step that fails does not stop the next one
      assert.deepEqual(result, ["false", "cho-no-such-program"]);
      assert.deepEqual(output.log, [
        "Running false",
        `Running ${GIT_INIT}`,
        "Running cho-no-such-program",
      ]);
      assert.equal(existsSync(join(folder, ".git")), true);
    }));
});

describe("spawn_plan", () => {
  const ARGS = ["tsx", "main.ts", "Ada Lovelace"];

  it("starts a program as it is, with its arguments as they are", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      assert.deepEqual(spawn_plan("deno", ["run", "a b"], platform), {
        program: "deno",
        args: ["run", "a b"],
        shell: false,
      });
    }
    // npx is a program too, where it is not Windows
    assert.deepEqual(spawn_plan("npx", ARGS, "linux"), {
      program: "npx",
      args: ARGS,
      shell: false,
    });
  });

  it("gives npm and npx to a shell on Windows, each argument as it takes one", () => {
    assert.deepEqual(spawn_plan("npx", ARGS, "win32"), {
      program: "npx",
      args: ["tsx", "main.ts", '^^^"Ada^^^ Lovelace^^^"'],
      shell: true,
    });
    assert.deepEqual(spawn_plan("npm", ["install"], "win32"), {
      program: "npm",
      args: ["install"],
      shell: true,
    });
    // a plain word is left as it is: a flag, a path of Windows
    assert.deepEqual(
      spawn_plan("npx", ["--name=a", "C:\\work\\main.ts", ""], "win32").args,
      ["--name=a", "C:\\work\\main.ts", '^^^"^^^"'],
    );
  });

  it("writes an argument so that the shell of Windows reads nothing of it", () => {
    // Each is what cross-spawn writes for a script (a batch file): the shell
    // reads the line, then the script reads its arguments again.
    const words: [string, string][] = [
      // a quote does not end the argument, and what follows is no command
      ['say "hi"', '^^^"say^^^ \\^^^"hi\\^^^"^^^"'],
      [
        'say "hi" & calc',
        '^^^"say^^^ \\^^^"hi\\^^^"^^^ ^^^&^^^ calc^^^"',
      ],
      ["(x)|y>z", '^^^"^^^(x^^^)^^^|y^^^>z^^^"'],
      ["a,b", '^^^"a^^^,b^^^"'],
      ["100%", '^^^"100^^^%^^^"'],
      // a backslash before a quote, or at the end, is doubled for the program
      ["C:\\my dir\\", '^^^"C:\\my^^^ dir\\\\^^^"'],
      ['a\\"b', '^^^"a\\\\\\^^^"b^^^"'],
    ];
    for (const [word, written] of words) {
      assert.deepEqual(spawn_plan("npx", [word], "win32").args, [written]);
    }
    // only for a script of Windows: elsewhere no shell reads the arguments
    assert.deepEqual(spawn_plan("npx", ['say "hi" & calc'], "linux"), {
      program: "npx",
      args: ['say "hi" & calc'],
      shell: false,
    });
    assert.equal(spawn_plan("deno", ['say "hi" & calc'], "win32").shell, false);
  });

  it("copies the arguments: the list it was given is not the one it gives", () => {
    const plan = spawn_plan("deno", ARGS);
    assert.deepEqual(plan.args, ARGS);
    assert.notEqual(plan.args, ARGS);
  });
});

describe("run_program", () => {
  it("gives the exit code of the program", () =>
    with_folder(async (folder) => {
      assert.equal(await run_program("sh", ["-c", "exit 0"], folder), 0);
      assert.equal(await run_program("sh", ["-c", "exit 3"], folder), 3);
    }));

  it("runs it in the folder, with each argument as it is", () =>
    with_folder(async (folder) => {
      // `$1` is one argument, with its space, and `$2` is not a flag of sh
      const script = 'test "$1" = "a b" && test "$2" = "--watch" && ' +
        "touch here.txt";
      assert.equal(
        await run_program("sh", ["-c", script, "sh", "a b", "--watch"], folder),
        0,
      );
      assert.equal(existsSync(join(folder, "here.txt")), true);
    }));

  // Windows has no signals: a program that is ended there has an exit code.
  it("gives 128 and the number of the signal that ended the program", {
    skip: process.platform === "win32",
  }, () =>
    with_folder(async (folder) => {
      // the shell ends itself, as Ctrl+C would end it
      assert.equal(
        await run_program("sh", ["-c", "kill -INT $$"], folder),
        130,
      );
    }));

  // The program asks its parent, this process, to end: the request comes
  // back to it. Without that, the signal would end the tests.
  for (const [signal, code] of [["TERM", 7], ["HUP", 8]] as const) {
    it(`passes SIG${signal} to the program`, {
      skip: process.platform === "win32",
    }, () =>
      with_folder(async (folder) => {
        const script =
          `trap 'exit ${code}' ${signal}; kill -${signal} $PPID; ` +
          "i=0; while [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; exit 1";
        assert.equal(await run_program("sh", ["-c", script], folder), code);
      }));
  }

  // A machine that is busy gives the program time to send its signal before
  // the next line of `cho` runs: a listener that is slow to add stands for
  // it. One added after the program started would come too late, and the
  // signal would end the tests.
  it("listens to the signals before it starts the program", {
    skip: process.platform === "win32",
  }, () =>
    with_folder(async (folder) => {
      const on = process.on;
      process.on = function (
        this: typeof process,
        ...args: Parameters<typeof on>
      ) {
        const end = Date.now() + 200;
        while (Date.now() < end) {
          // wait, and let nothing else run
        }
        return Reflect.apply(on, this, args);
      } as typeof on;
      const script = "trap 'exit 9' HUP; kill -HUP $PPID; " +
        "i=0; while [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; exit 1";
      let running: Promise<number>;
      try {
        running = run_program("sh", ["-c", script], folder);
      } finally {
        process.on = on;
      }
      assert.equal(await running, 9);
    }));

  it("rejects for a program that is not installed: CHO_CLI_NOT_STARTED", () =>
    with_folder(async (folder) => {
      await assert.rejects(
        run_program("cho-no-such-program", ["--version"], folder),
        (error) =>
          isChoError(error, "CHO_CLI_NOT_STARTED") &&
          error.message.startsWith("Could not start cho-no-such-program: ") &&
          error.message.endsWith("Is it installed?"),
      );
    }));
});

describe("print_dry_run", () => {
  it("prints the files that would be written, and the steps that would run", async () => {
    const { output } = await capture(() =>
      print_dry_run([
        { kind: "folder", path: "libs" },
        { kind: "create", path: "libs/mod.ts", text: "" },
        { kind: "update", path: "cho.json", text: "" },
      ], ["npm install"])
    );
    assert.deepEqual(output.log, [
      "Dry run: nothing is written, and nothing is run.",
      "\n  create  libs/mod.ts\n  update  cho.json\n",
      "Would run npm install",
    ]);
  });
});

describe("the commands of the steps", () => {
  it("install with the program of each runtime", () => {
    assert.deepEqual(INSTALL, {
      deno: "deno install",
      node: "npm install",
      bun: "bun install",
    });
  });

  it("make a repository, and no commit", () => {
    assert.equal(GIT_INIT, "git init --quiet");
  });
});
