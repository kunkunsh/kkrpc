/**
 * Per-page-load client identity. Kept in memory on purpose: sessionStorage is copied
 * into tabs opened with window.open, which would give two tabs the same session id.
 * A reload is a new demo session; reconnects inside one page keep the same id.
 */

export interface ClientIdentity {
	sessionId: string
	label: string
}

const id = randomToken(16)
const defaultLabel = `Browser ${id.slice(0, 4).toUpperCase()}`

export function getIdentity(search = window.location.search): ClientIdentity {
	let label = defaultLabel
	try {
		const fromUrl = new URLSearchParams(search).get("label")
		if (fromUrl) label = fromUrl.slice(0, 32)
	} catch {
		// Malformed URL: keep the default label.
	}
	return { sessionId: id, label }
}

export function rpcUrl(loc: Location = window.location): string {
	const scheme = loc.protocol === "https:" ? "wss:" : "ws:"
	return `${scheme}//${loc.host}/rpc`
}

function randomToken(bytes: number): string {
	const data = new Uint8Array(bytes)
	crypto.getRandomValues(data)
	return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("")
}
