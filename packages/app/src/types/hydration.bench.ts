import { bench, describe } from "vitest";
import { hydrateStreamState } from "./stream";
import { canonicalToolTimeline } from "./stream.fixtures";

// Exported so the result stays observable: without a sink the optimizer may
// delete the timed work entirely.
export const benchSink = { value: 0 };

for (const count of [1_000, 5_000, 10_000]) {
  const events = Array.from({ length: count }, (_, index) => ({
    event: canonicalToolTimeline({
      provider: "claude",
      turnId: "large-turn",

      callId: `call-${index}`,
      name: "shell",
      status: "completed",

      detail: { type: "shell", command: `echo ${index}` },
    }),
    timestamp: new Date(1700000000000 + index),
  }));
  describe(`${count} tool calls in a history snapshot`, () => {
    bench(
      "hydrate",
      () => {
        benchSink.value = hydrateStreamState(events).length;
      },
      { time: 300, iterations: 2, warmupTime: 0, warmupIterations: 1 },
    );
  });
}
