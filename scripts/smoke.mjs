import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createOscProgressController, startOscProgress, stripOscProgress } from "osc-progress";

const required = createRequire(import.meta.url)("osc-progress");
assert.equal(required.createOscProgressController, createOscProgressController);

const frames = [];
const stop = startOscProgress({
  force: true,
  isTty: true,
  indeterminate: true,
  write: (frame) => frames.push(frame),
});
stop();
stop();
assert.deepEqual(frames, ["\x1b]9;4;3;;Working…\x1b\\", "\x1b]9;4;0;0;Working…\x1b\\"]);
assert.equal(stripOscProgress(`before${frames.join("")}after`), "beforeafter");

async function captureUntil(finalFrame, run) {
  const writes = [];
  const { promise, resolve, reject } = Promise.withResolvers();
  const progress = createOscProgressController({
    force: true,
    isTty: true,
    clearDelayMs: 10,
    write(frame) {
      writes.push(frame);
      if (frame === finalFrame) resolve();
    },
  });
  const timeout = setTimeout(
    () => reject(new Error(`Missing frame ${JSON.stringify(finalFrame)}`)),
    2_000,
  );
  try {
    run(progress);
    await promise;
    return writes;
  } finally {
    clearTimeout(timeout);
    progress.dispose();
  }
}

const completed = await captureUntil("\x1b]9;4;0;0;Smoke\x1b\\", (progress) => {
  progress.setPercent("Smoke", 42);
  progress.done();
});
assert.deepEqual(completed, [
  "\x1b]9;4;1;42;Smoke\x1b\\",
  "\x1b]9;4;1;100;Smoke\x1b\\",
  "\x1b]9;4;0;0;Smoke\x1b\\",
]);

const throttled = await captureUntil("\x1b]9;4;1;100;Download\x1b\\", (progress) => {
  progress.setPercent("Download", 10);
  progress.setPercent("Download", 50);
  progress.setPercent("Download", 100);
});
assert.deepEqual(throttled, ["\x1b]9;4;1;10;Download\x1b\\", "\x1b]9;4;1;100;Download\x1b\\"]);
console.log(
  "PASS: compiled ESM/CJS entrypoints, idempotent stop, real-timer completion and throttling, stripping",
);
