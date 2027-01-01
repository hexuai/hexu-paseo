import {
  encodeDiffFrame,
  DiffOpcode,
  type DiffBodies,
  type DiffBody,
} from "@getpaseo/protocol/binary-frames/index";

// Published bodies are immutable. Replay can reuse the size until the revision
// changes, since the revision itself is encoded as a variable-length integer.
const sizes = new WeakMap<DiffBody, { revision: number; bytes: number }>();

export async function* packBodies(
  files: AsyncIterable<DiffBody> | Iterable<DiffBody>,
  revision: number,
): AsyncGenerator<DiffBody[]> {
  let batch: DiffBody[] = [];
  let size = 0;
  for await (const file of files) {
    const cached = sizes.get(file);
    let bytes: number;
    if (cached?.revision === revision) {
      bytes = cached.bytes;
    } else {
      bytes = encodeDiffFrame({
        opcode: DiffOpcode.Bodies,
        slot: 0,
        revision,
        files: [file],
      }).length;
      sizes.set(file, { revision, bytes });
    }
    if (batch.length && size + bytes > 256 * 1024) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += bytes;
    if (size >= 256 * 1024) {
      yield batch;
      batch = [];
      size = 0;
    }
  }
  if (batch.length) yield batch;
}

// A shared live update differs only in the one-byte slot after the opcode.
// Each owner needs its own Uint8Array for SessionDelivery's ownership checks.
export function sharedBodyEncoder(frame: DiffBodies): (slot: number) => Uint8Array {
  let encoded: Uint8Array | undefined;
  return (slot) => {
    encoded ??= encodeDiffFrame(frame);
    const bytes = encoded.slice();
    bytes[1] = slot;
    return bytes;
  };
}
