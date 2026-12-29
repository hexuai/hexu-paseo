import { execFile } from "node:child_process";
import { access, constants as fsConstants } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { ensurePrivateDirectoryAsync, writePrivateFileAtomic } from "../private-files.js";
import { daemonHomeTag, workspaceSandboxTag, type WorkspaceSandboxLimits } from "./config.js";

const execFileAsync = promisify(execFile);

export const WINDOWS_JOB_NAME_ENV = "PASEO_WIN_JOB_NAME";

const SAFE_JOB_NAME_RE = /^Local\\PaseoWorkspace_[a-f0-9]{8}_ws_[a-zA-Z0-9_]+$/;

// Win32 Job Object runner using P/Invoke in Windows PowerShell (Windows 8+ nested jobs).
// Supports:
// - `run <jobName> <memoryBytes> <tasks> <cpuRate> -- <command> [args...]`
//   Creates/opens the named Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (no breakaway),
//   applies limits, launches the child suspended, assigns it to the job, resumes it, and waits.
// - `configure <jobName> <memoryBytes> <tasks> <cpuRate>`
//   Creates/opens the named Job Object and updates limits.
// - `terminate <jobName>`
//   Opens the named Job Object and calls TerminateJobObject(hJob, 1).
const WINDOWS_JOB_HELPER_PS1 = `param(
  [Parameter(Mandatory=$true)][string]$Action,
  [Parameter(Mandatory=$true)][string]$JobName,
  [string]$MemoryBytes = "0",
  [string]$Tasks = "0",
  [string]$CpuRate = "0",
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PaseoWinJob {
  public const uint JOB_OBJECT_ASSIGN_PROCESS = 0x0001;
  public const uint JOB_OBJECT_SET_ATTRIBUTES = 0x0002;
  public const uint JOB_OBJECT_TERMINATE = 0x0008;
  public const uint JOB_OBJECT_ALL_ACCESS = 0x1F001F;

  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  public const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

  public const int JobObjectExtendedLimitInformation = 9;
  public const int JobObjectCpuRateControlInformation = 15;
  public const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1;
  public const uint JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4;

  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  public const uint INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
    public uint ControlFlags;
    public uint CpuRate;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public uint cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public uint dwX;
    public uint dwY;
    public uint dwXSize;
    public uint dwYSize;
    public uint dwXCountChars;
    public uint dwYCountChars;
    public uint dwFillAttribute;
    public uint dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr OpenJobObjectW(uint dwDesiredAccess, bool bInheritHandles, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbLen);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public static void Configure(IntPtr hJob, ulong memBytes, uint tasks, uint cpuRate) {
    var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (memBytes > 0) {
      flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
      ext.JobMemoryLimit = new UIntPtr(memBytes);
    }
    if (tasks > 0) {
      flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
      ext.BasicLimitInformation.ActiveProcessLimit = tasks;
    }
    ext.BasicLimitInformation.LimitFlags = flags;
    int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr extPtr = Marshal.AllocHGlobal(extSize);
    try {
      Marshal.StructureToPtr(ext, extPtr, false);
      SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, extPtr, (uint)extSize);
    } finally {
      Marshal.FreeHGlobal(extPtr);
    }
    if (cpuRate > 0) {
      var cpu = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
      cpu.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
      cpu.CpuRate = Math.Min(10000u, Math.Max(1u, cpuRate));
      int cpuSize = Marshal.SizeOf(typeof(JOBOBJECT_CPU_RATE_CONTROL_INFORMATION));
      IntPtr cpuPtr = Marshal.AllocHGlobal(cpuSize);
      try {
        Marshal.StructureToPtr(cpu, cpuPtr, false);
        SetInformationJobObject(hJob, JobObjectCpuRateControlInformation, cpuPtr, (uint)cpuSize);
      } finally {
        Marshal.FreeHGlobal(cpuPtr);
      }
    }
  }

  public static string QuoteArg(string arg) {
    if (arg == null) return "\\"\\"";
    if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\\t', '"' }) < 0) return arg;
    var sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    for (int i = 0; i < arg.Length; i++) {
      if (arg[i] == '\\\\') { bs++; }
      else if (arg[i] == '"') { sb.Append('\\\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { sb.Append('\\\\', bs); bs = 0; sb.Append(arg[i]); }
    }
    sb.Append('\\\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }
}
"@

if ($Action -eq "terminate") {
  $hJob = [PaseoWinJob]::OpenJobObjectW([PaseoWinJob]::JOB_OBJECT_TERMINATE, $false, $JobName)
  if ($hJob -ne [IntPtr]::Zero) {
    [void][PaseoWinJob]::TerminateJobObject($hJob, 1)
    [void][PaseoWinJob]::CloseHandle($hJob)
  }
  exit 0
}

$hJob = [PaseoWinJob]::CreateJobObjectW([IntPtr]::Zero, $JobName)
if ($hJob -eq [IntPtr]::Zero) {
  throw "CreateJobObjectW failed for $JobName"
}
try {
  [PaseoWinJob]::Configure($hJob, [uint64]$MemoryBytes, [uint32]$Tasks, [uint32]$CpuRate)
  if ($Action -eq "configure") {
    exit 0
  }
  $cmdArgs = $Rest
  if ($cmdArgs.Count -gt 0 -and $cmdArgs[0] -eq "--") {
    $cmdArgs = $cmdArgs[1..($cmdArgs.Count - 1)]
  }
  if ($cmdArgs.Count -eq 0) { throw "Missing command" }
  $quoted = ($cmdArgs | ForEach-Object { [PaseoWinJob]::QuoteArg($_) }) -join " "
  $si = New-Object PaseoWinJob+STARTUPINFO
  $si.cb = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($si)
  $pi = New-Object PaseoWinJob+PROCESS_INFORMATION
  $ok = [PaseoWinJob]::CreateProcessW($null, (New-Object System.Text.StringBuilder($quoted)), [IntPtr]::Zero, [IntPtr]::Zero, $true, [PaseoWinJob]::CREATE_SUSPENDED, [IntPtr]::Zero, $null, [ref]$si, [ref]$pi)
  if (-not $ok) {
    throw "CreateProcessW failed: $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  try {
    if (-not [PaseoWinJob]::AssignProcessToJobObject($hJob, $pi.hProcess)) {
      [void][PaseoWinJob]::TerminateProcess($pi.hProcess, 1)
      throw "AssignProcessToJobObject failed"
    }
    [void][PaseoWinJob]::ResumeThread($pi.hThread)
    [void][PaseoWinJob]::WaitForSingleObject($pi.hProcess, [PaseoWinJob]::INFINITE)
    [uint32]$code = 0
    [void][PaseoWinJob]::GetExitCodeProcess($pi.hProcess, [ref]$code)
    exit ([int]$code)
  } finally {
    [void][PaseoWinJob]::CloseHandle($pi.hThread)
    [void][PaseoWinJob]::CloseHandle($pi.hProcess)
  }
} finally {
  [void][PaseoWinJob]::CloseHandle($hJob)
}
`;

async function resolvePowerShellPath(): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const candidate = path.win32.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  try {
    await access(candidate, fsConstants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

export async function probeWindowsJobSupport(): Promise<{ powershellPath: string } | null> {
  const powershellPath = await resolvePowerShellPath();
  if (!powershellPath) return null;
  return { powershellPath };
}

export function isSafeWindowsJobName(jobName: string): boolean {
  return SAFE_JOB_NAME_RE.test(jobName);
}

/**
 * Windows nested Job Objects backend (Windows 8+).
 * Each workspace gets a named Job Object (`Local\PaseoWorkspace_<home>_<ws>`) with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, disallowed breakaway, and optional memory/CPU/process caps.
 *
 * NOTE: Not built or executed on Windows from this Linux host; verify on a Windows runner.
 */
export class WindowsJobBackend {
  readonly kind = "job" as const;
  private readonly dir: string;
  private readonly helperPath: string;
  private readonly homeTag: string;
  private helperReady = false;

  constructor(
    paseoHome: string,
    private readonly powershellPath: string,
  ) {
    this.dir = path.join(paseoHome, "workspace-sandboxes");
    this.helperPath = path.join(this.dir, "win-job-runner.ps1");
    this.homeTag = daemonHomeTag(paseoHome);
  }

  jobName(workspaceId: string): string {
    return `Local\\PaseoWorkspace_${this.homeTag}_${workspaceSandboxTag(workspaceId)}`;
  }

  private async ensureHelper(): Promise<void> {
    if (this.helperReady) return;
    await ensurePrivateDirectoryAsync(this.dir);
    await writePrivateFileAtomic(this.helperPath, WINDOWS_JOB_HELPER_PS1);
    this.helperReady = true;
  }

  private limitArgs(
    limits: WorkspaceSandboxLimits,
    hostCpuCount: number,
  ): [string, string, string] {
    const memoryBytes = limits.memoryBytes !== undefined ? String(limits.memoryBytes) : "0";
    const tasks = limits.tasks !== undefined ? String(limits.tasks) : "0";
    // Windows CpuRate is in 1/100ths of a percent of total system CPU (1..10000).
    const cpuRate =
      limits.cpuCores !== undefined && hostCpuCount > 0
        ? String(
            Math.min(10_000, Math.max(1, Math.round((limits.cpuCores / hostCpuCount) * 10_000))),
          )
        : "0";
    return [memoryBytes, tasks, cpuRate];
  }

  async ensureWorkspace(
    workspaceId: string,
    limits: WorkspaceSandboxLimits,
    hostCpuCount: number,
  ): Promise<{ jobName: string; wrap: LaunchWrap; env: Record<string, string> }> {
    await this.ensureHelper();
    const jobName = this.jobName(workspaceId);
    const [memoryBytes, tasks, cpuRate] = this.limitArgs(limits, hostCpuCount);
    const wrap: LaunchWrap = [
      this.powershellPath,
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      this.helperPath,
      "run",
      jobName,
      memoryBytes,
      tasks,
      cpuRate,
      "--",
    ];
    return {
      jobName,
      wrap,
      env: { [WINDOWS_JOB_NAME_ENV]: jobName },
    };
  }

  async applyLimitsToJob(
    jobName: string,
    limits: WorkspaceSandboxLimits,
    hostCpuCount: number,
  ): Promise<void> {
    if (!isSafeWindowsJobName(jobName)) return;
    await this.ensureHelper();
    const [memoryBytes, tasks, cpuRate] = this.limitArgs(limits, hostCpuCount);
    await execFileAsync(
      this.powershellPath,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        this.helperPath,
        "configure",
        jobName,
        memoryBytes,
        tasks,
        cpuRate,
      ],
      { timeout: 10_000, windowsHide: true },
    );
  }

  async teardownJob(jobName: string): Promise<void> {
    if (!isSafeWindowsJobName(jobName)) return;
    await this.ensureHelper();
    try {
      await execFileAsync(
        this.powershellPath,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          this.helperPath,
          "terminate",
          jobName,
        ],
        { timeout: 10_000, windowsHide: true },
      );
    } catch {
      // Job already gone.
    }
  }
}
