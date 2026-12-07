import * as RadioGroupPrimitive from "@radix-ui/react-radio-group"
import type * as React from "react"
import { cn } from "../../lib/utils.ts"

export function RadioGroup({
	className,
	...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
	return (
		<RadioGroupPrimitive.Root
			data-slot="radio-group"
			className={cn("grid gap-2", className)}
			{...props}
		/>
	)
}

export function RadioGroupItem({
	className,
	children,
	...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
	return (
		<RadioGroupPrimitive.Item
			data-slot="radio-group-item"
			className={cn(
				"border-input bg-card hover:bg-accent focus-visible:ring-ring/50 data-[state=checked]:border-primary data-[state=checked]:ring-primary flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-md border px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:ring-1 md:min-h-9",
				className
			)}
			{...props}
		>
			<span className="border-input data-[state=checked]:border-primary grid size-4 place-items-center rounded-full border">
				<RadioGroupPrimitive.Indicator className="bg-primary size-2 rounded-full" />
			</span>
			{children}
		</RadioGroupPrimitive.Item>
	)
}
