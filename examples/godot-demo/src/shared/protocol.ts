export type GameMode = "ready" | "playing" | "gameover"
export type Difficulty = "chill" | "normal" | "chaos"

export interface PlayerSnapshot {
	x: number
	y: number
	survivalSec: number
	score: number
	difficulty: Difficulty
}

export interface HazardSpec {
	x: number
	y: number
	vx: number
	vy: number
	life: number
}

export interface OrbSpec {
	x: number
	y: number
}

export interface WavePlan {
	hazards: HazardSpec[]
	orbs: OrbSpec[]
	alert?: DirectorAlert
}

export interface DirectorAlert {
	type: "tier-up" | "new-high-score" | "warning"
	message: string
	severity: "info" | "warning" | "critical"
}

export interface GameSnapshot {
	mode: GameMode
	score: number
	highScore: number
	survivalSec: number
	playerX: number
	playerY: number
	playerSpeed: number
	uiScale: number
	difficulty: Difficulty
	hazardCount: number
	orbCount: number
}

/** Exposed by the Bun child process, called by Godot. */
export interface DirectorAPI {
	startRun(): Promise<{ highScore: number; webUrl: string; lanUrls: string[] }>
	ping(): Promise<{ ok: true; serverTime: number }>
	requestWave(snapshot: PlayerSnapshot): Promise<WavePlan>
	recordScore(
		score: number,
		survivalSec: number
	): Promise<{ highScore: number; isNewRecord: boolean }>
	resetHighScore(): Promise<number>
}

/** Exposed by Godot, called by Bun / Web JS controller. */
export interface GodotGameAPI {
	getState(): Promise<GameSnapshot>
	startOrRestart(): Promise<void>
	spawnOrbs(count?: number): Promise<number>
	spawnBurst(count?: number): Promise<number>
	setPlayerSpeed(speed: number): Promise<number>
	setDifficulty(level: Difficulty): Promise<Difficulty>
	setUiZoom(scale: number): Promise<number>
	setRemoteInput(mx: number, my: number): Promise<void>
	clearHazards(): Promise<number>
}
