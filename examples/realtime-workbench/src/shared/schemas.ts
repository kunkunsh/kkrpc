/**
 * Runtime validation for the typed API, using kkrpc's Standard Schema plugin with Zod.
 * `ValidatorMap<WorkbenchAPI>` ties every schema to its method: a schema whose output type
 * does not match the method's argument types fails to compile.
 *
 * Scope: method inputs only. Outputs and the frames streamed by `watch()` are not validated by
 * kkrpc here; the client shape-checks each snapshot itself (see client/snapshot-rules.ts).
 */
import type { ValidatorMap } from "kkrpc/validation"
import { z } from "zod"
import type { WorkbenchAPI } from "./api.ts"
import { LIMITS } from "./model.ts"

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength

export const resolveInput = z
	.object({
		questionId: id,
		answerId: id,
		expectedVersion: z.number().int().min(1),
		requestId
	})
	.strict()

export const commentInput = z
	.object({
		itemId: id,
		text: z
			.string()
			.refine((text) => text.trim().length > 0, "text is empty")
			.refine((text) => utf8Bytes(text) <= LIMITS.maxCommentBytes, "text too large"),
		requestId
	})
	.strict()

const helloInput = z
	.object({
		domainVersion: z.number().int(),
		label: z.string().max(200).optional(),
		sessionId
	})
	.strict()

const requestOnly = z.object({ requestId }).strict()

export const workbenchValidators: ValidatorMap<WorkbenchAPI> = {
	system: { hello: { input: z.tuple([helloInput]) } },
	questions: { resolve: { input: z.tuple([resolveInput]) } },
	items: { addComment: { input: z.tuple([commentInput]) } },
	demo: {
		runScenario: { input: z.tuple([requestOnly]) },
		reset: { input: z.tuple([requestOnly]) }
	}
}
