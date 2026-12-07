/**
 * Code shown in the "How it works" explainer. Most samples are cut from the real source files by
 * line markers (scripts/code-sample-source.ts); a missing marker fails the build. The two compile-error
 * samples are type-checked at build time by @shikijs/twoslash, with paths relative to the project root.
 * `// @errors:` lists the intentional compiler errors, so any other error fails the build.
 */
import { extractRegion, type RegionSpec } from "./code-sample-source.ts"

export interface CodeSample {
	id: string
	/** Type-checked by twoslash at build time (the code is compiled, not just highlighted). */
	typeChecked: boolean
	code: string
}

const SEPARATOR = "\n\n// ...\n\n"

/** Concatenate cut regions with a file header. Each region is dedented on its own. */
function excerpt(header: string, ...regions: RegionSpec[]): string {
	return `// ${header}\n${regions.map((region) => extractRegion(region)).join(SEPARATOR)}`
}

export const CODE_SAMPLES: CodeSample[] = [
	{
		id: "contract",
		typeChecked: false,
		code: excerpt("src/shared/api.ts", {
			file: "src/shared/api.ts",
			start: "export interface EditorAPI {",
			end: "}"
		})
	},
	{
		id: "errorField",
		typeChecked: true,
		code: `import type { EditorAPI } from "./src/shared/api.ts"
declare const api: EditorAPI
declare const docId: string
declare const bytes: string
// ---cut---
// @errors: 2561
// Misspelled field: "updat" instead of "update"
await api.docs.push({ docId, updat: bytes })`
	},
	{
		id: "errorMethod",
		typeChecked: true,
		code: `import type { EditorAPI } from "./src/shared/api.ts"
declare const api: EditorAPI
declare const docId: string
declare const bytes: string
// ---cut---
// @errors: 2339
// Misspelled method: "puhs" instead of "push"
await api.docs.puhs({ docId, update: bytes })`
	},
	{
		id: "keystroke",
		typeChecked: false,
		code: excerpt(
			"src/client/lib/doc-session.ts",
			{
				file: "src/client/lib/doc-session.ts",
				start: `this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {`,
				end: "})"
			},
			{
				file: "src/client/lib/doc-session.ts",
				start: "private async flush(): Promise<void> {",
				end: "}"
			}
		)
	},
	{
		id: "fanout",
		typeChecked: false,
		code: excerpt("src/server/doc-store.ts", {
			file: "src/server/doc-store.ts",
			start: `this.doc.on("update", (update: Uint8Array, origin: unknown) => {`,
			end: "})"
		})
	},
	{
		id: "join",
		typeChecked: false,
		code: excerpt("src/client/lib/doc-session.ts (run(), steps 1 to 3, abridged)", {
			file: "src/client/lib/doc-session.ts",
			start: `// 1. Subscribe first. The server answers with a "ready" frame once it is registered.`,
			end: "if (this.outbox.length > 0) this.scheduleFlush()"
		})
	},
	{
		id: "blockIndex",
		typeChecked: false,
		code: excerpt("src/client/lib/block-index.ts", {
			file: "src/client/lib/block-index.ts",
			after: "export class BlockIndex {",
			start: "/**",
			end: "update(newText: string, from: number, removed: number, inserted: number): void {"
		})
	},
	{
		id: "awarenessValidate",
		typeChecked: false,
		code: excerpt("src/server/awareness.ts", {
			file: "src/server/awareness.ts",
			start: "export function isValidAwarenessState(state: unknown): boolean {",
			end: "}"
		})
	},
	{
		id: "awarenessPush",
		typeChecked: false,
		code: excerpt("src/client/lib/doc-session.ts (abridged)", {
			file: "src/client/lib/doc-session.ts",
			start: "private scheduleAwarenessPush(): void {",
			end: "}"
		})
	},
	{
		id: "lazyBlock",
		typeChecked: false,
		code: excerpt(
			"src/client/components/markdown-block.tsx (abridged)",
			{
				file: "src/client/components/markdown-block.tsx",
				start:
					"export const MarkdownBlock = memo(function MarkdownBlock({ block }: { block: Block }) {",
				end: "export const MarkdownBlock = memo(function MarkdownBlock({ block }: { block: Block }) {"
			},
			{
				file: "src/client/components/markdown-block.tsx",
				after: "const [visible, setVisible] = useState(false)",
				start: "useEffect(() => {",
				end: "}, [visible])"
			}
		)
	}
]
