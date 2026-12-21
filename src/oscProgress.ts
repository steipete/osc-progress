import process from "node:process";
import {
  OSC_PROGRESS_PREFIX,
  OSC_PROGRESS_ST,
  OSC_PROGRESS_BEL,
  sanitizeLabel,
} from "./sequences.js";

const DEFAULT_TARGET_MS = 10 * 60_000;
const DEFAULT_THROTTLE_INTERVAL_MS = 150;
const DEFAULT_CLEAR_DELAY_MS = 150;

/** How to terminate the OSC sequence when emitting. */
export type OscProgressTerminator = "st" | "bel";

export interface OscProgressSupportOptions {
  /** Force support on/off, overriding env heuristics. */
  force?: boolean;
  disabled?: boolean;
  /** Name of env var which disables OSC progress when set to `"1"`. */
  disableEnvVar?: string;
  /** Name of env var which forces OSC progress when set to `"1"`. */
  forceEnvVar?: string;
}

export interface OscProgressOptions extends OscProgressSupportOptions {
  /**
   * Extra payload appended to the OSC sequence (many terminals ignore this; a few show it).
   * Defaults to `"Working…"`. Sanitized to avoid control chars and terminators.
   */
  label?: string;
  /**
   * Target duration in ms for the internal `0 → 99%` ramp.
   * Defaults to 10 minutes, including for NaN; the minimum is 1 second.
   * The implementation never emits 100% by itself; completion is via `stop()`.
   */
  targetMs?: number;
  /** Write function (defaults to `process.stderr.write`). */
  write?: (data: string) => void;
  /** Environment lookup (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** TTY flag (defaults to `process.stderr.isTTY`, matching the default writer). */
  isTty?: boolean;
  /** When true, emit an indeterminate progress indicator (no percentage). */
  indeterminate?: boolean;
  /**
   * Numeric OSC 9;4 state.
   * - 0: clear/hide
   * - 1: normal
   * - 2: error
   * - 3: indeterminate
   * - 4: ambiguous (paused/warning depending on terminal)
   */
  state?: 1 | 2 | 4;
  /** OSC terminator to use. `st` = ESC \\, `bel` = BEL. */
  terminator?: OscProgressTerminator;
}

export interface OscProgressControllerOptions extends OscProgressOptions {
  /**
   * Emit a stalled state when no updates arrive within this window.
   * Set to 0 to disable (default).
   */
  stallAfterMs?: number;
  /** Customize the stalled label or formatter. Defaults to appending " (stalled)". */
  stalledLabel?: string | ((label: string) => string);
  /**
   * Delay (ms) between done/fail and clearing the progress indicator.
   * Set to 0 for immediate clear.
   */
  clearDelayMs?: number;
  /** Clear progress on process exit. */
  autoClearOnExit?: boolean;
}

export type OscProgressController = {
  /** Emit an indeterminate progress indicator. */
  setIndeterminate: (label: string) => void;
  /** Emit a determinate progress indicator. */
  setPercent: (label: string, percent: number) => void;
  /** Clear/hide the progress indicator. */
  clear: () => void;
};

export type OscProgressReporter = OscProgressController & {
  /** Emit a paused/stalled progress indicator (state=4). */
  setPaused: (label: string) => void;
  /** Emit 100% then clear after the configured delay. */
  done: (label?: string) => void;
  /** Emit error state then clear after the configured delay. */
  fail: (label?: string) => void;
  /** Dispose timers/listeners created by this controller. */
  dispose: () => void;
};

/** Check terminal support, applying explicit overrides only on a TTY. */
export function supportsOscProgress(
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = process.stderr.isTTY,
  options: OscProgressSupportOptions = {},
): boolean {
  if (!isTty || options.disabled) return false;
  if (options.force) return true;

  if (options.disableEnvVar && env[options.disableEnvVar] === "1") {
    return false;
  }
  if (options.forceEnvVar && env[options.forceEnvVar] === "1") {
    return true;
  }

  const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
  return (
    termProgram.includes("ghostty") ||
    termProgram.includes("wezterm") ||
    termProgram.includes("canario") ||
    Boolean(env.WT_SESSION)
  );
}

function frame(state: number, percent: number | null, label: string, end: string): string {
  return `${OSC_PROGRESS_PREFIX}${state};${percent ?? ""};${label}${end}`;
}

/** Start a timer-driven ramp to 99% or an indeterminate indicator. Call the returned function to clear it. */
export function startOscProgress(options: OscProgressOptions = {}): () => void {
  const {
    label = "Working…",
    targetMs = DEFAULT_TARGET_MS,
    write = (text) => process.stderr.write(text),
    indeterminate = false,
    state = 1,
    terminator,
  } = options;
  if (!supportsOscProgress(options.env, options.isTty, options)) {
    return () => {};
  }

  const cleanLabel = sanitizeLabel(label);
  const end = terminator === "bel" ? OSC_PROGRESS_BEL : OSC_PROGRESS_ST;
  let timer: NodeJS.Timeout | undefined;
  if (indeterminate) {
    write(frame(3, null, cleanLabel, end));
  } else {
    const target = Math.max(Number.isNaN(targetMs) ? DEFAULT_TARGET_MS : targetMs, 1_000);
    const startedAt = performance.now();
    write(frame(state, 0, cleanLabel, end));
    timer = setInterval(() => {
      const elapsed = performance.now() - startedAt;
      const percent = Math.min(99, Math.round((elapsed / target) * 100));
      write(frame(state, percent, cleanLabel, end));
    }, 900).unref();
  }

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    write(frame(0, 0, cleanLabel, end));
  };
}

/** Report progress directly, coalescing percentage-only updates within a throttle window. */
export function createOscProgressController(
  options: OscProgressControllerOptions = {},
): OscProgressReporter {
  const {
    label = "Working…",
    write = (text) => process.stderr.write(text),
    terminator,
    stallAfterMs = 0,
    stalledLabel,
    clearDelayMs = DEFAULT_CLEAR_DELAY_MS,
    autoClearOnExit = false,
  } = options;

  if (!supportsOscProgress(options.env, options.isTty, options)) {
    return {
      setIndeterminate: () => {},
      setPercent: () => {},
      setPaused: () => {},
      done: () => {},
      fail: () => {},
      clear: () => {},
      dispose: () => {},
    };
  }

  const end = terminator === "bel" ? OSC_PROGRESS_BEL : OSC_PROGRESS_ST;

  let lastEmittedLabel = label;
  let lastEmittedPercent: number | null = null;
  let lastEmittedState: number | null = null;
  let lastEmitAt = 0;

  let lastSeenLabel = label;
  let lastSeenPercent: number | null = null;

  let stallTimer: NodeJS.Timeout | undefined;
  let clearTimer: NodeJS.Timeout | undefined;
  let updateTimer: NodeJS.Timeout | undefined;

  const clearTimers = () => {
    clearTimeout(stallTimer);
    clearTimeout(clearTimer);
    clearTimeout(updateTimer);
    stallTimer = clearTimer = updateTimer = undefined;
  };

  const send = (state: number, percent: number | null, nextLabel: string, force = false) => {
    clearTimeout(updateTimer);
    updateTimer = undefined;
    const cleanLabel = sanitizeLabel(nextLabel);
    const now = performance.now();
    if (!force && state === lastEmittedState && cleanLabel === lastEmittedLabel) {
      if (percent === lastEmittedPercent) return;
      const remaining = DEFAULT_THROTTLE_INTERVAL_MS - (now - lastEmitAt);
      if (remaining > 0) {
        // Keep the original deadline even when the pending percentage changes.
        updateTimer = setTimeout(
          () => send(state, percent, cleanLabel, true),
          Math.ceil(remaining),
        ).unref();
        return;
      }
    }

    write(frame(state, percent, cleanLabel, end));
    lastEmittedLabel = cleanLabel;
    lastEmittedPercent = percent;
    lastEmittedState = state;
    lastEmitAt = now;
  };

  const update = (nextLabel: string, percent: number | null) => {
    const resumed = clearTimer !== undefined;
    clearTimeout(clearTimer);
    clearTimer = undefined;
    lastSeenLabel = nextLabel;
    lastSeenPercent = percent;
    if (stallAfterMs > 0) {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        const stalled =
          typeof stalledLabel === "function"
            ? stalledLabel(lastSeenLabel)
            : (stalledLabel ?? `${lastSeenLabel} (stalled)`);
        send(4, lastSeenPercent, stalled, true);
      }, stallAfterMs).unref();
    }
    send(percent === null ? 3 : 1, percent, nextLabel, resumed);
  };

  const setIndeterminate = (nextLabel: string) => update(nextLabel, null);
  const setPercent = (nextLabel: string, percent: number) => {
    const rounded = Number.isNaN(percent) ? 0 : Math.round(percent);
    update(nextLabel, Math.max(0, Math.min(100, rounded)));
  };

  const setPaused = (nextLabel: string) => {
    clearTimers();
    lastSeenLabel = nextLabel;
    send(4, lastSeenPercent, nextLabel, true);
  };

  const clear = () => {
    clearTimers();
    send(0, 0, lastSeenLabel, true);
  };

  const finish = (state: 1 | 2, nextLabel?: string) => {
    clearTimers();
    lastSeenLabel = nextLabel ?? lastSeenLabel;
    if (state === 1) lastSeenPercent = 100;
    send(state, lastSeenPercent, lastSeenLabel, true);
    if (clearDelayMs <= 0) clear();
    else clearTimer = setTimeout(clear, clearDelayMs).unref();
  };

  const done = (nextLabel?: string) => finish(1, nextLabel);
  const fail = (nextLabel?: string) => finish(2, nextLabel);

  if (autoClearOnExit) {
    process.once("exit", clear);
  }

  const dispose = () => {
    clearTimers();
    if (autoClearOnExit) {
      process.off("exit", clear);
    }
  };

  return { setIndeterminate, setPercent, setPaused, done, fail, clear, dispose };
}
