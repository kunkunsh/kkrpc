/**
 * CodeMirror 6 editor bound to the shared Y.Text.
 *
 * `yCollab` keeps the editor and the Y.Text in sync in both directions and gives per-user undo.
 * Typing changes the Y.Doc directly (so it never waits for the network); DocSession pushes the
 * resulting small updates. Remote edits arrive as Y.Text changes and CodeMirror applies them as
 * minimal transactions. The editor stays read-only until the first sync has finished.
 */
import { defaultKeymap } from "@codemirror/commands"
import { markdown } from "@codemirror/lang-markdown"
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { Compartment, EditorState } from "@codemirror/state"
import {
	drawSelection,
	EditorView,
	highlightActiveLine,
	keymap,
	lineNumbers
} from "@codemirror/view"
import { useEffect, useRef } from "react"
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next"
import type { Awareness } from "y-protocols/awareness"
import type * as Y from "yjs"

const theme = EditorView.theme({
	"&": {
		height: "100%",
		fontSize: "14px",
		backgroundColor: "transparent",
		color: "var(--foreground)"
	},
	".cm-scroller": {
		fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
		lineHeight: "1.6"
	},
	".cm-content": { caretColor: "var(--primary)", padding: "12px 0" },
	".cm-gutters": {
		backgroundColor: "transparent",
		color: "var(--muted-foreground)",
		border: "none"
	},
	".cm-activeLine": { backgroundColor: "color-mix(in oklab, var(--muted) 60%, transparent)" },
	".cm-activeLineGutter": { backgroundColor: "transparent" },
	"&.cm-focused": { outline: "none" },
	".cm-cursor": { borderLeftColor: "var(--primary)" },
	".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
		backgroundColor: "color-mix(in oklab, var(--primary) 30%, transparent)"
	}
})

export function Editor({
	ytext,
	awareness,
	editable
}: {
	ytext: Y.Text
	awareness: Awareness
	editable: boolean
}) {
	const host = useRef<HTMLDivElement>(null)
	const view = useRef<EditorView | null>(null)
	const editableCompartment = useRef(new Compartment())

	useEffect(() => {
		if (!host.current) return
		const state = EditorState.create({
			doc: ytext.toString(),
			extensions: [
				lineNumbers(),
				highlightActiveLine(),
				drawSelection(),
				EditorView.lineWrapping,
				markdown(),
				syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
				keymap.of([...yUndoManagerKeymap, ...defaultKeymap]),
				// Remote cursors and names come from the validated awareness stream (see DocSession).
				yCollab(ytext, awareness),
				editableCompartment.current.of([
					EditorView.editable.of(editable),
					EditorState.readOnly.of(!editable)
				]),
				EditorView.contentAttributes.of({
					"aria-label": "Markdown editor",
					"data-testid": "editor-content"
				}),
				theme
			]
		})
		const instance = new EditorView({ state, parent: host.current })
		view.current = instance
		return () => {
			instance.destroy()
			view.current = null
		}
		// The editor is created once per Y.Text; `editable` is reconfigured below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ytext, awareness])

	useEffect(() => {
		view.current?.dispatch({
			effects: editableCompartment.current.reconfigure([
				EditorView.editable.of(editable),
				EditorState.readOnly.of(!editable)
			])
		})
	}, [editable])

	return <div ref={host} data-testid="editor" className="h-full min-h-0 overflow-hidden" />
}
