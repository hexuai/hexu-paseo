import { spawn } from "node:child_process";
import path from "node:path";
import type { WasmReply, WasmRequest } from "./wasm-server-process.js";

const FRAME_BYTES = 2 * 1024 * 1024;

// Native executables have no WebAssembly API. The packaged helper speaks
// newline-delimited JSON over private pipes, with the same serial request lane.
export function spawnWasmHelper(directory: string) {
  const executable = process.platform === "win32" ? "hexu-paseo-wasm.exe" : "hexu-paseo-wasm";
  const child = spawn(path.join(directory, executable), [], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    env: {},
  });
  let pending = "";
  let pendingBytes = 0;
  child.stdin.on("error", (error) => child.emit("error", error));
  child.stdout.on("error", (error) => child.emit("error", error));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (data: string) => {
    pendingBytes += Buffer.byteLength(data);
    if (pendingBytes > FRAME_BYTES) {
      pending = "";
      child.stdout.pause();
      child.emit("error", new Error("Oversized WASM helper response"));
      return;
    }
    pending += data;
    if (!pending.endsWith("\n")) return;
    try {
      const reply: WasmReply = JSON.parse(pending);
      pending = "";
      pendingBytes = 0;
      child.emit("message", reply);
    } catch {
      child.emit("error", new Error("Invalid WASM helper response"));
    }
  });
  return {
    child,
    send(message: WasmRequest, fail: (error: Error) => void) {
      child.stdin.write(JSON.stringify(message) + "\n", (error) => {
        if (error) fail(error);
      });
    },
  };
}
