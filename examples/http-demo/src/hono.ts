import { Hono } from "hono"
import { createHttpHandler } from "kkrpc/http"
import { httpDemoApi } from "./api"

const handler = createHttpHandler(httpDemoApi)

const app = new Hono()

app.post("/rpc", async (c) => {
	return handler(c.req.raw)
})

export default {
	port: 3000,
	fetch: app.fetch
}
