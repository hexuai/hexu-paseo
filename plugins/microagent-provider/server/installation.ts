import { execCommand, spawnProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationLaunch,
  ProviderUpdateCheck,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { MICROAGENT_INSTALL_URL, readMicroagentVersion } from "./health.js";

const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 10_000;
const UPDATE_SUCCESS_MESSAGE =
  "Microagent is updated. New agents use the new version; running agents keep theirs until restarted.";

const updateCheckOutputSchema = z.object({
  tag: z.string().trim().min(1).optional(),
  current: z.boolean().optional(),
  relation: z.string().optional(),
});

export function isDirectMicroagentLaunch(
  launch: Pick<ProviderInstallationLaunch, "args">,
): boolean {
  return launch.args.length === 1 && launch.args[0] === "acp";
}

function normalizeTagVersion(tag: string): string {
  return tag.startsWith("v") ? tag.slice(1) : tag;
}

export function createMicroagentInstallation(options?: {
  checkTimeoutMs?: number;
}): ProviderInstallation {
  const checkTimeoutMs = options?.checkTimeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS;

  return {
    installUrl: MICROAGENT_INSTALL_URL,
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const version = await readMicroagentVersion(launch, signal);
      return version ? { status: "installed", version } : { status: "installed" };
    },
    async checkForUpdates({ launch, signal }): Promise<ProviderUpdateCheck> {
      signal.throwIfAborted();
      if (!launch?.resolved) {
        return { status: "unknown", message: "Microagent CLI is not installed." };
      }
      if (!isDirectMicroagentLaunch(launch)) {
        return {
          status: "unknown",
          message:
            "Automatic update checks require a direct microagent command without extra arguments.",
        };
      }
      try {
        const { stdout } = await execCommand(launch.command, ["update", "--check", "-o", "json"], {
          env: launch.env,
          timeout: checkTimeoutMs,
          maxBuffer: 32 * 1024,
          signal,
        });
        const parsed = updateCheckOutputSchema.safeParse(JSON.parse(stdout.trim()));
        if (!parsed.success) {
          return {
            status: "unknown",
            message: "Microagent update check returned an unexpected payload.",
          };
        }
        if (
          parsed.data.current === true ||
          parsed.data.relation === "current" ||
          parsed.data.relation === "ahead"
        ) {
          return { status: "current" };
        }
        if (parsed.data.tag) {
          return {
            status: "available",
            versions: [normalizeTagVersion(parsed.data.tag)],
          };
        }
        return { status: "unknown", message: "Microagent update check did not report a release." };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: "unknown",
          message: `Could not check Microagent releases: ${message}`,
        };
      }
    },
    update({ launch, signal, report }): Promise<ProviderUpdateResult> {
      if (!launch?.resolved) {
        return Promise.resolve({
          status: "failed",
          message: "Microagent CLI is not installed.",
        });
      }
      if (!isDirectMicroagentLaunch(launch)) {
        return Promise.resolve({
          status: "failed",
          message:
            "Automatic updates require a direct microagent command without extra arguments. Update your configured Microagent CLI manually.",
        });
      }
      const commandLine = `${launch.command} update`;
      report({ type: "message", text: `Running ${commandLine}\n` });
      return new Promise((resolve, reject) => {
        const child = spawnProcess(launch.command, ["update"], {
          env: launch.env,
          stdio: ["ignore", "pipe", "pipe"],
          signal,
        });
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (text: string) => report({ type: "stdout", text }));
        child.stderr?.on("data", (text: string) => report({ type: "stderr", text }));
        child.once("error", reject);
        child.once("close", (code, exitSignal) => {
          if (code === 0) {
            resolve({ status: "succeeded", message: UPDATE_SUCCESS_MESSAGE });
          } else {
            resolve({
              status: "failed",
              message:
                code === null
                  ? `${commandLine} stopped by ${exitSignal}`
                  : `${commandLine} exited with code ${code}`,
            });
          }
        });
      });
    },
  };
}
