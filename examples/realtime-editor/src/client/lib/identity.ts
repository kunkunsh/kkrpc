/** A friendly random identity for this tab: shown next to its cursor in other tabs. Not an account. */
const ANIMALS = [
	"Fox",
	"Otter",
	"Heron",
	"Lynx",
	"Panda",
	"Koala",
	"Falcon",
	"Gecko",
	"Badger",
	"Orca"
]
/** Strict #rrggbb values: the server rejects anything else, because the color lands in a style attribute. */
const COLORS = [
	"#e5484d",
	"#f76b15",
	"#d6a100",
	"#30a46c",
	"#12a594",
	"#3e63dd",
	"#8e4ec6",
	"#d6409f"
]

export interface UserIdentity {
	name: string
	color: string
	colorLight: string
}

export function randomIdentity(random: () => number = Math.random): UserIdentity {
	const animal = ANIMALS[Math.floor(random() * ANIMALS.length)]!
	const color = COLORS[Math.floor(random() * COLORS.length)]!
	return { name: `${animal} ${10 + Math.floor(random() * 90)}`, color, colorLight: `${color}33` }
}
