import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import {
	decryptJsonWithSavedKey,
	encryptJson,
	HIAE_ENCRYPTION_HEADER,
	HIAE_ENCRYPTION_VERSION,
	type SecurePayload,
} from "../crypto/secure_payload.ts";
import config from "./config.ts";
import { verifyKey } from "./key.ts";
import { SessionManager } from "./session_manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "../../interface/dist");

function arrayLimtPush<T>(arr: T[], item: T, maxLen: number) {
	arr.push(item);
	if (arr.length <= maxLen) return;
	for (let i = 0; i < arr.length - maxLen; i++) {
		arr.shift();
	}
}

const inputLogMaxLen = 10 ** 5;
export const sessionManager = new SessionManager({
	defaultRunner: config.runner,
	createSession: config.createSession,
	userWordsPath: config.userWordsPath,
	sessionDataDir: config.sessionDataDir,
	maxSessions: config.maxSessions,
	persistSessions: config.persistSessions,
	sharedVocab: config.sharedVocab,
});
config.sharedVocab?.setOnPromote((word) => {
	sessionManager.broadcastUserWord(word);
});
export const inputLog = sessionManager.getDefaultInputLog();

function resolveSessionId(c: Context): string | undefined {
	return c.req.header("X-Lime-Session-Id") ?? c.req.query("session");
}

const app = new Hono();
const api = new Hono();
api.use("/*", async (c, next) => {
	const pathname = new URL(c.req.url).pathname;
	const isEncryptedInputRequest = c.req.method === "POST" &&
		c.req.header(HIAE_ENCRYPTION_HEADER) === HIAE_ENCRYPTION_VERSION &&
		(pathname.endsWith("/candidates") || pathname.endsWith("/commit"));
	if (isEncryptedInputRequest) {
		return next();
	}

	const middleware = bearerAuth({
		verifyToken: (t) => {
			return verifyKey(t);
		},
	});
	return middleware(c, next);
});

api.use("*", logger());

async function readRequestJson<T>(
	c: Context,
): Promise<{ body: T; responseKey?: Uint8Array }> {
	if (c.req.header(HIAE_ENCRYPTION_HEADER) !== HIAE_ENCRYPTION_VERSION) {
		return { body: await c.req.json<T>() };
	}

	const payload = await c.req.json<SecurePayload>();
	const decrypted = await decryptJsonWithSavedKey<T>(payload);
	if (!decrypted) {
		throw new HTTPException(401, { message: "HiAE 请求认证失败" });
	}
	return { body: decrypted.value, responseKey: decrypted.key };
}

function jsonResponse(c: Context, value: unknown, key?: Uint8Array) {
	if (!key) return c.json(value);
	c.header(HIAE_ENCRYPTION_HEADER, HIAE_ENCRYPTION_VERSION);
	return c.json(encryptJson(value, key));
}

api.post("/candidates", async (c) => {
	const { body, responseKey } = await readRequestJson<{ keys?: string }>(c);
	const keys = body.keys || "";
	const entry = await sessionManager.getSession(resolveSessionId(c));
	const seq = sessionManager.nextCandidateSeq(entry);
	const isStale = () => sessionManager.isCandidateStale(entry, seq);

	console.log(`[${entry.id}] ${keys}`);
	const time = Date.now();
	const log = entry.inputLog;
	if (log.lastKeyTime === null || keys.length === 1) {
		log.lastKeyTime = time;
		log.lastZiTime = time;
	} else {
		arrayLimtPush(
			log.keyDeltaTimes,
			time - log.lastKeyTime,
			inputLogMaxLen,
		);
		log.lastKeyTime = time;
	}

	if (isStale()) {
		return jsonResponse(c, { candidates: [] }, responseKey);
	}

	const pinyinInput = config.key2ZiInd(keys);
	const result = await entry.runner.single_ci(pinyinInput, { isStale });

	if (isStale()) {
		return jsonResponse(c, { candidates: [] }, responseKey);
	}

	if (result.candidates.length <= 1) {
		log.lastZiTime = null;
	} else {
		log.lastCandidates = {
			time,
			candidates: result.candidates.map((item) => item.word),
		};
	}

	return jsonResponse(c, result, responseKey);
});

api.post("/commit", async (c) => {
	try {
		const { body, responseKey } = await readRequestJson<{
			text?: string;
			new?: boolean;
			update?: boolean;
		}>(c);
		const text = body.text || "";
		const isNew = body.new ?? true;
		const shouldUpdate = body.update ?? false;

		if (!text) {
			throw new HTTPException(400, { message: "未提供文本内容" });
		}

		const entry = await sessionManager.getSession(resolveSessionId(c));
		const newT = await entry.runner.commit(text, shouldUpdate, isNew);
		const log = entry.inputLog;

		if (isNew) {
			if (log.lastZiTime !== null)
				arrayLimtPush(
					log.ziDeltaTimes,
					(Date.now() - log.lastZiTime) / text.length,
					inputLogMaxLen,
				);
			log.lastZiTime = null;
			log.lastKeyTime = null;
			log.ziCount += text.length;
			log.history += text;
			config.sharedVocab?.recordCommit(text);
		}
		{
			const offset = log.lastCandidates.candidates.indexOf(newT ?? "");
			if (offset !== -1 && log.lastCandidates.time !== 0) {
				const time = Date.now();
				const ofts = log.offsetTimes[offset] || [];
				arrayLimtPush(
					ofts,
					time - log.lastCandidates.time,
					inputLogMaxLen,
				);
				log.offsetTimes[offset] = ofts;
			}
			log.lastCandidates = {
				time: 0,
				candidates: [],
			};
		}

		sessionManager.markCommit(entry);

		return jsonResponse(
			c,
			{
				message: "文本提交成功",
			},
			responseKey,
		);
	} catch (error) {
		if (error instanceof HTTPException) throw error;
		console.error("提交文本失败:", error);
		throw new HTTPException(400, { message: "请求数据格式错误" });
	}
});

api.get("/userdata", async (c) => {
	const entry = await sessionManager.getSession(resolveSessionId(c));
	return c.json(entry.runner.getUserData());
});

api.get("/inputlog", async (c) => {
	const entry = await sessionManager.getSession(resolveSessionId(c));
	return c.json(entry.inputLog);
});

api.post("/learntext", async (c) => {
	const body = await c.req.text();
	const entry = await sessionManager.getSession(resolveSessionId(c));
	await entry.runner.commit(body, true, true);
	sessionManager.markCommit(entry);
	return c.json({
		message: "文本提交成功",
	});
});

api.post("/reset", async (c) => {
	const entry = await sessionManager.getSession(resolveSessionId(c));
	await sessionManager.resetSession(entry);
	return c.json({
		message: "上下文已重置",
		sessionId: entry.id,
	});
});

api.post("/userword", async (c) => {
	const body = await c.req.json<{ word?: string }>().catch(() => ({
		word: undefined,
	}));
	const word = body.word?.trim() ?? "";
	if (!word) {
		throw new HTTPException(400, { message: "请提供有效词条" });
	}
	const entry = await sessionManager.getSession(resolveSessionId(c));
	if (config.sharedVocab) {
		const pinned = await config.sharedVocab.pinWord(word);
		if (pinned) {
			sessionManager.broadcastUserWord(word);
			return c.json({
				added: true,
				word,
				sessionId: entry.id,
				shared: true,
			});
		}
	}
	const added = sessionManager.addUserWord(entry, word);
	return c.json({
		added,
		word,
		sessionId: entry.id,
		shared: false,
	});
});

api.get("/vocab", (c) => {
	const limit = Number(c.req.query("limit")) || 500;
	return c.json({
		words: config.sharedVocab?.list(limit) ?? [],
	});
});

api.post("/vocab/delete", async (c) => {
	const body = await c.req.json<{ word?: string }>().catch(() => ({
		word: undefined,
	}));
	const word = body.word?.trim() ?? "";
	if (!word) {
		throw new HTTPException(400, { message: "请提供有效词条" });
	}
	const deleted = (await config.sharedVocab?.deleteWord(word)) ?? false;
	return c.json({ deleted, word });
});

api.delete("/vocab", async (c) => {
	const body = await c.req.json<{ word?: string }>().catch(() => ({
		word: undefined,
	}));
	const word = body.word?.trim() || c.req.query("word")?.trim() || "";
	if (!word) {
		throw new HTTPException(400, { message: "请提供有效词条" });
	}
	const deleted = (await config.sharedVocab?.deleteWord(word)) ?? false;
	return c.json({ deleted, word });
});

api.get("/sessions", (c) => {
	return c.json({
		sessions: sessionManager.listSessions(),
	});
});

if (!existsSync(distDir)) {
	console.log(
		"没有构建前端，一些服务器页面可能不显示（不影响输入法），如果需要，运行：\npnpm build:interface\n然后重启服务器",
	);
}

app.use(
	"*",
	cors({
		origin: "*",
	}),
);

app.get("/health", (c) => {
	return c.json({ ok: true });
});

app.use("/*", serveStatic({ root: distDir }));

app.route("/api", api);

app.post("/candidates", (c) => {
	return api.fetch(c.req.raw);
});

app.post("/commit", (c) => {
	return api.fetch(c.req.raw);
});

export default app;
