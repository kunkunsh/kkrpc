# Neon Dodger × kkrpc (GodotJS Demo)

A playable 2D arcade demo showcasing bidirectional `kkrpc/godot` RPC between a **GodotJS** game loop (`godotChildProcessTransport`) and a **Bun** child process (`nodeStdioTransport`), complete with a **WebSocket-backed Browser JS Controller** that lets you steer the game from a browser on the same machine or across your LAN.

## Architecture

```text
Browser JS (WASD / Buttons) ──WebSocket──▶ Bun Child (server.ts) ◀──stdio JSONL (kkrpc)──▶ GodotJS (main.ts)
                                              │                                                 │
                                    DirectorAPI (waves, scores)                       GodotGameAPI (input, orbs, zoom)
```

- **GodotJS (`src/godot/main.ts`)**: Runs the 60fps 2D arena, renders the live `kkrpc` wire log & telemetry panel, and exposes `GodotGameAPI` so external JS can steer the ship, spawn orbs/hazards, change speed/difficulty, or zoom the UI.
- **Bun Child (`src/server.ts`, `src/director.ts`)**: Generates deterministic wave plans (`DirectorAPI`), persists high scores to `.godot-demo-scores.json`, and serves the Web JS Controller (`src/web-ui.ts`) on port `4173` (`0.0.0.0`).

## Prerequisites

Install the GodotJS editor once (downloaded to gitignored `packages/kkrpc/godot/.editor-4.6.1/`):

```bash
pnpm --filter kkrpc prepare:godot-js
```

## Play

```bash
pnpm --filter godot-demo play
```

This builds `godot/main.js`, imports the Godot project, launches the game window, and prints both the local and LAN Web Controller URLs:

- **In Godot**: Move with `WASD` / `Arrow Keys`, press `Space` / `Enter` to start or restart, use `Zoom -` / `Zoom +` (or `-` / `=` / `0`) to scale the UI, or click **Open Web JS UI**.
- **In Browser (Local or LAN)**: Open `http://127.0.0.1:4173` (or the printed `http://<lan-ip>:4173` from another device), keep focus on the page, and steer the ship in Godot with `WASD` / `Arrow Keys` or the on-screen D-pad.

## Scripts & Tests

```bash
pnpm --filter godot-demo build:godot   # Bundle src/godot/main.ts -> godot/main.js (CJS, external: godot)
pnpm --filter godot-demo check-types   # tsc --noEmit
pnpm --filter godot-demo test          # Run stdio RPC integration tests against src/server.ts
```
