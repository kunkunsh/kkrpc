import type * as React from "react"
import { cn } from "../../lib/utils.ts"

export function Card({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card"
			className={cn(
				"border-border bg-card text-card-foreground shadow-xs w-full min-w-0 rounded-xl border",
				className
			)}
			{...props}
		/>
	)
}

export function CardHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="card-header"
			className={cn("flex flex-col gap-1 px-5 pt-4", className)}
			{...props}
		/>
	)
}

export function CardTitle({ className, ...props }: React.ComponentProps<"h2">) {
	return (
		<h2
			data-slot="card-title"
			className={cn("text-sm font-semibold leading-none", className)}
			{...props}
		/>
	)
}

export function CardDescription({ className, ...props }: React.ComponentProps<"p">) {
	return (
		<p
			data-slot="card-description"
			className={cn("text-muted-foreground text-sm", className)}
			{...props}
		/>
	)
}

export function CardContent({ className, ...props }: React.ComponentProps<"div">) {
	return <div data-slot="card-content" className={cn("px-5 py-4", className)} {...props} />
}
