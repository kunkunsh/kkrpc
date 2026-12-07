/**
 * Runtime validation for method inputs, using kkrpc's Standard Schema plugin with Zod.
 * `ValidatorMap<EditorAPI>` ties each schema to its method. Streamed frames are not validated by
 * kkrpc; the server builds them itself and the client decodes them defensively.
 */
import type { ValidatorMap } from "kkrpc/validation"
import { z } from "zod"
import type { EditorAPI } from "./api.ts"
import { DOC_ID_PATTERN, LIMITS, SESSION_ID_PATTERN } from "./model.ts"

const docId = z.string().regex(DOC_ID_PATTERN)
/** Base64 length bound derived from the raw byte cap. */
const maxBase64 = Math.ceil((LIMITS.maxUpdateBytes * 4) / 3) + 8
const base64 = z
	.string()
	.max(maxBase64)
	.regex(/^[A-Za-z0-9+/]*={0,2}$/)

export const editorValidators: ValidatorMap<EditorAPI> = {
	// kkrpc validates the argument list, so each input is a tuple of the method's parameters.
	system: {
		hello: {
			input: z.tuple([
				z
					.object({
						protocol: z.number().int(),
						sessionId: z.string().regex(SESSION_ID_PATTERN),
						label: z.string().max(100).optional()
					})
					.strict()
			])
		},
		watchPresence: { input: z.tuple([z.object({ docId }).strict()]) }
	},
	awareness: {
		watch: { input: z.tuple([z.object({ docId }).strict()]) },
		push: { input: z.tuple([z.object({ docId, update: base64.min(1).max(4096) }).strict()]) }
	},
	docs: {
		watch: { input: z.tuple([z.object({ docId }).strict()]) },
		sync: { input: z.tuple([z.object({ docId, sv: base64 }).strict()]) },
		push: { input: z.tuple([z.object({ docId, update: base64.min(1) }).strict()]) }
	}
}
