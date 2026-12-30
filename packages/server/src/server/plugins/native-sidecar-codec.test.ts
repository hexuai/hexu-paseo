import { expect, test } from "vitest";
import { decodeSidecarMessage, encodeSidecarMessage } from "./native-sidecar-codec.js";

const roundTrip = (value: unknown) => decodeSidecarMessage(encodeSidecarMessage(value));

test("plugin messages keep the values JSON would lose", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
  const message = {
    type: "paseo_frame",
    data: bytes,
    missing: undefined,
    list: [undefined, null, Number.NaN, Number.NEGATIVE_INFINITY, 12n],
    at: new Date(5),
    map: new Map<unknown, unknown>([["key", new Set([1])]]),
  };
  expect(roundTrip(message)).toEqual({ ...message, data: new Uint8Array([2, 3]) });
  expect("missing" in (roundTrip(message) as object)).toBe(true);
});

test("a payload that looks like an encoded value stays data", () => {
  const payload = { $paseo: "bytes", value: "AAAA" };
  expect(roundTrip({ payload })).toEqual({ payload });
});

test("errors keep their type, name, message, stack and cause", () => {
  const error = new TypeError("bad", { cause: { code: "E" } });
  const copy = roundTrip(error) as Error;
  expect(copy).toBeInstanceOf(TypeError);
  expect({ name: copy.name, message: copy.message, stack: copy.stack, cause: copy.cause }).toEqual({
    name: "TypeError",
    message: "bad",
    stack: error.stack,
    cause: { code: "E" },
  });
});

test("functions are refused", () => {
  expect(() => encodeSidecarMessage({ run: () => 1 })).toThrow(TypeError);
});
