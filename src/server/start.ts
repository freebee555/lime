import { serve } from "@hono/node-server";
import { parseArgs } from "node:util";
import app, { sessionManager } from "./app.ts";
import config from "./config.ts";

const { values, positionals } = parseArgs({
	args: process.argv.slice(2),
	options: {
		port: { type: "string", short: "p" },
		host: { type: "string" },
	},
	allowPositionals: true,
});

const port =
	Number(values.port ?? positionals[0] ?? process.env.PORT) || 5000;
const hostname =
	values.host ?? process.env.HOST ?? "0.0.0.0";

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
	console.log(`LIME 服务器已启动: http://localhost:${info.port}`);
});

let shuttingDown = false;
async function shutdown(signal: string) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`收到 ${signal}，正在保存会话状态...`);
	try {
		await Promise.all([
			sessionManager.saveAll(),
			config.sharedVocab?.saveNow(),
		]);
	} finally {
		server.close(() => {
			process.exit(0);
		});
		setTimeout(() => process.exit(0), 2000).unref();
	}
}

process.on("SIGINT", () => {
	void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
	void shutdown("SIGTERM");
});
