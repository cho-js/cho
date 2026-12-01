/**
 * The runner: asks a question on a terminal. It draws what the question
 * shows, gives it each key, and draws again, until there is an answer.
 *
 * It is the only part that writes escape codes to move the cursor. A frame is
 * redrawn from its first row: the cursor goes up to it, the screen is erased
 * from there, and the lines are written again.
 *
 * Whatever ends a question (an answer, a cancel, an error), the terminal is
 * put back as it was: the keys are no longer read, and the cursor is shown.
 *
 * @module
 */

import { prompt_error } from "./errors.ts";
import { type Frame, is_ctrl, type Question } from "./question.ts";
import { CODES, make_style, MARKS, width_of } from "./style.ts";
import type { ChoPromptKey, ChoPromptTerminal } from "./types.ts";

/** The terminals that have an open question. */
const busy = new WeakSet<ChoPromptTerminal>();

/**
 * The keys that were typed ahead on a terminal: they came while a question
 * was open, after the key that answered it. The next question of the
 * terminal starts with them, as a terminal gives what is typed to whoever
 * reads next.
 */
const ahead = new WeakMap<ChoPromptTerminal, ChoPromptKey[]>();

/**
 * Ask a question on a terminal.
 *
 * @typeParam S The state of the question.
 * @typeParam T The type of its answer.
 * @param terminal The terminal.
 * @param caller The function that was called, for the errors: `"text()"`.
 * @param question The question.
 * @returns The answer.
 * @throws {ChoError} (as a rejection) `CHO_PROMPT_NO_TERMINAL` when the
 *   terminal is not interactive; `CHO_PROMPT_BUSY` when it has an open
 *   question; `CHO_PROMPT_CANCELLED` when the question is cancelled. What
 *   the check of an answer throws is rejected as it is.
 */
export function ask<S, T>(
  terminal: ChoPromptTerminal,
  caller: string,
  question: Question<S, T>,
): Promise<T> {
  const asked = `${caller}: "${question.message}"`;
  if (!terminal.interactive) {
    return Promise.reject(prompt_error(
      "CHO_PROMPT_NO_TERMINAL",
      `${asked} cannot be asked: there is no terminal to answer on. Check isInteractive() first, and take the answer from a flag or a default`,
    ));
  }
  if (busy.has(terminal)) {
    return Promise.reject(prompt_error(
      "CHO_PROMPT_BUSY",
      `${asked} cannot be asked while another question is open: await each question before the next one`,
    ));
  }
  busy.add(terminal);

  const style = make_style(terminal.colors);
  let state = question.start();
  /** The rows between the first row of the frame and the cursor. */
  let below = 0;
  let hidden = false;

  /** What takes the cursor to the first row of the frame, and erases it. */
  const erase = () => CODES.start + CODES.up(below) + CODES.erase;

  const draw = (frame: Frame) => {
    const columns = Math.max(1, terminal.columns);
    const rows = frame.lines.map((line) =>
      Math.max(1, Math.ceil(width_of(line) / columns))
    );
    const rows_before = (line: number) =>
      rows.slice(0, line).reduce((sum, count) => sum + count, 0);
    const total = rows_before(rows.length);
    let out = erase() + frame.lines.join(CODES.line);
    if (frame.cursor) {
      const row = rows_before(frame.cursor.line) +
        Math.floor(frame.cursor.column / columns);
      out += CODES.start + CODES.up(total - 1 - row) +
        CODES.right(frame.cursor.column % columns);
      below = row;
      if (hidden) {
        out += CODES.show;
        hidden = false;
      }
    } else {
      below = total - 1;
      if (!hidden) {
        out = CODES.hide + out;
        hidden = true;
      }
    }
    terminal.write(out);
  };

  return new Promise<T>((resolve, reject) => {
    let close: (() => void) | undefined;
    let ended = false;
    /** The keys that wait: they are handled one after the other. */
    const keys: ChoPromptKey[] = [];
    /** Set while the keys are handled: a check may take time. */
    let handling: Promise<void> | undefined;

    /** Keep keys for the next question of the terminal. */
    const keep = (typed: ChoPromptKey[]) => {
      if (typed.length > 0) {
        ahead.set(terminal, [...(ahead.get(terminal) ?? []), ...typed]);
      }
    };

    /** End the question: its last line, and the terminal put back. */
    const end = (line: string | undefined, settle: () => void) => {
      if (ended) {
        return;
      }
      ended = true;
      // Before the answer is given: the next question may be asked at once.
      keep(keys.splice(0));
      try {
        terminal.write(
          (line === undefined ? CODES.start : erase() + line) + CODES.line +
            (hidden ? CODES.show : ""),
        );
      } finally {
        busy.delete(terminal);
        try {
          close?.();
        } finally {
          settle();
        }
      }
    };
    const cancel = () =>
      end(
        `${style.bad(MARKS.failed)} ${style.bold(question.message)}`,
        () =>
          reject(
            prompt_error("CHO_PROMPT_CANCELLED", `${asked} was cancelled`),
          ),
      );
    const fail = (error: unknown) => end(undefined, () => reject(error));

    const handle = async (key: ChoPromptKey) => {
      if (is_ctrl(key, "c")) {
        return cancel();
      }
      const outcome = question.press(state, key);
      if ("cancel" in outcome) {
        return cancel();
      }
      if ("state" in outcome) {
        if (outcome.state !== state) {
          state = outcome.state;
          draw(question.frame(state, style));
        }
        return;
      }
      const { answer } = outcome;
      const mistake = await question.check?.(answer);
      if (typeof mistake === "string" && mistake !== "" && question.refuse) {
        state = question.refuse(state, mistake);
        draw(question.frame(state, style));
        return;
      }
      end(
        `${style.good(MARKS.answered)} ${style.bold(question.message)} ${
          style.dim(MARKS.answer)
        } ${question.shown(answer)}`,
        () => resolve(answer),
      );
    };

    /** Handle the keys that wait, until the question ends. */
    const drain = async () => {
      try {
        while (!ended && keys.length > 0) {
          await handle(keys.shift()!);
        }
      } catch (error) {
        fail(error);
      } finally {
        handling = undefined;
      }
    };

    /**
     * Take a key. A terminal gives the keys of one read at once (a paste, a
     * fast typist): those that come after the one that answers are kept for
     * the next question.
     *
     * @returns A promise that resolves when the key was handled, or kept.
     */
    const press = (key: ChoPromptKey): Promise<void> => {
      if (ended) {
        keep([key]);
        return Promise.resolve();
      }
      keys.push(key);
      return handling ??= drain();
    };

    try {
      // The keys are read before the question is drawn: what is typed while
      // it appears is neither lost nor echoed by the terminal.
      close = terminal.open(press);
      draw(question.frame(state, style));
      // What was typed ahead of this question comes first.
      const typed = ahead.get(terminal);
      if (typed) {
        ahead.delete(terminal);
        for (const key of typed) {
          void press(key);
        }
      }
    } catch (error) {
      fail(error);
    }
  });
}
