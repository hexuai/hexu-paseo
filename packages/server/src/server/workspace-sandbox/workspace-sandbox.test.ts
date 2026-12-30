import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyLaunchWrap } from "../../utils/launch-wrap.js";
import { withTerminalCreateHook } from "../../terminal/terminal-create-hook.js";
import { commandRunHook } from "../command-run-hook.js";
import { PersistedConfigSchema } from "../persisted-config.js";
import {
  composeLaunchWraps,
  isSafeWorkspaceCgroupPath,
  resolveWorkspaceSandboxConfig,
  WORKSPACE_CGROUP_ROOT_ENV,
  WorkspaceSandboxManager,
  WorkspaceSandboxUnavailableError,
} from "./index.js";
import { enableAvailableControllers } from "./linux-cgroup.js";
import { isTerminatedLinuxProcess } from "./posix-process-group.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";

function makeTempDir(prefix = "paseo-ws-sandbox-"): string {
  return createTempDirSync(prefix);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return true;
    return !isTerminatedLinuxProcess(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8").trim();
      if (content.length > 0) return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

describe("workspace-sandbox config validation", () => {
  it.each([
    ["memory cpu io pids", "+memory +cpu +io +pids"],
    ["memory cpu pids", "+memory +cpu +pids"],
  ])("enables only delegated controllers for %s", async (available, enabled) => {
    const root = makeTempDir();
    writeFileSync(path.join(root, "cgroup.controllers"), available);
    expect(await enableAvailableControllers(root)).toEqual(available.split(" "));
    expect(readFileSync(path.join(root, "cgroup.subtree_control"), "utf8")).toBe(enabled);
  });

  it("recognizes terminated Linux tasks even when the process name contains parentheses", () => {
    expect(isTerminatedLinuxProcess("42 (child (shell)) Z 1 42")).toBe(true);
    expect(isTerminatedLinuxProcess("42 (child) X 1 42")).toBe(true);
    expect(isTerminatedLinuxProcess("42 (child) Z fake) S 1 42")).toBe(false);
  });

  it("accepts valid daemon.workspaceSandbox settings and normalizes units", () => {
    const parsed = PersistedConfigSchema.parse({
      daemon: {
        workspaceSandbox: {
          mode: "cgroup",
          memory: "512m",
          swap: "0",
          cpu: "50%",
          tasks: 128,
        },
      },
    });
    expect(parsed.daemon?.workspaceSandbox).toEqual({
      mode: "cgroup",
      memory: "512M",
      swap: "0",
      cpu: "50%",
      tasks: 128,
    });
  });

  it("rejects invalid workspaceSandbox values and unknown keys", () => {
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { mode: "invalid" } } })
        .success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { memory: "8M" } } }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { cpu: "0%" } } }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { cpu: "0.05" } } }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { tasks: 8 } } }).success,
    ).toBe(false);
    expect(
      PersistedConfigSchema.safeParse({ daemon: { workspaceSandbox: { bogus: true } } }).success,
    ).toBe(false);
  });

  it("resolves defaults for legacy config.json without workspaceSandbox and applies env overrides", () => {
    const legacy = resolveWorkspaceSandboxConfig({
      persisted: undefined,
      env: {},
      hostTotalMem: 16 * 1024 ** 3,
      hostCpuCount: 8,
    });
    expect(legacy.config.mode).toBe("none");
    expect(legacy.config.limits).toEqual({});
    expect(legacy.overrideControlledPaths).toEqual([]);

    const overridden = resolveWorkspaceSandboxConfig({
      persisted: { mode: "none", memory: "4G" },
      env: {
        PASEO_WORKSPACE_SANDBOX: "auto",
        PASEO_WORKSPACE_MEMORY: "25%",
        PASEO_WORKSPACE_SWAP: "0",
        PASEO_WORKSPACE_CPU: "50%",
        PASEO_WORKSPACE_TASKS: "64",
      },
      hostTotalMem: 16 * 1024 ** 3,
      hostCpuCount: 8,
    });
    expect(overridden.config.mode).toBe("auto");
    expect(overridden.config.limits).toEqual({
      memoryBytes: 4 * 1024 ** 3,
      swapBytes: 0,
      cpuCores: 4,
      tasks: 64,
    });
    expect(overridden.overrideControlledPaths).toEqual([
      "daemon.workspaceSandbox.mode",
      "daemon.workspaceSandbox.memory",
      "daemon.workspaceSandbox.swap",
      "daemon.workspaceSandbox.cpu",
      "daemon.workspaceSandbox.tasks",
    ]);
  });

  it("validates safe workspace cgroup paths", () => {
    expect(isSafeWorkspaceCgroupPath("/sys/fs/cgroup/foo/workspaces/ws_abc_1234567890ab")).toBe(
      true,
    );
    expect(isSafeWorkspaceCgroupPath("/sys/fs/cgroup")).toBe(false);
    expect(isSafeWorkspaceCgroupPath("/sys/fs/cgroup/user.slice")).toBe(false);
    expect(isSafeWorkspaceCgroupPath("/tmp/ws_fake")).toBe(false);
    expect(isSafeWorkspaceCgroupPath("/sys/fs/cgroup/foo/../../etc/ws_evil")).toBe(false);
  });
});

describe("workspace-sandbox backend selection and composition", () => {
  it("rejects explicitly requested unsupported backends on the current platform", async () => {
    const home = makeTempDir();
    await expect(
      new WorkspaceSandboxManager({
        paseoHome: home,
        config: resolveWorkspaceSandboxConfig({
          persisted: { mode: "job" },
          env: {},
        }).config,
        env: {},
        platform: "linux",
      }).initialize(),
    ).rejects.toThrow(WorkspaceSandboxUnavailableError);

    await expect(
      new WorkspaceSandboxManager({
        paseoHome: home,
        config: resolveWorkspaceSandboxConfig({
          persisted: { mode: "cgroup" },
          env: {},
        }).config,
        env: {},
        platform: "darwin",
      }).initialize(),
    ).rejects.toThrow(WorkspaceSandboxUnavailableError);

    await expect(
      new WorkspaceSandboxManager({
        paseoHome: home,
        config: resolveWorkspaceSandboxConfig({
          persisted: { mode: "cgroup" },
          env: {},
        }).config,
        env: { [WORKSPACE_CGROUP_ROOT_ENV]: "/sys/fs/cgroup/nonexistent-paseo-test" },
        platform: "linux",
      }).initialize(),
    ).rejects.toThrow(WorkspaceSandboxUnavailableError);
  });

  it("uses best-effort process-group on macOS and warns when resource limits are configured", async () => {
    const home = makeTempDir();
    const warn = vi.fn();
    const manager = new WorkspaceSandboxManager({
      paseoHome: home,
      config: resolveWorkspaceSandboxConfig({
        persisted: { mode: "auto", memory: "2G", cpu: "2" },
        env: {},
      }).config,
      env: {},
      platform: "darwin",
      logger: { warn },
    });
    await manager.initialize();
    expect(manager.activeBackend).toBe("process-group");
    expect(manager.getStatus().enforcesResourceLimits).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("composes sandbox wrap outside plugin launchWrap for terminals and lifecycle commands", async () => {
    const home = makeTempDir();
    const sandbox = new WorkspaceSandboxManager({
      paseoHome: home,
      config: resolveWorkspaceSandboxConfig({
        persisted: { mode: "process-group" },
        env: {},
      }).config,
      env: {},
      platform: "linux",
    });

    await sandbox.initialize();
    expect(composeLaunchWraps(["/outer", "-a"], ["/inner", "-b"])).toEqual([
      "/outer",
      "-a",
      "/inner",
      "-b",
    ]);

    const created: Array<{ command?: string; args?: string[]; env?: Record<string, string> }> = [];
    const hooked = withTerminalCreateHook(
      {
        createTerminal: async (opts) => {
          created.push({ command: opts.command, args: opts.args, env: opts.env });
          return {} as never;
        },
      } as never,
      {
        before: async (_name, request) => ({
          ...request,
          env: { ...request.env, FROM_PLUGIN: "1" },
          wrap: ["/usr/bin/env", "PLUGIN_WRAPPED=1"] as const,
        }),
      },
      sandbox,
    );

    await hooked.createTerminal({
      workspaceId: "ws-compose",
      cwd: home,
      command: "/bin/echo",
      args: ["hello world"],
    });

    expect(created).toHaveLength(1);
    expect(created[0].command).toBe("/bin/sh");
    expect(created[0].args?.slice(-4)).toEqual([
      "/usr/bin/env",
      "PLUGIN_WRAPPED=1",
      "/bin/echo",
      "hello world",
    ]);
    expect(created[0].env).toMatchObject({
      FROM_PLUGIN: "1",
      PASEO_WORKSPACE_SANDBOX_ID: "ws-compose",
    });

    // commandRunHook works both with plugins disabled (lifecycle=null) and enabled.
    const prepareNoPlugins = commandRunHook(
      null,
      { workspaceId: "ws-compose", cwd: home, purpose: "setup" },
      sandbox,
    );
    expect(prepareNoPlugins).toBeDefined();
    const prepared = await prepareNoPlugins!({ command: "echo hi", env: { FOO: "bar" } });
    expect(prepared.wrap?.[0]).toBe("/bin/sh");
    expect(prepared.env).toMatchObject({
      FOO: "bar",
      PASEO_WORKSPACE_SANDBOX_ID: "ws-compose",
    });
  });
});

describe.skipIf(process.platform === "win32")(
  "posix process-group backend orphan cleanup and sibling isolation",
  () => {
    it("kills double-forked setsid() orphans on workspace teardown without harming siblings", async () => {
      const home = makeTempDir();
      const sandbox = new WorkspaceSandboxManager({
        paseoHome: home,
        config: resolveWorkspaceSandboxConfig({
          persisted: { mode: "process-group" },
          env: {},
        }).config,
        env: {},
      });
      await sandbox.initialize();

      const spawnDetached = async (workspaceId: string, pidFile: string): Promise<number> => {
        const prepared = await sandbox.prepareLaunch(workspaceId, { env: {} });
        const launch = applyLaunchWrap(
          {
            command: process.execPath,
            args: [
              "-e",
              `const { spawn } = require("node:child_process");
               const fs = require("node:fs");
               const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
               fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
               child.unref();`,
            ],
          },
          prepared.wrap,
        );
        const res = spawnSync(launch.command, launch.args, {
          env: { ...process.env, ...prepared.env },
          encoding: "utf8",
        });
        expect(res.status).toBe(0);
        return Number(await waitForFile(pidFile));
      };

      const orphanAPid = await spawnDetached("ws-pg-a", path.join(home, "a.pid"));
      const orphanBPid = await spawnDetached("ws-pg-b", path.join(home, "b.pid"));
      expect(isPidAlive(orphanAPid)).toBe(true);
      expect(isPidAlive(orphanBPid)).toBe(true);

      // Ledger file is written privately (mode 0600).
      const ledgerMode = statSync(path.join(home, "workspace-sandboxes.json")).mode & 0o777;
      expect(ledgerMode).toBe(0o600);

      try {
        // Simulate daemon restart: a fresh manager instance loads the persisted ledger.
        const afterRestart = new WorkspaceSandboxManager({
          paseoHome: home,
          config: resolveWorkspaceSandboxConfig({
            persisted: { mode: "process-group" },
            env: {},
          }).config,
          env: {},
        });
        await afterRestart.initialize();
        await afterRestart.teardownWorkspace("ws-pg-a");

        expect(await waitForPidDead(orphanAPid)).toBe(true);
        expect(isPidAlive(orphanBPid)).toBe(true);
      } finally {
        await sandbox.teardownWorkspace("ws-pg-b");
        expect(await waitForPidDead(orphanBPid)).toBe(true);
      }
    });
  },
);

function hasDelegatedSystemdScope(): boolean {
  if (process.platform !== "linux" || !existsSync("/run/systemd/system")) return false;
  const userFlags = process.getuid?.() === 0 ? [] : ["--user"];
  const res = spawnSync(
    "systemd-run",
    [
      ...userFlags,
      "--scope",
      "--quiet",
      "--collect",
      "-p",
      "Delegate=yes",
      "-p",
      "MemoryMax=268435456",
      "--",
      "/bin/sh",
      "-c",
      'cg="/sys/fs/cgroup$(sed -n \'s/^0:://p\' /proc/self/cgroup)"; mkdir -p "$cg/daemon" "$cg/workspaces" && printf "0\\n" > "$cg/daemon/cgroup.procs" && printf "+memory +cpu +pids\\n" > "$cg/cgroup.subtree_control" && printf "+memory +cpu +pids\\n" > "$cg/workspaces/cgroup.subtree_control" && rmdir "$cg/workspaces"',
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  return res.status === 0;
}

describe.skipIf(!hasDelegatedSystemdScope())(
  "Linux cgroup v2 hierarchy, caps, orphan teardown, concurrency, bwrap & OOM isolation",
  () => {
    it("exercises full cgroup v2 lifecycle inside an isolated delegated systemd scope", () => {
      const home = makeTempDir("paseo-cg-e2e-");
      const userFlags = process.getuid?.() === 0 ? [] : ["--user"];

      // Run the entire cgroup v2 suite inside a fresh delegated transient scope with a 256M
      // global ceiling so we never touch the host daemon or port 6767.
      const trampoline = [
        "cg=\"/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)\"",
        'mkdir -p "$cg/daemon" "$cg/workspaces"',
        'printf "0\\n" > "$cg/daemon/cgroup.procs"',
        "for c in memory cpu io pids; do",
        '  grep -qw "$c" "$cg/cgroup.controllers" && printf "+%s\\n" "$c" > "$cg/cgroup.subtree_control" || true',
        '  grep -qw "$c" "$cg/workspaces/cgroup.controllers" && printf "+%s\\n" "$c" > "$cg/workspaces/cgroup.subtree_control" || true',
        "done",
        'export PASEO_DAEMON_CGROUP_ROOT="$cg"',
        'export PASEO_WORKSPACE_CGROUP_ROOT="$cg/workspaces"',
        'exec "$@"',
      ].join("\n");

      const serverRoot = path.resolve(import.meta.dirname, "../../..");
      const runnerScript = `
        import { spawn, spawnSync } from "node:child_process";
        import { existsSync, readFileSync, writeFileSync } from "node:fs";
        import path from "node:path";
        import {
          applyLaunchWrap,
        } from ${JSON.stringify(path.join(serverRoot, "src/utils/launch-wrap.ts"))};
        import {
          resolveWorkspaceSandboxConfig,
          WorkspaceSandboxManager,
          workspaceSandboxTag,
        } from ${JSON.stringify(path.join(serverRoot, "src/server/workspace-sandbox/index.ts"))};

        const home = ${JSON.stringify(home)};
        const daemonRoot = process.env.PASEO_DAEMON_CGROUP_ROOT;
        const wsRoot = process.env.PASEO_WORKSPACE_CGROUP_ROOT;
        const assert = (cond, msg) => { if (!cond) throw new Error("ASSERT FAILED: " + msg); };
        const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
        const waitFile = async (p) => {
          const end = Date.now() + 5000;
          while (Date.now() < end) {
            if (existsSync(p)) { const t = readFileSync(p, "utf8").trim(); if (t) return t; }
            await new Promise((r) => setTimeout(r, 20));
          }
          throw new Error("timeout waiting for " + p);
        };

        // 1. Verify no-internal-processes rule: parent cgroup has empty cgroup.procs,
        //    daemon lives in daemon/, and global ceiling is 256M / 256 tasks.
        const selfCg = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))[1];
        assert(selfCg.endsWith("/daemon"), "daemon should be in /daemon, got " + selfCg);
        assert(readFileSync(path.join(daemonRoot, "cgroup.procs"), "utf8").trim() === "", "parent cgroup.procs must be empty");
        assert(readFileSync(path.join(daemonRoot, "memory.max"), "utf8").trim() === "268435456", "global memory.max should be 256M");

        const manager = new WorkspaceSandboxManager({
          paseoHome: home,
          config: resolveWorkspaceSandboxConfig({
            persisted: { mode: "cgroup", memory: "64M", swap: "0", cpu: "0.5", tasks: 32 },
            env: {},
          }).config,
        });
        await manager.initialize();
        assert(manager.activeBackend === "cgroup", "expected cgroup backend, got " + manager.activeBackend);

        // 2. Concurrent spawns into the same workspace (8 parallel prepares).
        const concurrent = await Promise.all(
          Array.from({ length: 8 }, () => manager.prepareLaunch("ws-concurrent")),
        );
        assert(concurrent.every((c) => c.wrap?.[0] === "/bin/sh"), "all concurrent prepares returned wrap");
        const wsConcDir = path.join(wsRoot, workspaceSandboxTag("ws-concurrent"));
        assert(readFileSync(path.join(wsConcDir, "memory.max"), "utf8").trim() === String(64 * 1024 ** 2), "ws memory.max mismatch");
        assert(readFileSync(path.join(wsConcDir, "pids.max"), "utf8").trim() === "32", "ws pids.max mismatch");
        assert(readFileSync(path.join(wsConcDir, "cpu.max"), "utf8").trim() === "50000 100000", "ws cpu.max mismatch");

        // 3. Workspace cap > daemon cap (512M > 256M) is accepted by kernel and bounded by parent 256M,
        //    and live reload updates existing workspace cgroup limits + clears unset limits back to max.
        await manager.reloadFromPersisted({ mode: "cgroup", memory: "512M", tasks: 64 });
        assert(readFileSync(path.join(wsConcDir, "memory.max"), "utf8").trim() === String(512 * 1024 ** 2), "reload > daemon cap failed");
        assert(readFileSync(path.join(wsConcDir, "pids.max"), "utf8").trim() === "64", "reload tasks failed");
        assert(readFileSync(path.join(wsConcDir, "cpu.max"), "utf8").trim() === "max 100000", "unset cpu should reset to max");

        // 4. Double-forked setsid() detached orphan in ws-alpha is tracked and killed on archive,
        //    while sibling ws-beta stays completely alive!
        const spawnDetachedInWs = async (wsId, pidFile, pluginWrap) => {
          const prepared = await manager.prepareLaunch(wsId, { wrap: pluginWrap, env: {} });
          const launch = applyLaunchWrap(
            {
              command: process.execPath,
              args: [
                "-e",
                \`const { spawn } = require("node:child_process");
                 const fs = require("node:fs");
                 const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
                 fs.writeFileSync(\${JSON.stringify(pidFile)}, String(c.pid));
                 c.unref();\`,
              ],
            },
            prepared.wrap,
          );
          const res = spawnSync(launch.command, launch.args, { encoding: "utf8" });
          assert(res.status === 0, "spawnDetached failed: " + res.stderr);
          return Number(await waitFile(pidFile));
        };

        // Also test plugin launchWrap composition here!
        const pluginWrap = ["/usr/bin/env", "PASEO_PLUGIN_TEST=yes"];
        const orphanA = await spawnDetachedInWs("ws-alpha", path.join(home, "alpha.pid"), pluginWrap);
        const orphanB = await spawnDetachedInWs("ws-beta", path.join(home, "beta.pid"));
        assert(isAlive(orphanA), "orphanA should be alive");
        assert(isAlive(orphanB), "orphanB should be alive");

        const orphanACg = /^0::(.*)$/m.exec(readFileSync(\`/proc/\${orphanA}/cgroup\`, "utf8"))[1];
        assert(orphanACg.endsWith("/" + workspaceSandboxTag("ws-alpha")), "orphanA in wrong cgroup: " + orphanACg);
        const statsA = await manager.readWorkspaceStats("ws-alpha");
        assert(statsA && statsA.pidsCurrent >= 1 && statsA.memoryCurrentBytes > 0, "statsA missing");

        // Archive ws-alpha -> kills orphanA and removes ws-alpha cgroup dir, leaves orphanB untouched!
        await manager.teardownWorkspace("ws-alpha");
        assert(!isAlive(orphanA), "orphanA MUST be dead after cgroup.kill");
        assert(!existsSync(path.join(wsRoot, workspaceSandboxTag("ws-alpha"))), "ws-alpha cgroup dir should be removed");
        assert(isAlive(orphanB), "sibling orphanB MUST stay alive");

        // 5. Re-open ws-alpha after teardown -> recreates cgroup cleanly!
        const reopened = await manager.prepareLaunch("ws-alpha");
        const reopenLaunch = applyLaunchWrap({ command: "/bin/sh", args: ["-c", "cat /proc/self/cgroup"] }, reopened.wrap);
        const reopenRes = spawnSync(reopenLaunch.command, reopenLaunch.args, { encoding: "utf8" });
        assert(reopenRes.status === 0 && reopenRes.stdout.includes(workspaceSandboxTag("ws-alpha")), "reopen ws-alpha failed");
        await manager.teardownWorkspace("ws-alpha");

        // 6. Test bwrap compatibility when bwrap is installed!
        const hasBwrap = spawnSync("bwrap", ["--dev-bind", "/", "/", "--", "/bin/true"]).status === 0;
        if (hasBwrap) {
          const bwrapPrepared = await manager.prepareLaunch("ws-bwrap", {
            wrap: ["/usr/bin/bwrap", "--dev-bind", "/", "/", "--tmpfs", "/tmp", "--"],
          });
          const bwrapLaunch = applyLaunchWrap(
            { command: "/bin/sh", args: ["-c", "cat /proc/self/cgroup"] },
            bwrapPrepared.wrap,
          );
          const bwrapRes = spawnSync(bwrapLaunch.command, bwrapLaunch.args, { encoding: "utf8" });
          assert(
            bwrapRes.status === 0 && bwrapRes.stdout.includes(workspaceSandboxTag("ws-bwrap")),
            "bwrap + cgroup composition failed: " + bwrapRes.stderr + " / " + bwrapRes.stdout,
          );
          await manager.teardownWorkspace("ws-bwrap");
        }

        // 7. Safe OOM isolation test: tight 24M cap + 0 swap on ws-oom; allocating 64M gets OOM-killed
        //    ONLY inside ws-oom while daemon (this process) and sibling ws-beta survive!
        await manager.reloadFromPersisted({ mode: "cgroup", memory: "24M", swap: "0" });
        const oomPrepared = await manager.prepareLaunch("ws-oom");
        const oomLaunch = applyLaunchWrap(
          {
            command: process.execPath,
            args: [
              "-e",
              "const bufs = []; for (let i = 0; i < 64; i++) { const b = Buffer.alloc(1024 * 1024, i); bufs.push(b); }",
            ],
          },
          oomPrepared.wrap,
        );
        const oomRes = spawnSync(oomLaunch.command, oomLaunch.args, { encoding: "utf8", timeout: 10_000 });
        assert(oomRes.status !== 0, "OOM allocator should have been killed");
        const oomStats = await manager.readWorkspaceStats("ws-oom");
        assert(oomStats !== null, "oomStats should exist");
        assert(oomRes.signal === "SIGKILL" || (oomStats.oomKills ?? 0) >= 1, "expected SIGKILL or oom_kill >= 1, got signal=" + oomRes.signal + " oomKills=" + oomStats.oomKills);
        assert(isAlive(orphanB), "sibling ws-beta MUST survive ws-oom OOM!");

        // Cleanup all test workspaces.
        await manager.teardownWorkspace("ws-oom");
        await manager.teardownWorkspace("ws-beta");
        await manager.teardownWorkspace("ws-concurrent");
        assert(!isAlive(orphanB), "orphanB cleaned up");
        console.log("CGROUP_V2_E2E_OK");
      `;

      const runnerPath = path.join(home, "runner.mjs");
      writeFileSync(runnerPath, runnerScript, "utf8");

      const res = spawnSync(
        "systemd-run",
        [
          ...userFlags,
          "--scope",
          "--quiet",
          "--collect",
          "-p",
          "Delegate=yes",
          "-p",
          "MemoryMax=268435456",
          "-p",
          "TasksMax=256",
          "-p",
          "OOMPolicy=continue",
          "--",
          "/bin/sh",
          "-c",
          trampoline,
          "tp-test-init",
          process.execPath,
          "--import",
          "tsx",
          runnerPath,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      if (res.status !== 0) {
        throw new Error(
          `cgroup v2 e2e failed (status=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
        );
      }
      expect(res.stdout).toContain("CGROUP_V2_E2E_OK");
    });

    it("enforces per-workspace systemd slices and kills detached orphans on teardown", async () => {
      const home = makeTempDir("paseo-systemd-ws-");
      const manager = new WorkspaceSandboxManager({
        paseoHome: home,
        config: resolveWorkspaceSandboxConfig({
          persisted: { mode: "systemd", memory: "64M", tasks: 64 },
          env: {},
        }).config,
        env: {},
      });
      await manager.initialize();
      expect(manager.activeBackend).toBe("systemd");

      const spawnDetachedInSlice = async (wsId: string, pidFile: string): Promise<number> => {
        const prepared = await manager.prepareLaunch(wsId, { env: {} });
        const launch = applyLaunchWrap(
          {
            command: process.execPath,
            args: [
              "-e",
              `const { spawn } = require("node:child_process");
               const fs = require("node:fs");
               const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
               fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
               c.unref();`,
            ],
          },
          prepared.wrap,
        );
        const res = spawnSync(launch.command, launch.args, { encoding: "utf8", timeout: 10_000 });
        expect(res.status).toBe(0);
        return Number(await waitForFile(pidFile));
      };

      const pidA = await spawnDetachedInSlice("ws-slice-a", path.join(home, "a.pid"));
      const pidB = await spawnDetachedInSlice("ws-slice-b", path.join(home, "b.pid"));
      expect(isPidAlive(pidA)).toBe(true);
      expect(isPidAlive(pidB)).toBe(true);

      try {
        // Verify spawn-vs-archive race serialization: launching while archiving is rejected cleanly.
        const teardownPromise = manager.teardownWorkspace("ws-slice-a");
        const racingLaunch = manager.prepareLaunch("ws-slice-a").catch((err: unknown) => err);
        const [, raceOutcome] = await Promise.all([teardownPromise, racingLaunch]);
        // Either rejected while archiving or ran strictly after teardown finished — never interleaved.
        if (raceOutcome instanceof Error) {
          expect(raceOutcome.message).toContain("is being archived");
        }
        expect(await waitForPidDead(pidA)).toBe(true);
        expect(isPidAlive(pidB)).toBe(true);
      } finally {
        await manager.teardownWorkspace("ws-slice-b");
        expect(await waitForPidDead(pidB)).toBe(true);
      }
    });
  },
);
