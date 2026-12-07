/**
 * Shared constants and the byte codec. No Node or DOM specifics: runs in Bun and in browsers.
 */

/** Bumped when the wire contract changes incompatibly. `system.hello` rejects other values. */
export const PROTOCOL_VERSION = 1

export const LIMITS = {
	/** Largest single CRDT update accepted by `docs.push`, in raw bytes (a pasted 5 MB text is ~5.5 MB). */
	maxUpdateBytes: 8 * 1024 * 1024,
	/** WebSocket frame ceiling. Must exceed the base64 form of maxUpdateBytes (x4/3) plus envelope. */
	maxInboundPayloadBytes: 16 * 1024 * 1024,
	/** Soft cap: once a document's visible text is longer than this, further pushes to it are refused. */
	maxDocChars: 20_000_000,
	/**
	 * Hard cap on the total raw bytes of accepted pushes per document, for the life of the server
	 * (duplicates and deleted text included). This, not maxDocChars, is what bounds a document's memory.
	 */
	maxRoomBytes: 64 * 1024 * 1024,
	/** Documents held in memory at once. Documents with content stay until the server restarts. */
	maxDocs: 50,
	maxSubscribers: 200,
	/** Merge a slow subscriber's pending updates into one when more than this many are waiting. */
	mailboxCollapseAt: 256
} as const

export const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/

/** The Y.Text name used for the document body on both sides. */
export const TEXT_KEY = "md"

export function toBase64(bytes: Uint8Array): string {
	let binary = ""
	const chunk = 0x8000
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
	}
	return btoa(binary)
}

export function fromBase64(text: string): Uint8Array {
	const binary = atob(text)
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
	return bytes
}

/** An update with no operations: two zero bytes (empty structs, empty delete set). */
export function isEmptyUpdate(update: Uint8Array): boolean {
	return update.length === 2 && update[0] === 0 && update[1] === 0
}

export const SEED_WELCOME = `# Welcome to the kkrpc realtime editor

Open this page in **a second tab** and type in either one. Both tabs show the same document and the preview on the right updates as you type.

## What is happening

- Your edits become tiny CRDT updates (about 30 bytes of update per keystroke), not whole-document snapshots.
- The updates travel over a typed [kkrpc](https://github.com/kunkunsh/kkrpc) WebSocket connection.
- Only the preview blocks that changed are rendered again.

## Try it

1. Type here, then look at the other tab.
2. Click **Disconnect** in one tab, keep typing in both, then **Reconnect**. Nothing is lost.
3. Click **Load 500-page sample** to see how a big document behaves.

\`\`\`ts
// A fenced code block is one preview block, even with blank lines inside.
const answer = 42

console.log(answer)
\`\`\`

| Feature | Status |
| ------- | ------ |
| Live sync | yes |
| Offline edits | yes |
`

/** Deterministic large document used by the "500-page sample" button and the tests. */
export function samplePage(index: number): string {
	const paragraphs = Array.from(
		{ length: 6 },
		(_, k) => `Paragraph ${k} of page ${index}. ${"lorem ipsum dolor sit amet ".repeat(12)}`
	)
	return `## Page ${index}\n\n${paragraphs.join("\n\n")}\n\n`
}

export function sampleDocument(pages: number): string {
	return Array.from({ length: pages }, (_, i) => samplePage(i)).join("")
}
