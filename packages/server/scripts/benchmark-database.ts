/**
 * Where the daemon spends time in SQLite.
 *
 *   bun packages/server/scripts/benchmark-database.ts [--size small|typical|large] [--seed N]
 *     [--repeats N] [--workload a,b] [--checkout DIR] [--out FILE] [--fsync] [--no-perf]
 *     [--no-instrument]
 *   bun packages/server/scripts/benchmark-database.ts --compare before.json after.json
 *
 * Each workload runs in its own process on a fresh copy of a cached dataset in `--root`, by
 * default `.scratch/db-bench/` in this checkout. It never opens `~/.paseo`. Name both reports with
 * `--out` when comparing uncommitted changes, as the default name carries only the commit.
 * The first run of a size generates its dataset (about 90 s and 1.3 GB for large).
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  datasetDirectory,
  generate,
  readManifest,
  SIZES,
  type Manifest,
} from "./benchmark-database/dataset.js";
import { Collector, instrumentSqlite, instrumentStores } from "./benchmark-database/instrument.js";
import {
  compare,
  format,
  quantile,
  type Report,
  type WorkloadResult,
} from "./benchmark-database/report.js";
import { loadTarget } from "./benchmark-database/target.js";
import { WORKLOADS, type WorkloadName } from "./benchmark-database/workloads.js";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BEGIN_MARK = "/__bench_begin";
const END_MARK = "/__bench_end";

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    size: { type: "string", default: "large" },
    seed: { type: "string", default: "1" },
    repeats: { type: "string", default: "10" },
    workload: { type: "string", default: Object.keys(WORKLOADS).join(",") },
    checkout: { type: "string", default: repository },
    root: { type: "string", default: join(repository, ".scratch/db-bench") },
    out: { type: "string" },
    fsync: { type: "boolean", default: false },
    "no-perf": { type: "boolean", default: false },
    "no-instrument": { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
    child: { type: "string" },
    result: { type: "string" },
    control: { type: "string" },
  },
});

const size = flags.size;
const seed = Number(flags.seed);
const repeats = Number(flags.repeats);
const checkout = resolve(flags.checkout);
const root = resolve(flags.root);
if (!SIZES[size]) throw new Error(`Unknown size '${size}'`);
if (!Number.isInteger(seed) || !Number.isInteger(repeats) || repeats < 1) {
  throw new Error("--seed and --repeats take positive integers");
}
if (root.startsWith(join(process.env.HOME ?? "/", ".paseo"))) {
  throw new Error("The benchmark does not run inside ~/.paseo");
}

/** Turns `perf stat` counting on around the measured parts of this process. */
function perfSwitch(directory: string | undefined) {
  if (!directory) return { enable() {}, disable() {} };
  const control = openSync(join(directory, "control"), "w");
  const ack = openSync(join(directory, "ack"), "r");
  const buffer = Buffer.alloc(16);
  const send = (command: string) => {
    writeSync(control, `${command}\n`);
    readSync(ack, buffer);
  };
  return { enable: () => send("enable"), disable: () => send("disable") };
}

async function runChild(name: WorkloadName): Promise<void> {
  const home = dirname(flags.result!);
  const manifest = JSON.parse(readFileSync(join(home, "manifest.json"), "utf8")) as Manifest;
  const target = await loadTarget(checkout);
  const collector = new Collector();
  if (!flags["no-instrument"]) {
    instrumentSqlite(collector);
    instrumentStores(collector, target);
  }
  // Ends a stuck child even when the process that started it is gone.
  setTimeout(() => process.exit(2), 300_000).unref();
  const perf = perfSwitch(flags.control);
  const counters: Record<string, number> = {};
  let measuring = false;
  const workload = await WORKLOADS[name]({
    target,
    collector,
    manifest,
    home,
    seed,
    counters,
    async measure(run) {
      if (!measuring) return run();
      existsSync(BEGIN_MARK);
      perf.enable();
      collector.begin();
      const start = performance.now();
      await run();
      const wallMs = performance.now() - start;
      collector.end(wallMs);
      perf.disable();
      existsSync(END_MARK);
    },
  });
  await workload.repeat();
  measuring = true;
  for (let repeat = 0; repeat < repeats; repeat++) await workload.repeat();
  await workload.close();

  const result: WorkloadResult = {
    workload: name,
    repeats: collector.repeats,
    statements: [...collector.statements]
      .map(([sql, stats]) => ({
        sql,
        methods: [...stats.methods],
        calls: stats.calls / repeats,
        rows: stats.rows / repeats,
        totalMs: stats.totalMs / repeats,
        prepares: stats.prepares / repeats,
        meanMs: stats.totalMs / (stats.calls || 1),
        p50Ms: quantile(stats.durations, 0.5),
        p95Ms: quantile(stats.durations, 0.95),
      }))
      .sort((a, b) => b.totalMs - a.totalMs),
    methods: Object.fromEntries(
      [...collector.methods].map(([method, stats]) => [
        method,
        {
          calls: stats.calls / repeats,
          totalMs: stats.totalMs / repeats,
          sqlMs: stats.sqlMs / repeats,
          jsonMs: stats.jsonMs / repeats,
          zodMs: stats.zodMs / repeats,
        },
      ]),
    ),
    counters: Object.fromEntries(
      Object.entries(counters).map(([counter, total]) => [counter, total / repeats]),
    ),
  };
  writeFileSync(flags.result!, JSON.stringify(result));
}

function fresh(directory: string, dataset: string): string {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  // A reflink where the file system has them.
  copyFileSync(join(dataset, "paseo.db"), join(directory, "paseo.db"), constants.COPYFILE_FICLONE);
  copyFileSync(join(dataset, "manifest.json"), join(directory, "manifest.json"));
  return directory;
}

function childArguments(name: string, directory: string, count: number): string[] {
  const script = fileURLToPath(import.meta.url);
  const loader = process.versions.bun ? [] : ["--import", "tsx"];
  return [
    ...loader,
    script,
    `--child=${name}`,
    `--result=${join(directory, "result.json")}`,
    `--checkout=${checkout}`,
    `--size=${size}`,
    `--seed=${seed}`,
    `--repeats=${count}`,
    ...(flags["no-instrument"] ? ["--no-instrument"] : []),
  ];
}

function runProcess(command: string, args: string[]): void {
  const child = spawnSync(command, args, {
    stdio: ["ignore", "inherit", "pipe"],
    timeout: 360_000,
    encoding: "utf8",
  });
  // `perf stat` reports each control command.
  process.stderr.write((child.stderr ?? "").replace(/^Events (en|dis)abled\n/gm, ""));
  if (child.status !== 0) {
    throw new Error(`${command} failed with ${child.status ?? child.signal}`);
  }
}

function measureWorkload(name: string, directory: string): WorkloadResult {
  const usePerf = !flags["no-perf"];
  const args = childArguments(name, directory, repeats);
  const output = join(directory, "perf.txt");
  if (usePerf) {
    execFileSync("mkfifo", [join(directory, "control"), join(directory, "ack")]);
    runProcess("perf", [
      "stat",
      "-e",
      "instructions:u",
      "-x,",
      "-o",
      output,
      "-D",
      "-1",
      "--control",
      `fifo:${join(directory, "control")},${join(directory, "ack")}`,
      "--",
      process.execPath,
      ...args,
      `--control=${directory}`,
    ]);
  } else {
    runProcess(process.execPath, args);
  }
  const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8")) as WorkloadResult;
  if (usePerf) {
    const line = readFileSync(output, "utf8")
      .split("\n")
      .find((entry) => entry.includes("instructions"));
    const total = Number(line?.split(",")[0]);
    if (Number.isFinite(total) && total > 0) result.instructions = total / repeats;
  }
  return result;
}

/** Counts fsync calls inside the measured parts, in a separate short run under strace. */
function traceFsync(name: string, directory: string): WorkloadResult["fsync"] {
  const count = Math.min(3, repeats);
  const trace = join(directory, "strace.txt");
  runProcess("strace", [
    "-f",
    "-T",
    "-e",
    "trace=fsync,fdatasync,access,faccessat,faccessat2,stat,statx,newfstatat",
    "-o",
    trace,
    process.execPath,
    ...childArguments(name, directory, count),
  ]);
  let inside = false;
  let mainThread = "";
  let calls = 0;
  let ms = 0;
  let mainThreadCalls = 0;
  let mainThreadMs = 0;
  const pending = new Set<string>();
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    const thread = line.split(" ", 1)[0]!;
    if (line.includes(BEGIN_MARK)) {
      inside = true;
      mainThread = thread;
    } else if (line.includes(END_MARK)) {
      inside = false;
    } else if (/(fsync|fdatasync)/.test(line)) {
      // A call another thread interrupts is split over two lines.
      if (line.includes("unfinished")) {
        if (inside) pending.add(thread);
        continue;
      }
      if (!inside && !pending.delete(thread)) continue;
      const seconds = Number(/<([\d.]+)>$/.exec(line)?.[1] ?? 0);
      calls++;
      ms += seconds * 1000;
      if (thread === mainThread) {
        mainThreadCalls++;
        mainThreadMs += seconds * 1000;
      }
    }
  }
  return {
    calls: calls / count,
    ms: ms / count,
    mainThreadCalls: mainThreadCalls / count,
    mainThreadMs: mainThreadMs / count,
  };
}

async function runAll(): Promise<void> {
  mkdirSync(root, { recursive: true });
  const target = await loadTarget(checkout);
  const dataset = datasetDirectory(target, root, size, seed);
  let manifest = readManifest(dataset);
  if (!manifest) {
    console.error(`Generating the ${size} dataset in ${dataset}`);
    const start = performance.now();
    manifest = await generate(target, dataset, size, seed);
    console.error(`Generated in ${((performance.now() - start) / 1000).toFixed(0)} s`);
  }
  const loadAverage = loadavg()[0]!;
  const started = performance.now();
  const workloads: WorkloadResult[] = [];
  for (const name of flags.workload.split(",")) {
    if (!(name in WORKLOADS)) throw new Error(`Unknown workload '${name}'`);
    const directory = fresh(join(root, "work", name), dataset);
    const start = performance.now();
    const result = measureWorkload(name, directory);
    if (flags.fsync) result.fsync = traceFsync(name, fresh(directory, dataset));
    workloads.push(result);
    rmSync(directory, { recursive: true, force: true });
    console.error(`${name}: ${((performance.now() - start) / 1000).toFixed(1)} s`);
  }
  console.error(`All workloads: ${((performance.now() - started) / 1000).toFixed(1)} s`);

  const report: Report = {
    checkout,
    revision: execFileSync("git", ["-C", checkout, "rev-parse", "--short", "HEAD"])
      .toString()
      .trim(),
    runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
    size,
    seed,
    rows: manifest.rows,
    bytes: manifest.bytes,
    loadAverage,
    workloads,
  };
  const out = flags.out ?? join(root, `result-${size}-${report.revision}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(flags["no-instrument"] ? JSON.stringify(workloads) : format(report));
  console.error(`Wrote ${out}`);
}

if (flags.compare) {
  const [before, after] = positionals.map(
    (path) => JSON.parse(readFileSync(path, "utf8")) as Report,
  );
  if (!before || !after) throw new Error("--compare takes two report files");
  console.log(compare(before, after));
} else if (flags.child) {
  await runChild(flags.child as WorkloadName);
  // Stream timers and provider refreshes would otherwise hold the process open.
  process.exit(0);
} else {
  await runAll();
}
