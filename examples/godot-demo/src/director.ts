import { readFileSync, writeFileSync } from "fs"
import { dirname, join } from "path"
import { fileURLToPath } from "url"
import type {
	Difficulty,
	DirectorAlert,
	DirectorAPI,
	HazardSpec,
	OrbSpec,
	PlayerSnapshot,
	WavePlan
} from "./shared/protocol"

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCORES_FILE = join(__dirname, "..", ".godot-demo-scores.json")

const ARENA_W = 780
const ARENA_H = 720
const MARGIN = 28

let highScore = 0
let lastTierAnnounced = 1
let recordAnnouncedThisRun = false

function loadHighScore(): number {
	try {
		const data = JSON.parse(readFileSync(SCORES_FILE, "utf-8"))
		highScore = typeof data.highScore === "number" ? data.highScore : 0
	} catch {
		highScore = 0
	}
	return highScore
}

function saveHighScore(score: number): void {
	highScore = score
	try {
		writeFileSync(SCORES_FILE, JSON.stringify({ highScore }, null, 2))
	} catch {
		// Ignore persistence errors in read-only environments
	}
}

function difficultyMultiplier(difficulty: Difficulty): { count: number; speed: number } {
	if (difficulty === "chill") return { count: 0.7, speed: 0.75 }
	if (difficulty === "chaos") return { count: 1.6, speed: 1.35 }
	return { count: 1, speed: 1 }
}

function computeHazards(snapshot: PlayerSnapshot): HazardSpec[] {
	const tier = Math.floor(snapshot.survivalSec / 15) + 1
	const mult = difficultyMultiplier(snapshot.difficulty)
	const count = Math.max(2, Math.round((2 + tier) * mult.count))
	const speed = (110 + tier * 20) * mult.speed
	const hazards: HazardSpec[] = []

	for (let i = 0; i < count; i++) {
		const edge = (Math.floor(snapshot.survivalSec * 2) + i) % 4
		let x = ARENA_W / 2
		let y = ARENA_H / 2
		if (edge === 0) {
			x = MARGIN + ((i * 173 + snapshot.survivalSec * 67) % 1) * (ARENA_W - MARGIN * 2)
			y = MARGIN
		} else if (edge === 1) {
			x = ARENA_W - MARGIN
			y = MARGIN + ((i * 211 + snapshot.survivalSec * 53) % 1) * (ARENA_H - MARGIN * 2)
		} else if (edge === 2) {
			x = MARGIN + ((i * 197 + snapshot.survivalSec * 71) % 1) * (ARENA_W - MARGIN * 2)
			y = ARENA_H - MARGIN
		} else {
			x = MARGIN
			y = MARGIN + ((i * 157 + snapshot.survivalSec * 61) % 1) * (ARENA_H - MARGIN * 2)
		}
		const dx = snapshot.x - x
		const dy = snapshot.y - y
		const dist = Math.max(1, Math.hypot(dx, dy))
		hazards.push({
			x,
			y,
			vx: (dx / dist) * speed,
			vy: (dy / dist) * speed,
			life: 9
		})
	}
	return hazards
}

function computeOrbs(snapshot: PlayerSnapshot): OrbSpec[] {
	const count = snapshot.survivalSec < 1 ? 3 : 2
	const orbs: OrbSpec[] = []
	for (let i = 0; i < count; i++) {
		const angle = (snapshot.survivalSec * 1.7 + i * 2.1) % (Math.PI * 2)
		const rx = 140 + ((i * 83) % 180)
		const ry = 120 + ((i * 97) % 160)
		orbs.push({
			x: Math.max(48, Math.min(ARENA_W - 48, ARENA_W / 2 + Math.cos(angle) * rx)),
			y: Math.max(48, Math.min(ARENA_H - 48, ARENA_H / 2 + Math.sin(angle) * ry))
		})
	}
	return orbs
}

export function createDirectorAPI(
	getWebUrl: () => string,
	getLanUrls: () => string[] = () => []
): DirectorAPI {
	loadHighScore()

	return {
		async startRun() {
			lastTierAnnounced = 1
			recordAnnouncedThisRun = false
			return { highScore: loadHighScore(), webUrl: getWebUrl(), lanUrls: getLanUrls() }
		},

		async ping() {
			return { ok: true, serverTime: Date.now() }
		},

		async requestWave(snapshot: PlayerSnapshot): Promise<WavePlan> {
			const tier = Math.floor(snapshot.survivalSec / 15) + 1
			let alert: DirectorAlert | undefined

			if (snapshot.score > highScore && highScore > 0 && !recordAnnouncedThisRun) {
				recordAnnouncedThisRun = true
				saveHighScore(snapshot.score)
				alert = {
					type: "new-high-score",
					message: `NEW HIGH SCORE: ${snapshot.score}`,
					severity: "critical"
				}
			} else if (tier > lastTierAnnounced) {
				lastTierAnnounced = tier
				alert = {
					type: "tier-up",
					message: `TIER ${tier} ESCALATION`,
					severity: "warning"
				}
			}

			return {
				hazards: computeHazards(snapshot),
				orbs: computeOrbs(snapshot),
				alert
			}
		},

		async recordScore(score: number) {
			const prev = loadHighScore()
			const isNewRecord = score > prev
			if (isNewRecord) saveHighScore(score)
			return { highScore: Math.max(prev, score), isNewRecord }
		},

		async resetHighScore() {
			saveHighScore(0)
			return 0
		}
	}
}
