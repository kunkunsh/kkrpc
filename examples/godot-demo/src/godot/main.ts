import { Button, Callable, Color, Input, Key, Label, Node2D, OS, Rect2, Vector2 } from "godot"
import { RPCChannel } from "kkrpc"
import { godotChildProcessTransport } from "kkrpc/godot"
import type {
	Difficulty,
	DirectorAPI,
	GameMode,
	GameSnapshot,
	GodotGameAPI,
	PlayerSnapshot,
	WavePlan
} from "../shared/protocol"

const VIEW_W = 1200
const VIEW_H = 720
const ARENA_W = 780
const PANEL_X = ARENA_W
const PANEL_W = VIEW_W - ARENA_W

interface HazardEntity {
	x: number
	y: number
	vx: number
	vy: number
	life: number
	arming: number
}

interface OrbEntity {
	x: number
	y: number
	collected: boolean
}

const state = {
	mode: "ready" as GameMode,
	difficulty: "normal" as Difficulty,
	playerX: ARENA_W / 2,
	playerY: VIEW_H / 2,
	playerSize: 13,
	playerSpeed: 300,
	uiScale: 1,
	remoteMoveX: 0,
	remoteMoveY: 0,
	score: 0,
	highScore: 0,
	survivalMs: 0,
	hazards: [] as HazardEntity[],
	orbs: [] as OrbEntity[],
	trail: [] as Array<{ x: number; y: number }>,
	waveCooldown: 0.4,
	childPid: 0,
	latencyMs: 0,
	totalRpcCalls: 0,
	webUrl: "",
	lanUrls: [] as string[],
	wireLog: [] as string[]
}

function pushWireLog(entry: string): void {
	state.wireLog.unshift(entry)
	if (state.wireLog.length > 10) state.wireLog.length = 10
}

class NeonDodger extends Node2D {
	private channel: RPCChannel<GodotGameAPI, DirectorAPI> | null = null
	private director: DirectorAPI | null = null
	private frameCount = 0
	private animTime = 0

	private arenaTopLabel: any = null
	private centerOverlayLabel: any = null
	private startBtn: any = null
	private telemetryLabel: any = null
	private wireLogLabel: any = null
	private diffBtn: any = null
	private webBtn: any = null
	private zoomLabel: any = null
	private zoomKeyCooldown = 0

	_ready(): void {
		this._buildUI()
		void this._initBridge()
	}

	private _makeButton(
		text: string,
		x: number,
		y: number,
		w: number,
		h: number,
		onPress: () => void
	) {
		const btn = new Button()
		btn.text = text
		btn.position = new Vector2(x, y)
		btn.size = new Vector2(w, h)
		btn.add_theme_font_size_override("font_size", 16)
		btn.pressed.connect(Callable.create(this, onPress))
		this.add_child(btn)
		return btn
	}

	private _applyZoom(scale: number): number {
		const clamped = Math.round(Math.max(0.7, Math.min(2.0, scale)) * 100) / 100
		state.uiScale = clamped
		try {
			const win = (this as any).get_window?.()
			if (win) win.content_scale_factor = clamped
		} catch {
			// Ignore in headless mode without window scaling
		}
		if (this.zoomLabel) {
			this.zoomLabel.text = `Zoom: ${Math.round(clamped * 100)}%`
		}
		return clamped
	}

	private _buildUI(): void {
		this.arenaTopLabel = new Label()
		this.arenaTopLabel.position = new Vector2(20, 14)
		this.arenaTopLabel.add_theme_font_size_override("font_size", 18)
		this.add_child(this.arenaTopLabel)

		this.centerOverlayLabel = new Label()
		this.centerOverlayLabel.position = new Vector2(180, 235)
		this.centerOverlayLabel.add_theme_font_size_override("font_size", 20)
		this.add_child(this.centerOverlayLabel)

		this.startBtn = this._makeButton("Start Game (Space)", 285, 360, 210, 44, () => {
			void this._startRun()
		})

		const px = PANEL_X + 20
		const title = new Label()
		title.position = new Vector2(px, 14)
		title.text = "kkrpc/godot Live Bridge"
		title.add_theme_font_size_override("font_size", 21)
		this.add_child(title)

		this.telemetryLabel = new Label()
		this.telemetryLabel.position = new Vector2(px, 50)
		this.telemetryLabel.add_theme_font_size_override("font_size", 16)
		this.add_child(this.telemetryLabel)

		const bw = (PANEL_W - 52) / 2
		this._makeButton("Start / Restart", px, 205, bw, 36, () => {
			void this._startRun()
		})
		this._makeButton("Ping Bun Child", px + bw + 12, 205, bw, 36, () => {
			void this._pingDirector()
		})
		this._makeButton("Spawn +3 Orbs", px, 249, bw, 36, () => {
			this._spawnOrbsLocal(3)
			pushWireLog("local -> spawnOrbs(3)")
		})
		this.diffBtn = this._makeButton("Diff: NORMAL", px + bw + 12, 249, bw, 36, () => {
			const order: Difficulty[] = ["chill", "normal", "chaos"]
			const next = order[(order.indexOf(state.difficulty) + 1) % order.length]!
			state.difficulty = next
			this.diffBtn.text = `Diff: ${next.toUpperCase()}`
			pushWireLog(`local -> difficulty=${next}`)
		})
		this._makeButton("Zoom -", px, 293, 95, 34, () => {
			this._applyZoom(state.uiScale - 0.15)
			pushWireLog(`zoom -> ${Math.round(state.uiScale * 100)}%`)
		})
		this.zoomLabel = new Label()
		this.zoomLabel.position = new Vector2(px + 115, 298)
		this.zoomLabel.text = "Zoom: 100%"
		this.zoomLabel.add_theme_font_size_override("font_size", 16)
		this.add_child(this.zoomLabel)
		this._makeButton("Zoom +", px + PANEL_W - 135, 293, 95, 34, () => {
			this._applyZoom(state.uiScale + 0.15)
			pushWireLog(`zoom -> ${Math.round(state.uiScale * 100)}%`)
		})
		this.webBtn = this._makeButton("Open Web JS Controller", px, 335, PANEL_W - 40, 36, () => {
			if (state.webUrl) {
				OS.shell_open(state.webUrl)
				pushWireLog(`open -> ${state.webUrl}`)
			}
		})

		const logTitle = new Label()
		logTitle.position = new Vector2(px, 384)
		logTitle.text = "Live RPC Wire Log (Godot <-> Bun/JS)"
		logTitle.add_theme_font_size_override("font_size", 17)
		this.add_child(logTitle)

		this.wireLogLabel = new Label()
		this.wireLogLabel.position = new Vector2(px, 412)
		this.wireLogLabel.add_theme_font_size_override("font_size", 14)
		this.add_child(this.wireLogLabel)
	}

	private async _initBridge(): Promise<void> {
		try {
			const bunBin = OS.get_environment("KKRPC_BUN_BIN") || "bun"
			const directorScript = OS.get_environment("KKRPC_DIRECTOR_SCRIPT") || "../src/server.ts"

			const transport = godotChildProcessTransport({
				path: bunBin,
				args: ["run", directorScript]
			})
			state.childPid = transport.pid

			const godotApi: GodotGameAPI = {
				getState: async (): Promise<GameSnapshot> => ({
					mode: state.mode,
					score: state.score,
					highScore: state.highScore,
					survivalSec: Number((state.survivalMs / 1000).toFixed(1)),
					playerX: state.playerX,
					playerY: state.playerY,
					playerSpeed: state.playerSpeed,
					uiScale: state.uiScale,
					difficulty: state.difficulty,
					hazardCount: state.hazards.length,
					orbCount: state.orbs.length
				}),
				startOrRestart: async () => {
					pushWireLog("JS->Godot startOrRestart()")
					await this._startRun()
				},
				spawnOrbs: async (count = 3) => {
					const n = Math.max(1, Math.min(12, count))
					this._spawnOrbsLocal(n)
					pushWireLog(`JS->Godot spawnOrbs(${n})`)
					return state.orbs.length
				},
				spawnBurst: async (count = 6) => {
					const n = Math.max(1, Math.min(16, count))
					this._spawnBurstLocal(n)
					pushWireLog(`JS->Godot spawnBurst(${n})`)
					return state.hazards.length
				},
				setPlayerSpeed: async (speed: number) => {
					state.playerSpeed = Math.max(100, Math.min(600, speed))
					pushWireLog(`JS->Godot setPlayerSpeed(${state.playerSpeed})`)
					return state.playerSpeed
				},
				setDifficulty: async (level: Difficulty) => {
					state.difficulty = level
					if (this.diffBtn) this.diffBtn.text = `Diff: ${level.toUpperCase()}`
					pushWireLog(`JS->Godot setDifficulty("${level}")`)
					return state.difficulty
				},
				setUiZoom: async (scale: number) => {
					const applied = this._applyZoom(scale)
					pushWireLog(`JS->Godot setUiZoom(${applied})`)
					return applied
				},
				setRemoteInput: async (mx: number, my: number) => {
					state.remoteMoveX = Math.max(-1, Math.min(1, mx))
					state.remoteMoveY = Math.max(-1, Math.min(1, my))
				},
				clearHazards: async () => {
					const cleared = state.hazards.length
					state.hazards = []
					pushWireLog(`JS->Godot clearHazards() -> ${cleared}`)
					return cleared
				}
			}

			this.channel = new RPCChannel<GodotGameAPI, DirectorAPI>(transport, { expose: godotApi })
			this.director = this.channel.getAPI()

			const t0 = Date.now()
			state.totalRpcCalls++
			const info = await this.director.startRun()
			state.latencyMs = Date.now() - t0
			state.highScore = info.highScore
			state.webUrl = info.webUrl
			state.lanUrls = info.lanUrls ?? []
			pushWireLog(`Godot->Bun startRun() ${state.latencyMs}ms`)
			if (this.webBtn && state.webUrl) {
				this.webBtn.text = `Open Web JS UI (${state.webUrl})`
			}
			if (state.lanUrls.length > 0) {
				pushWireLog(`LAN Web: ${state.lanUrls[0]}`)
			}
		} catch (error) {
			pushWireLog(`Bridge error: ${String(error)}`)
			console.error("Failed to initialize bridge:", error)
		}
	}

	private async _pingDirector(): Promise<void> {
		if (!this.director) return
		const t0 = Date.now()
		state.totalRpcCalls++
		await this.director.ping()
		state.latencyMs = Date.now() - t0
		pushWireLog(`Godot->Bun ping() ${state.latencyMs}ms`)
	}

	private async _startRun(): Promise<void> {
		state.mode = "playing"
		state.playerX = ARENA_W / 2
		state.playerY = VIEW_H / 2
		state.score = 0
		state.survivalMs = 0
		state.hazards = []
		state.orbs = []
		state.trail = []
		state.waveCooldown = 0.25
		this._spawnOrbsLocal(3)

		if (this.director) {
			const t0 = Date.now()
			state.totalRpcCalls++
			const info = await this.director.startRun()
			state.latencyMs = Date.now() - t0
			state.highScore = info.highScore
			pushWireLog(`Godot->Bun startRun() ${state.latencyMs}ms`)
		}
	}

	private _spawnOrbsLocal(count: number): void {
		for (let i = 0; i < count; i++) {
			state.orbs.push({
				x: 64 + Math.random() * (ARENA_W - 128),
				y: 64 + Math.random() * (VIEW_H - 128),
				collected: false
			})
		}
		if (state.orbs.length > 14) state.orbs = state.orbs.slice(-14)
	}

	private _spawnBurstLocal(count: number): void {
		for (let i = 0; i < count; i++) {
			const angle = (Math.PI * 2 * i) / count
			const x = Math.max(24, Math.min(ARENA_W - 24, state.playerX + Math.cos(angle) * 240))
			const y = Math.max(24, Math.min(VIEW_H - 24, state.playerY + Math.sin(angle) * 240))
			state.hazards.push({
				x,
				y,
				vx: -Math.cos(angle) * 140,
				vy: -Math.sin(angle) * 140,
				life: 8,
				arming: 0.65
			})
		}
	}

	_process(delta: number): void {
		this.frameCount++
		this.animTime += delta
		this.zoomKeyCooldown = Math.max(0, this.zoomKeyCooldown - delta)

		if (this.zoomKeyCooldown <= 0) {
			if (Input.is_key_pressed(Key.KEY_EQUAL) || Input.is_key_pressed(Key.KEY_KP_ADD)) {
				this.zoomKeyCooldown = 0.2
				this._applyZoom(state.uiScale + 0.15)
			} else if (Input.is_key_pressed(Key.KEY_MINUS) || Input.is_key_pressed(Key.KEY_KP_SUBTRACT)) {
				this.zoomKeyCooldown = 0.2
				this._applyZoom(state.uiScale - 0.15)
			} else if (Input.is_key_pressed(Key.KEY_0)) {
				this.zoomKeyCooldown = 0.2
				this._applyZoom(1)
			}
		}

		if (state.mode !== "playing") {
			if (Input.is_key_pressed(Key.KEY_SPACE) || Input.is_key_pressed(Key.KEY_ENTER)) {
				void this._startRun()
			}
			this._syncUI()
			;(this as any).queue_redraw()
			return
		}

		state.survivalMs += delta * 1000
		this._handleInput(delta)
		this._updatePhysics(delta)
		this._checkCollisions()
		this._requestWaveIfReady(delta)
		this._syncUI()
		;(this as any).queue_redraw()
	}

	private _handleInput(delta: number): void {
		const right = Input.is_key_pressed(Key.KEY_D) || Input.is_key_pressed(Key.KEY_RIGHT) ? 1 : 0
		const left = Input.is_key_pressed(Key.KEY_A) || Input.is_key_pressed(Key.KEY_LEFT) ? 1 : 0
		const down = Input.is_key_pressed(Key.KEY_S) || Input.is_key_pressed(Key.KEY_DOWN) ? 1 : 0
		const up = Input.is_key_pressed(Key.KEY_W) || Input.is_key_pressed(Key.KEY_UP) ? 1 : 0
		const localX = right - left
		const localY = down - up
		const mx = localX !== 0 ? localX : state.remoteMoveX
		const my = localY !== 0 ? localY : state.remoteMoveY
		if (mx || my) {
			const len = Math.hypot(mx, my)
			state.playerX = Math.max(
				22,
				Math.min(ARENA_W - 22, state.playerX + (mx / len) * state.playerSpeed * delta)
			)
			state.playerY = Math.max(
				22,
				Math.min(VIEW_H - 22, state.playerY + (my / len) * state.playerSpeed * delta)
			)
		}
		if (this.frameCount % 2 === 0) {
			state.trail.push({ x: state.playerX, y: state.playerY })
			if (state.trail.length > 24) state.trail.shift()
		}
	}

	private _updatePhysics(delta: number): void {
		for (const h of state.hazards) {
			if (h.arming > 0) {
				h.arming = Math.max(0, h.arming - delta)
			} else {
				h.x += h.vx * delta
				h.y += h.vy * delta
			}
			h.life -= delta
		}
		state.hazards = state.hazards.filter(
			(h) => h.life > 0 && h.x > -30 && h.x < ARENA_W + 30 && h.y > -30 && h.y < VIEW_H + 30
		)
	}

	private _checkCollisions(): void {
		for (const h of state.hazards) {
			if (h.arming > 0) continue
			if (Math.hypot(state.playerX - h.x, state.playerY - h.y) < state.playerSize + 7) {
				state.mode = "gameover"
				if (state.score > state.highScore) state.highScore = state.score
				if (this.director) {
					state.totalRpcCalls++
					const t0 = Date.now()
					this.director
						.recordScore(state.score, state.survivalMs / 1000)
						.then((res) => {
							state.latencyMs = Date.now() - t0
							state.highScore = res.highScore
							pushWireLog(`Godot->Bun recordScore() ${state.latencyMs}ms`)
						})
						.catch((err) => console.error("recordScore failed:", err))
				}
				return
			}
		}

		for (const orb of state.orbs) {
			if (orb.collected) continue
			if (Math.hypot(state.playerX - orb.x, state.playerY - orb.y) < state.playerSize + 12) {
				orb.collected = true
				state.score += 100
				if (state.score > state.highScore) state.highScore = state.score
			}
		}
		state.orbs = state.orbs.filter((o) => !o.collected)
	}

	private _requestWaveIfReady(delta: number): void {
		state.waveCooldown -= delta
		if (state.waveCooldown > 0 || !this.director) return
		state.waveCooldown = state.difficulty === "chaos" ? 1.1 : 1.6

		const snapshot: PlayerSnapshot = {
			x: state.playerX,
			y: state.playerY,
			survivalSec: state.survivalMs / 1000,
			score: state.score,
			difficulty: state.difficulty
		}
		const t0 = Date.now()
		state.totalRpcCalls++
		this.director
			.requestWave(snapshot)
			.then((plan: WavePlan) => {
				state.latencyMs = Date.now() - t0
				for (const h of plan.hazards) {
					state.hazards.push({ ...h, arming: 0.65 })
				}
				if (state.hazards.length > 40) state.hazards = state.hazards.slice(-40)
				if (state.orbs.length < 5) {
					state.orbs.push(...plan.orbs.map((o) => ({ ...o, collected: false })))
				}
				pushWireLog(`Godot->Bun requestWave() +${plan.hazards.length}h ${state.latencyMs}ms`)
				if (plan.alert) pushWireLog(`! ${plan.alert.message}`)
			})
			.catch((err) => console.error("requestWave failed:", err))
	}

	private _syncUI(): void {
		if (this.arenaTopLabel) {
			this.arenaTopLabel.text = `SCORE: ${state.score}   |   HIGH: ${state.highScore}   |   TIME: ${(state.survivalMs / 1000).toFixed(1)}s`
		}
		if (this.startBtn) {
			this.startBtn.visible = state.mode !== "playing"
			this.startBtn.text = state.mode === "gameover" ? "Play Again (Space)" : "Start Game (Space)"
		}
		if (this.centerOverlayLabel) {
			this.centerOverlayLabel.visible = state.mode !== "playing"
			if (state.mode === "ready") {
				this.centerOverlayLabel.text =
					"NEON DODGER × kkrpc\nWASD / Arrow Keys to dodge & collect orbs\nControl remotely via the panel or Web JS UI"
			} else if (state.mode === "gameover") {
				this.centerOverlayLabel.text = `GAME OVER\nFinal Score: ${state.score}   |   Best: ${state.highScore}`
			}
		}
		if (this.telemetryLabel) {
			this.telemetryLabel.text = [
				`Child PID: ${state.childPid || "..."}   |   Status: ${this.director ? "Connected" : "Booting"}`,
				`Transport: kkrpc/godot (stdio JSONL)`,
				`Round-Trip Latency: ${state.latencyMs} ms`,
				`Difficulty: ${state.difficulty.toUpperCase()}   |   Speed: ${state.playerSpeed}`,
				`Active Hazards: ${state.hazards.length}   |   Orbs: ${state.orbs.length}`,
				`Total RPCs: ${state.totalRpcCalls}`
			].join("\n")
		}
		if (this.wireLogLabel) {
			this.wireLogLabel.text = state.wireLog.join("\n")
		}
	}

	_draw(): void {
		const draw = this as any

		// Left arena & right control panel backgrounds
		draw.draw_rect(new Rect2(0, 0, ARENA_W, VIEW_H), new Color(0.043, 0.063, 0.125, 1))
		draw.draw_rect(new Rect2(PANEL_X, 0, PANEL_W, VIEW_H), new Color(0.067, 0.094, 0.165, 1))

		// Subtle cyber grid in arena
		const gridColor = new Color(0.12, 0.2, 0.35, 0.35)
		for (let x = 48; x < ARENA_W; x += 48) {
			draw.draw_line(new Vector2(x, 0), new Vector2(x, VIEW_H), gridColor, 1)
		}
		for (let y = 48; y < VIEW_H; y += 48) {
			draw.draw_line(new Vector2(0, y), new Vector2(ARENA_W, y), gridColor, 1)
		}
		// Divider line
		draw.draw_line(
			new Vector2(PANEL_X, 0),
			new Vector2(PANEL_X, VIEW_H),
			new Color(0.13, 0.83, 0.93, 0.6),
			2
		)

		// Player trail
		for (let i = 0; i < state.trail.length; i++) {
			const pt = state.trail[i]!
			const alpha = ((i + 1) / state.trail.length) * 0.35
			draw.draw_circle(
				new Vector2(pt.x, pt.y),
				4 + (i / state.trail.length) * 5,
				new Color(0.13, 0.83, 0.93, alpha)
			)
		}

		// Bonus orbs
		const pulse = 9 + Math.sin(this.animTime * 6) * 2
		for (const orb of state.orbs) {
			draw.draw_circle(new Vector2(orb.x, orb.y), pulse + 4, new Color(0.98, 0.75, 0.14, 0.22))
			draw.draw_circle(new Vector2(orb.x, orb.y), 7, new Color(0.98, 0.85, 0.2, 0.95))
		}

		// Hazards (telegraph ring while arming, glowing red core once active)
		for (const h of state.hazards) {
			if (h.arming > 0) {
				const r = 10 + h.arming * 18
				draw.draw_circle(new Vector2(h.x, h.y), r, new Color(0.98, 0.44, 0.52, 0.25))
				draw.draw_circle(new Vector2(h.x, h.y), 5, new Color(0.98, 0.44, 0.52, 0.7))
			} else {
				draw.draw_circle(new Vector2(h.x, h.y), 13, new Color(0.98, 0.25, 0.35, 0.25))
				draw.draw_circle(new Vector2(h.x, h.y), 8, new Color(0.98, 0.25, 0.35, 0.95))
			}
		}

		// Player ship
		draw.draw_circle(
			new Vector2(state.playerX, state.playerY),
			19,
			new Color(0.13, 0.83, 0.93, 0.2)
		)
		draw.draw_rect(
			new Rect2(state.playerX - 11, state.playerY - 11, 22, 22),
			new Color(0.13, 0.83, 0.93, 1)
		)
		draw.draw_rect(
			new Rect2(state.playerX - 5, state.playerY - 5, 10, 10),
			new Color(0.9, 0.98, 1, 1)
		)
	}

	_exit_tree(): void {
		if (this.channel) {
			this.channel.destroy()
			this.channel = null
			this.director = null
		}
	}
}

export default NeonDodger
