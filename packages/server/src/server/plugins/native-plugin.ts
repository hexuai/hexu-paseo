import type { PluginServerContribution } from "@getpaseo/plugin/server";
import { attachNativeSidecarCodec } from "./native-sidecar-codec.js";
import { runPluginProcess } from "./plugin-process.js";

/** Entry point of a plugin that compiler-native.ts built into its own executable. */
export function runNativePlugin(contribute: PluginServerContribution): void {
  attachNativeSidecarCodec(process as unknown as Parameters<typeof attachNativeSidecarCodec>[0]);
  runPluginProcess(() => contribute);
}
