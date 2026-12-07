import { useEffect, useState } from "react"
import type { DocSession } from "../lib/doc-session.ts"
import { Badge } from "./ui/badge.tsx"

interface Person {
	id: number
	name: string
	color: string
	self: boolean
}

/** The server validates awareness before relaying it. This check is a second line: a color reaches a style property. */
const HEX6 = /^#[0-9a-fA-F]{6}$/
const FALLBACK_COLOR = "#888888"

/** Everyone whose awareness state this tab knows, this tab first. Names are read as plain strings. */
function readPeople(session: DocSession): Person[] {
	const self = session.ydoc.clientID
	const people: Person[] = []
	for (const [id, state] of session.awareness.getStates()) {
		const user = (state as { user?: { name?: unknown; color?: unknown } }).user
		if (!user || typeof user.name !== "string") continue
		const color =
			typeof user.color === "string" && HEX6.test(user.color) ? user.color : FALLBACK_COLOR
		people.push({ id, name: user.name, color, self: id === self })
	}
	return people.sort((a, b) => Number(b.self) - Number(a.self) || a.id - b.id)
}

/** "Who is here": one chip per known tab, this one marked "you". Updates on every awareness change. */
export function Collaborators({ session }: { session: DocSession }) {
	const [people, setPeople] = useState(() => readPeople(session))

	useEffect(() => {
		const update = () => setPeople(readPeople(session))
		session.awareness.on("change", update)
		// Catch changes that happened between the first render and this subscription.
		update()
		return () => {
			session.awareness.off("change", update)
		}
	}, [session])

	return (
		<div
			data-testid="collaborators"
			className="flex min-w-0 basis-full flex-wrap items-center gap-2"
		>
			<span className="text-muted-foreground text-xs">Here now</span>
			{people.map((person) => (
				<Badge
					key={person.id}
					data-testid="collaborator"
					data-self={person.self ? "true" : "false"}
					variant="secondary"
					className="min-w-0 max-w-full gap-1.5 px-2 py-1 text-xs"
				>
					<span
						aria-hidden="true"
						className="size-2.5 shrink-0 rounded-full"
						style={{ backgroundColor: person.color }}
					/>
					<span className="min-w-0 truncate">{person.name}</span>
					{person.self ? <span className="text-muted-foreground shrink-0">you</span> : null}
				</Badge>
			))}
		</div>
	)
}
