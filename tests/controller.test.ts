import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createOscProgressController,
  type OscProgressControllerOptions,
  OSC_PROGRESS_BEL,
  OSC_PROGRESS_PREFIX,
  OSC_PROGRESS_ST,
} from "../src/index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function capture(options: OscProgressControllerOptions = {}) {
  const writes: string[] = [];
  const osc = createOscProgressController({
    env: { TERM_PROGRAM: "wezterm" },
    isTty: true,
    ...options,
    write: (frame) => writes.push(frame),
  });
  return { osc, writes };
}

describe("createOscProgressController", () => {
  test("noop when not supported", () => {
    const { osc, writes } = capture({ isTty: false });

    osc.setIndeterminate("Waiting");
    osc.setPercent("Transcribing", 50);
    osc.setPaused("Paused");
    osc.done("Done");
    osc.fail("Fail");
    osc.clear();
    osc.dispose();

    expect(writes).toEqual([]);
  });

  test.each([
    ["st", OSC_PROGRESS_ST],
    ["bel", OSC_PROGRESS_BEL],
  ] as const)("emits indeterminate, percent and clear frames with %s", (terminator, end) => {
    const { osc, writes } = capture({ terminator });
    osc.setIndeterminate("Waiting");
    osc.setPercent("Transcribing", 50);
    osc.clear();
    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}3;;Waiting${end}`,
      `${OSC_PROGRESS_PREFIX}1;50;Transcribing${end}`,
      `${OSC_PROGRESS_PREFIX}0;0;Transcribing${end}`,
    ]);
  });

  test("clear uses the initial label if nothing was set yet", () => {
    const { osc, writes } = capture({ label: "Init" });

    osc.clear();

    expect(writes[0]).toBe(`${OSC_PROGRESS_PREFIX}0;0;Init${OSC_PROGRESS_ST}`);
  });

  test("rounds and clamps percent to [0..100]", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();

    osc.setPercent("Downloading", 12.4);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", 12.5);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", -10);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", 9000);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", Number.NaN);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", Number.POSITIVE_INFINITY);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", Number.NEGATIVE_INFINITY);

    expect(writes[0]).toBe(`${OSC_PROGRESS_PREFIX}1;12;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}1;13;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}1;0;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[3]).toBe(`${OSC_PROGRESS_PREFIX}1;100;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[4]).toBe(`${OSC_PROGRESS_PREFIX}1;0;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[5]).toBe(`${OSC_PROGRESS_PREFIX}1;100;Downloading${OSC_PROGRESS_ST}`);
    expect(writes[6]).toBe(`${OSC_PROGRESS_PREFIX}1;0;Downloading${OSC_PROGRESS_ST}`);
  });

  test("sanitizes labels before emitting", () => {
    const { osc, writes } = capture();

    osc.setIndeterminate(`Load\u001b[31m file${OSC_PROGRESS_ST}${OSC_PROGRESS_BEL}]`);

    expect(writes[0]).toBe(`${OSC_PROGRESS_PREFIX}3;;Load[31m file]${OSC_PROGRESS_ST}`);
  });

  test("uses default write (process.stderr.write) when not provided", () => {
    const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const osc = createOscProgressController({
        env: { TERM_PROGRAM: "wezterm" },
        isTty: true,
      });

      osc.setPercent("Downloading", 1);
      osc.clear();

      expect(writeSpy).toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
  });

  test("throttles rapid determinate updates", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();

    osc.setPercent("Downloading", 1);
    osc.setPercent("Downloading", 2);
    osc.setPercent("Downloading", 3);
    expect(writes).toHaveLength(1);

    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", 4);
    expect(writes).toHaveLength(2);
  });

  test("flushes the latest percentage when updates stop inside the throttle window", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();

    osc.setPercent("Download", 10);
    vi.advanceTimersByTime(50);
    osc.setPercent("Download", 50);
    vi.advanceTimersByTime(50);
    osc.setPercent("Download", 100);
    vi.advanceTimersByTime(49);
    expect(writes).toEqual([`${OSC_PROGRESS_PREFIX}1;10;Download${OSC_PROGRESS_ST}`]);

    vi.advanceTimersByTime(1);
    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}1;10;Download${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;100;Download${OSC_PROGRESS_ST}`,
    ]);
    vi.advanceTimersByTime(1_000);
    expect(writes).toHaveLength(2);
    osc.dispose();
  });

  test("cancels a queued percentage when progress returns to the displayed value", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();
    osc.setPercent("Download", 10);
    osc.setPercent("Download", 20);
    osc.setPercent("Download", 10);
    vi.advanceTimersByTime(200);
    expect(writes).toEqual([`${OSC_PROGRESS_PREFIX}1;10;Download${OSC_PROGRESS_ST}`]);
    osc.dispose();
  });

  test.each(["setIndeterminate", "setPaused", "done", "fail", "clear", "dispose"] as const)(
    "%s cancels a queued percentage",
    (method) => {
      vi.useFakeTimers();
      const { osc, writes } = capture({ clearDelayMs: 300 });
      osc.setPercent("Download", 10);
      osc.setPercent("Download", 20);
      osc[method]("Download");
      const expected = [...writes];
      vi.advanceTimersByTime(200);
      expect(writes).toEqual(expected);
      osc.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  test("a label change cancels a queued percentage for the previous task", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();
    osc.setPercent("Download", 10);
    osc.setPercent("Download", 20);
    osc.setPercent("Extract", 0);
    vi.advanceTimersByTime(200);
    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}1;10;Download${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;0;Extract${OSC_PROGRESS_ST}`,
    ]);
    osc.dispose();
  });

  test("a stalled state supersedes a queued percentage", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 100 });
    osc.setPercent("Download", 10);
    osc.setPercent("Download", 20);
    vi.advanceTimersByTime(200);
    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}1;10;Download${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}4;20;Download (stalled)${OSC_PROGRESS_ST}`,
    ]);
    osc.dispose();
  });

  test.each([-60_000, 60_000])(
    "keeps throttling steady after a %i ms wall-clock adjustment",
    (offset) => {
      vi.useFakeTimers();
      const { osc, writes } = capture();
      osc.setPercent("Work", 1);
      vi.setSystemTime(Date.now() + offset);
      osc.setPercent("Work", 2);
      expect(writes).toHaveLength(1);
      vi.advanceTimersByTime(150);
      osc.setPercent("Work", 3);
      vi.advanceTimersByTime(150);
      expect(writes).toEqual([
        `${OSC_PROGRESS_PREFIX}1;1;Work${OSC_PROGRESS_ST}`,
        `${OSC_PROGRESS_PREFIX}1;2;Work${OSC_PROGRESS_ST}`,
        `${OSC_PROGRESS_PREFIX}1;3;Work${OSC_PROGRESS_ST}`,
      ]);
      osc.dispose();
    },
  );

  test("dedupes identical updates even after time passes", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();

    osc.setPercent("Downloading", 10);
    vi.advanceTimersByTime(200);
    osc.setPercent("Downloading", 10);
    expect(writes).toHaveLength(1);
  });

  test("emits stalled state after inactivity", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 1_000 });

    osc.setPercent("Downloading", 5);
    expect(writes[0]).toBe(`${OSC_PROGRESS_PREFIX}1;5;Downloading${OSC_PROGRESS_ST}`);

    vi.advanceTimersByTime(1_000);
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}4;5;Downloading (stalled)${OSC_PROGRESS_ST}`);

    osc.setPercent("Downloading", 6);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}1;6;Downloading${OSC_PROGRESS_ST}`);
  });

  test("each update restarts the stall window", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 500 });
    osc.setPercent("Downloading", 1);
    vi.advanceTimersByTime(400);
    osc.setPercent("Downloading", 2);
    vi.advanceTimersByTime(499);
    expect(writes).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}4;2;Downloading (stalled)${OSC_PROGRESS_ST}`);
  });

  test("done emits 100 then clears after delay", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ clearDelayMs: 200 });

    osc.setPercent("Downloading", 42);
    osc.done();
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}1;100;Downloading${OSC_PROGRESS_ST}`);

    vi.advanceTimersByTime(200);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}0;0;Downloading${OSC_PROGRESS_ST}`);
  });

  test("new progress cancels a pending completion clear", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ clearDelayMs: 200 });

    osc.setPercent("Downloading", 42);
    osc.done();
    osc.setPercent("Downloading", 1);
    vi.advanceTimersByTime(200);

    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}1;42;Downloading${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;100;Downloading${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;1;Downloading${OSC_PROGRESS_ST}`,
    ]);
  });

  test("resuming at the completed value starts a new throttle window", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture();
    osc.done("Task");
    osc.setPercent("Task", 100);
    osc.setPercent("Task", 20);
    vi.advanceTimersByTime(150);
    expect(writes).toEqual([
      `${OSC_PROGRESS_PREFIX}1;100;Task${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;100;Task${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}1;20;Task${OSC_PROGRESS_ST}`,
    ]);
  });

  test("a second completion restarts the clear delay", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ clearDelayMs: 500 });
    osc.done("First");
    vi.advanceTimersByTime(400);
    osc.done("Second");
    vi.advanceTimersByTime(499);
    expect(writes).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}0;0;Second${OSC_PROGRESS_ST}`);
  });

  test("fail emits error then clears after delay", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ clearDelayMs: 200 });

    osc.setPercent("Downloading", 42);
    osc.fail();
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}2;42;Downloading${OSC_PROGRESS_ST}`);

    vi.advanceTimersByTime(200);
    expect(writes[2]).toBe(`${OSC_PROGRESS_PREFIX}0;0;Downloading${OSC_PROGRESS_ST}`);
  });

  test("fail in indeterminate mode omits percent", () => {
    const { osc, writes } = capture({ clearDelayMs: 0 });

    osc.setIndeterminate("Waiting");
    osc.fail();
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}2;;Waiting${OSC_PROGRESS_ST}`);
  });

  test("autoClearOnExit clears progress and dispose removes the listener", () => {
    const before = process.listeners("exit");
    const { osc, writes } = capture({ autoClearOnExit: true });
    try {
      const added = process.listeners("exit").filter((listener) => !before.includes(listener));
      expect(added).toHaveLength(1);
      osc.setPercent("Downloading", 1);
      added[0](0);
      expect(writes.at(-1)).toBe(`${OSC_PROGRESS_PREFIX}0;0;Downloading${OSC_PROGRESS_ST}`);
    } finally {
      osc.dispose();
    }
    expect(process.listeners("exit")).toEqual(before);
  });

  test("setPaused emits paused state", () => {
    const { osc, writes } = capture();

    osc.setPercent("Downloading", 12);
    osc.setPaused("Paused");

    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}4;12;Paused${OSC_PROGRESS_ST}`);
  });

  test("setPaused without determinate progress emits indeterminate pause", () => {
    const { osc, writes } = capture();

    osc.setIndeterminate("Waiting");
    osc.setPaused("Paused");

    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}4;;Paused${OSC_PROGRESS_ST}`);
  });

  test("stalledLabel supports custom string", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 500, stalledLabel: "Hold" });

    osc.setPercent("Downloading", 1);
    vi.advanceTimersByTime(500);
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}4;1;Hold${OSC_PROGRESS_ST}`);
  });

  test("stalledLabel supports formatter", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({
      stallAfterMs: 500,
      stalledLabel: (label) => `Hold ${label}`,
    });

    osc.setPercent("Downloading", 1);
    vi.advanceTimersByTime(500);
    expect(writes[1]).toBe(`${OSC_PROGRESS_PREFIX}4;1;Hold Downloading${OSC_PROGRESS_ST}`);
  });

  test("label changes bypass throttle", () => {
    const { osc, writes } = capture();

    osc.setPercent("Downloading", 1);
    osc.setPercent("Transcoding", 1);
    expect(writes).toHaveLength(2);
  });

  test.each([
    ["done", "1;100"],
    ["fail", "2;42"],
  ] as const)("%s clears synchronously in a short-lived CLI", (finish, finalState) => {
    const { osc, writes } = capture({ stallAfterMs: 10_000, clearDelayMs: 0 });

    osc.setIndeterminate("Connecting");
    osc.setPercent("Downloading", 42);
    osc[finish]();
    expect(writes.slice(2)).toEqual([
      `${OSC_PROGRESS_PREFIX}${finalState};Downloading${OSC_PROGRESS_ST}`,
      `${OSC_PROGRESS_PREFIX}0;0;Downloading${OSC_PROGRESS_ST}`,
    ]);
  });

  test("done cancels stall timer", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 500, clearDelayMs: 0 });

    osc.setPercent("Downloading", 10);
    osc.done();
    vi.advanceTimersByTime(500);
    expect(writes.some((write) => write.startsWith(`${OSC_PROGRESS_PREFIX}4;`))).toBe(false);
  });

  test("stall timer skips emit when paused", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ stallAfterMs: 500 });

    osc.setPercent("Downloading", 10);
    osc.setPaused("Paused");
    const writesAfterPause = writes.length;
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(writesAfterPause);
  });

  test("clear cancels pending delayed clear", () => {
    vi.useFakeTimers();
    const { osc, writes } = capture({ clearDelayMs: 500 });

    osc.setPercent("Downloading", 10);
    osc.done();
    osc.clear();
    const writesAfterClear = writes.length;
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(writesAfterClear);
  });
});
