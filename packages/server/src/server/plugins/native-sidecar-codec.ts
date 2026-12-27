// Porffor's `serialization: "advanced"` is not V8's wire format, so a native daemon and a Node
// child share only JSON. This codec carries what the plugin protocols send beyond JSON:
// undefined, bigint, non-finite numbers, bytes, dates, maps, sets and errors.
type Encoded = null | string | number | boolean | Encoded[] | { [key: string]: Encoded };

const TAG = "$paseo";

function tagged(type: string, value: Encoded = null): Encoded {
  return { [TAG]: type, value };
}

function encode(value: unknown): Encoded {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : tagged("number", String(value));
    case "undefined":
      return tagged("undefined");
    case "bigint":
      return tagged("bigint", String(value));
    case "object":
      return value === null ? null : encodeObject(value);
    default:
      throw new TypeError(`A ${typeof value} cannot be sent to a plugin process`);
  }
}

function encodeObject(value: object): Encoded {
  if (Array.isArray(value)) return value.map(encode);
  if (ArrayBuffer.isView(value)) {
    const { buffer, byteOffset, byteLength } = value;
    return tagged("bytes", Buffer.from(buffer, byteOffset, byteLength).toString("base64"));
  }
  if (value instanceof ArrayBuffer) return tagged("bytes", Buffer.from(value).toString("base64"));
  if (value instanceof Date) return tagged("date", encode(value.getTime()));
  if (value instanceof Map) return tagged("map", [...value].map(encode));
  if (value instanceof Set) return tagged("set", [...value].map(encode));
  if (value instanceof Error) {
    return tagged("error", {
      name: value.name,
      message: value.message,
      stack: value.stack ?? "",
      cause: encode(value.cause),
    });
  }
  const entries = Object.entries(value).map(([key, item]) => [key, encode(item)] as const);
  const object = Object.fromEntries(entries);
  return TAG in value ? tagged("object", object) : object;
}

function decodeRecord(value: Encoded): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value ?? {}).map(([key, item]) => [key, decode(item)]));
}

const ERROR_TYPES = [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError];

function decodeError(value: Encoded): Error {
  const { name, message, stack, cause } = decodeRecord(value);
  const ErrorType = ERROR_TYPES.find((type) => type.name === name) ?? Error;
  const error = new ErrorType(String(message), cause === undefined ? undefined : { cause });
  Object.defineProperty(error, "name", { value: name, configurable: true, writable: true });
  Object.defineProperty(error, "stack", { value: stack, configurable: true, writable: true });
  return error;
}

function decode(encoded: Encoded): unknown {
  if (encoded === null || typeof encoded !== "object") return encoded;
  if (Array.isArray(encoded)) return encoded.map(decode);
  if (!(TAG in encoded)) return decodeRecord(encoded);
  const { value } = encoded;
  switch (encoded[TAG]) {
    case "undefined":
      return undefined;
    case "number":
      return Number(value);
    case "bigint":
      return BigInt(String(value));
    case "bytes":
      return new Uint8Array(Buffer.from(String(value), "base64"));
    case "date":
      return new Date(Number(decode(value)));
    case "map":
      return new Map(decode(value) as [unknown, unknown][]);
    case "set":
      return new Set(decode(value) as unknown[]);
    case "error":
      return decodeError(value);
    default:
      return decodeRecord(value);
  }
}

export function encodeSidecarMessage(message: unknown): string {
  return JSON.stringify(encode(message));
}

export function decodeSidecarMessage(message: string): unknown {
  return decode(JSON.parse(message) as Encoded);
}

interface IpcEndpoint {
  send?: (message: never, ...rest: never[]) => boolean;
  emit(event: string | symbol, ...args: never[]): boolean;
}

/** Applied to the ChildProcess in the daemon and to `process` in the child. */
export function attachNativeSidecarCodec(endpoint: IpcEndpoint): void {
  const send = endpoint.send?.bind(endpoint) as
    | ((message: string, ...rest: unknown[]) => boolean)
    | undefined;
  if (!send) throw new Error("A plugin process needs an IPC channel");
  const emit = endpoint.emit.bind(endpoint) as (event: unknown, ...args: unknown[]) => boolean;
  Object.assign(endpoint, {
    send: (message: unknown, ...rest: unknown[]) => send(encodeSidecarMessage(message), ...rest),
    emit: (event: unknown, ...args: unknown[]) =>
      event === "message"
        ? emit(event, decodeSidecarMessage(String(args[0])))
        : emit(event, ...args),
  });
}
