import { apiImplementationNested } from "@kksh/demo-api"

// Unary HTTP cannot transport callback arguments, so expose callback-free HTTP signatures.
export const httpDemoApi = {
	echo: (message: string) => apiImplementationNested.echo(message),
	math: {
		grade1: {
			add: (a: number, b: number) => apiImplementationNested.math.grade1.add(a, b)
		},
		grade2: {
			multiply: (a: number, b: number) => apiImplementationNested.math.grade2.multiply(a, b)
		},
		grade3: {
			divide: (a: number, b: number) => apiImplementationNested.math.grade3.divide(a, b)
		}
	}
}
