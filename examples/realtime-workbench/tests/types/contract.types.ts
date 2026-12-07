/**
 * Compile-time contract checks. Each @ts-expect-error line asserts that a mistake is
 * rejected by the type checker. If the contract stops enforcing one of these, tsc fails.
 * This file is type-only and never runs.
 */
import { wrap } from "kkrpc/streaming"
import { webSocketClientTransport } from "kkrpc/ws"
import type { WorkbenchAPI } from "../../src/shared/api.ts"

declare const transport: ReturnType<typeof webSocketClientTransport>
const api = wrap<WorkbenchAPI>(transport)

// Valid call: method path, input shape and result all check out.
async function validCalls() {
	const result = await api.questions.resolve({
		questionId: "q-1",
		answerId: "sqlite",
		expectedVersion: 1,
		requestId: "req-00000001"
	})
	if (result.ok) {
		const status: "pending" | "resolved" = result.question.status
		void status
	}
}

// 1. A misspelled method is a compile error (no string method names).
async function typoInMethodName() {
	// @ts-expect-error resolv is not a method
	await api.questions.resolv({
		questionId: "q-1",
		answerId: "sqlite",
		expectedVersion: 1,
		requestId: "req-00000001"
	})
}

// 2. A wrong argument type is a compile error.
async function wrongArgumentType() {
	await api.questions.resolve({
		// @ts-expect-error questionId must be a string
		questionId: 1,
		answerId: "sqlite",
		expectedVersion: 1,
		requestId: "req-00000001"
	})
}

// 3. A missing required field is a compile error.
async function missingField() {
	// @ts-expect-error expectedVersion is required
	await api.questions.resolve({ questionId: "q-1", answerId: "sqlite", requestId: "req-00000001" })
}

// 4. Using the result as the wrong type is a compile error.
async function wrongResultUse() {
	// @ts-expect-error the result is an object, not a number
	const n: number = await api.questions.resolve({
		questionId: "q-1",
		answerId: "sqlite",
		expectedVersion: 1,
		requestId: "req-00000001"
	})
	void n
}

// 5. A stream element has the declared frame type, not any value.
async function wrongStreamElement() {
	for await (const frame of api.workbench.watch()) {
		// @ts-expect-error frames are SnapshotFrame objects, not strings
		const text: string = frame
		void text
	}
}

// 6. Unknown method on a nested namespace is an error too.
async function unknownNamespace() {
	// @ts-expect-error there is no "chat" namespace
	await api.chat.send({ text: "hi" })
}

void validCalls
void typoInMethodName
void wrongArgumentType
void missingField
void wrongResultUse
void wrongStreamElement
void unknownNamespace
