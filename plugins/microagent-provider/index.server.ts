import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createMicroagentProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createMicroagentProvider());
  return () => {};
}
