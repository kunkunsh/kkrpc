import type * as React from "react"
import { cn } from "../../lib/utils.ts"

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
	return (
		<textarea
			data-slot="textarea"
			className={cn(
				"border-input bg-card shadow-xs placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 flex min-h-20 w-full rounded-md border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-[3px] disabled:opacity-50",
				className
			)}
			{...props}
		/>
	)
}
