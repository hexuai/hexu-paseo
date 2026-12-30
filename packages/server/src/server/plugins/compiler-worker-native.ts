import * as esbuild from "esbuild";
import typescript from "typescript";
import { linkedCompilerModules } from "./compiler-modules.js";
import { attachNativeSidecarCodec } from "./native-sidecar-codec.js";

// Entry point of the plugin compiler shipped with native builds.
Object.assign(linkedCompilerModules, { esbuild, typescript });
attachNativeSidecarCodec(process as unknown as Parameters<typeof attachNativeSidecarCodec>[0]);
await import("./compiler-worker.js");
