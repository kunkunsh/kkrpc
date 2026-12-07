/**
 * Source of the code samples shown on the page. Each sample is type-checked by
 * twoslash at build time (scripts/build-code-samples.ts), with paths relative to the
 * project root. Lines before `// ---cut---` are compiled but not shown.
 * `// @errors:` lists the intentional compiler errors, so any other error fails the build.
 */

export interface CodeSample {
	id: string
	/** Plain highlighting only (no type checking) for excerpts that are not compiled. */
	typeChecked: boolean
	code: string
}

export const CODE_SAMPLES: CodeSample[] = [
	{
		id: "contract",
		typeChecked: false,
		code: `// src/shared/api.ts (imported type-only by the browser)
export interface WorkbenchAPI {
  questions: {
    resolve(input: ResolveInput): Promise<ResolveResult>
  }
  workbench: {
    watch(): AsyncIterable<SnapshotFrame>
  }
  // system, items, demo ...
}`
	},
	{
		id: "sync",
		typeChecked: false,
		code: `// 1. Server: every committed change is published (src/server/create-server.ts)
store.onCommit((snapshot) => hub.publish(snapshot))

// 2. Server: each client's watch() is an AsyncIterable over its own mailbox (src/server/api.ts, abridged)
watch() {
  const mailbox = hub.subscribe(store.snapshot()) // capture and register in one synchronous step
  return snapshotFrames(mailbox)                  // yields { type: "snapshot", snapshot }
}

// 3. A slow client keeps only the newest snapshot (src/server/snapshot-hub.ts, abridged)
push(snapshot) {
  if (this.waiter) { /* hand it straight to the waiting next() */ }
  else this.pending = snapshot                    // replaces an unconsumed one
}

// 4. Client: kkrpc delivers each frame to the loop (src/client/connection.ts, abridged)
for await (const frame of api.workbench.watch()) {
  onFrame(frame.snapshot, generation)             // accepted only if epoch and revision allow
}`
	},
	{
		id: "server",
		typeChecked: true,
		code: `import { expose } from "kkrpc/streaming"
import { webSocketTransport, type WebSocketLike } from "kkrpc/ws"
import type { WorkbenchAPI } from "./src/shared/api.ts"
declare const makeApi: (deps: object) => WorkbenchAPI
declare const store: object, hub: object, presence: object, stats: object, context: object
declare const ws: WebSocketLike
// ---cut---
const api: WorkbenchAPI = makeApi({ store, hub, presence, stats, context })
const controller = expose(api, webSocketTransport(ws))`
	},
	{
		id: "client",
		typeChecked: true,
		code: `import { wrap } from "kkrpc/streaming"
import type { WorkbenchAPI } from "./src/shared/api.ts"
declare const transport: Parameters<typeof wrap>[0]
declare const questionId: string, answerId: string, expectedVersion: number, requestId: string
declare function applySnapshot(snapshot: unknown): void
// ---cut---
const api = wrap<WorkbenchAPI>(transport)

// Typed request/response. Autocomplete knows every field.
const result = await api.questions.resolve({ questionId, answerId, expectedVersion, requestId })
if (result.ok) console.log(result.revision)

// Typed stream. Breaking out of the loop cancels the server-side subscription.
for await (const frame of api.workbench.watch()) {
  applySnapshot(frame.snapshot)
}`
	},
	{
		id: "typeCheck",
		typeChecked: true,
		code: `import type { WorkbenchAPI } from "./src/shared/api.ts"
declare const api: WorkbenchAPI
// ---cut---
// @errors: 2551 2322 2345
// 1. Misspelled method name
await api.questions.resolv({ questionId: "q-1", answerId: "sqlite", expectedVersion: 1, requestId: "req-00000001" })

// 2. Wrong argument type
await api.questions.resolve({ questionId: 1, answerId: "sqlite", expectedVersion: 1, requestId: "req-00000001" })

// 3. Missing required field
await api.questions.resolve({ questionId: "q-1", answerId: "sqlite", requestId: "req-00000001" })

// 4. Wrong use of the result
const n: number = await api.questions.resolve({ questionId: "q-1", answerId: "sqlite", expectedVersion: 1, requestId: "req-00000001" })`
	},
	{
		id: "validation",
		typeChecked: true,
		code: `import { expose } from "kkrpc/streaming"
import { validationPlugin, type ValidatorMap } from "kkrpc/validation"
import { webSocketTransport, type WebSocketLike } from "kkrpc/ws"
import { z } from "zod"
import type { WorkbenchAPI } from "./src/shared/api.ts"
declare const api: WorkbenchAPI
declare const ws: WebSocketLike
declare const id: z.ZodString, requestId: z.ZodString
// ---cut---
// src/shared/schemas.ts: one schema per method input, checked against the API type
const validators: ValidatorMap<WorkbenchAPI> = {
  questions: {
    resolve: {
      input: z.tuple([z.object({
        questionId: id, answerId: id, expectedVersion: z.number().int().min(1), requestId
      }).strict()])
    }
  }
}

// src/server/create-server.ts: runs before the method, so a bad call never reaches the store
expose(api, webSocketTransport(ws), { plugins: [validationPlugin(validators)] })`
	}
]
