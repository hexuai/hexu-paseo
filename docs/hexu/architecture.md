# hexu-paseo architecture

`hexu-paseo` is hexu's maintained fork of upstream [Paseo](https://github.com/getpaseo/paseo) on branch `0.23.2-tp`. It serves as one backend for [hexu](https://github.com/maci0/hexu), supplying the daemon runtime, protocol schemas, provider adapters, MCP server, terminal workers, and relay client that `hexu-server` compiles and packages for `hexu-ui` and the `hexu` CLI.

Back to [docs/hexu/README.md](README.md).

## Position in the hexu platform

hexu separates user-facing tools from individual backends so additional backends can run behind the same CLI and desktop app:

| Component | Role |
| --- | --- |
| `hexu` | Unified user-facing CLI across every backend (`hexu start`, `hexu status`, `hexu doctor`, `hexu service`) |
| `hexu-ui` | Native Rust desktop app for Linux, macOS, and Windows |
| `hexu-server` | Optional background service packaging a compiled backend without Node.js (runs `hexu-paseo` today) |
| `hexu-paseo` | This repository: Paseo-compatible backend implementation on `0.23.2-tp` |
| `hexu-installer` | Standalone desktop onboarding installer (such as `hexu-installer.exe` on Windows) |
| `hexu-cloud` | Planned hosted service for accounts, billing, and provisioning, running `hexu-server` per machine |

## Naming and interop boundaries

hexu uses hexu names for hexu-owned executables and paths, while keeping upstream Paseo names strictly at protocol, package, and runtime interop boundaries (per [maci0/hexu-brand](https://github.com/maci0/hexu-brand)):

| Boundary | hexu-owned naming | Preserved Paseo interop |
| --- | --- | --- |
| Backend and service | `hexu-paseo`, `hexu-server` (release 1 distributed `hexud-<os>-<arch>`) | `@getpaseo/*` npm workspace package names |
| Native helper binaries | `hexu-paseo-daemon`, `hexu-paseo-worker`, `hexu-paseo-terminal-worker`, `hexu-paseo-speech-worker`, `libhexu-paseo-pty` | Fallback resolution for `paseo-*` and `libpaseo-pty` |
| Worker flags and markers | Release directory layout under `opt/hexu/current` | `--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`, `PASEO_WORKER_BIN` |
| Data directory | `~/.hexu/paseo` (links to upstream home) | `~/.paseo`, `PASEO_HOME`, `PASEO_LISTEN` |
| Wire protocol | Feature-gated extensions and TP3 binary transport | Upstream JSON WebSocket protocol, `server_info.features.*`, `COMPAT(name)` shims |

## Capabilities on `0.23.2-tp` over upstream `0.23.2`

Fork additions stay localized to server, protocol, plugin, and skill seams so upstream merges stay clean:

### Orchestration, MCP, and plugins

- **`detach_agent` MCP tool:** detaches agents locally or on a remote `serverId` with short-ID resolution, lineage checks, workspace update broadcasts, and parent-bound subscription cleanup (documented in [public-docs/reference/mcp.md](../../public-docs/reference/mcp.md)).
- **Workspace boards and swarm bridge:** board posts, pins, threads, LAN workspace controls, and confirmed board deletion with permission-checked server plugin actions.
- **Eager agent tools:** allows plugins to expose agent tools in the prompt from the start of a turn.
- **Microagent provider:** adds the microagent provider alongside upstream agent providers and hardens provider lifecycles, subagent recognition, and Vertex AI Claude model validation.

### Terminals, voice, and reliability

- **Terminal transport and remote workflows:** byte-offset terminal output resume, reverse loopback port forwarding, private uploads, and opt-in clipboard sync.
- **Live local dictation:** streams local dictation text while speaking and caps CPU inference threads to free cores.
- **Graceful daemon handover and worker hot-reload:** keeps active agents alive across daemon handover and resolves native worker binaries through `opt/hexu/current` ([native-worker-resolution.ts](../../packages/server/scripts/native-worker-resolution.ts)).
- **Atomicity and Git defaults:** hardens daemon, workspace, Git, schedule, and skill state transitions; defaults daemon Git commands to regular `git`; aligns storage tests with bounded agent storage.

## Protocol compatibility contract

Every protocol change in [packages/protocol/](../../packages/protocol/) must follow [../protocol-compatibility.md](../protocol-compatibility.md):

1. Keep wire compatibility bidirectional between newer `hexu-ui` clients and standard Paseo daemons, and between older clients and `hexu-paseo`.
2. Gate optional capabilities behind `server_info.features.*`.
3. Mark temporary compatibility shims with `COMPAT(name)` so they can be retired once minimum supported versions advance.
4. Keep upstream daemon subsystems documented once in [../architecture.md](../architecture.md), [../data-model.md](../data-model.md), and [../agent-lifecycle.md](../agent-lifecycle.md) instead of duplicating them here.
