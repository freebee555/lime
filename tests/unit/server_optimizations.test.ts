import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LlamaModel, Token } from "node-llama-cpp";
import { afterEach, expect, test } from "vitest";
import {
	algorithmFactories,
	createAlgorithm,
} from "../../src/engine/algorithms/index.ts";
import {
	loadOrBuildTokenIndexBase,
	TokenIndexBase,
	type ZiIndDefinition,
} from "../../src/engine/core/token_index.ts";
import type { IMERunner, UserData } from "../../src/engine/main.ts";
import { invalidateKeyCache, verifyKey } from "../../src/server/key.ts";
import { SessionManager } from "../../src/server/session_manager.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
	const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function createFakeRunner(id: string) {
	const state = {
		words: [] as string[],
		contextText: "",
		disposed: false,
		restoredFrom: [] as string[],
	};
	const runner: IMERunner = {
		async single_ci() {
			return { candidates: [] };
		},
		async commit(text: string) {
			state.contextText += text;
			return text;
		},
		async reset_context() {
			state.contextText = "";
			state.words = [];
		},
		async restoreContextText(text: string) {
			state.restoredFrom.push(text);
			state.contextText = text;
		},
		async dispose() {
			state.disposed = true;
		},
		async getEvalResult() {
			return undefined;
		},
		getUserData(): UserData {
			return {
				words: {},
				context: state.contextText
					? [{ t: state.contextText, token: 1 as unknown as Token }]
					: [],
			};
		},
		loadUserData() {},
		addUserWord(word: string) {
			if (!state.words.includes(word)) state.words.push(word);
			return true;
		},
		async checkAddUserWord() {
			return true;
		},
	};
	return { id, runner, state };
}

test("注册了 dict-llm-v1-balanced 算法预设", () => {
	expect("dict-llm-v1-balanced" in algorithmFactories).toBe(true);
	const alg = createAlgorithm("dict-llm-v1-balanced");
	expect(alg.id).toBe("dict-llm-v1-balanced");
});

test("verifyKey 缓存命中并在 key.txt 变更后自动失效", async () => {
	const dir = makeTempDir("lime-key-");
	const keyFile = path.join(dir, "key.txt");
	invalidateKeyCache(keyFile);

	expect(await verifyKey("secret-1", keyFile)).toBe(false);

	writeFileSync(keyFile, `${sha256("secret-1")}\n`, "utf8");
	expect(await verifyKey("secret-1", keyFile)).toBe(true);
	expect(await verifyKey("secret-2", keyFile)).toBe(false);

	writeFileSync(
		keyFile,
		`${sha256("secret-1")}\n${sha256("secret-2")}\n`,
		"utf8",
	);
	expect(await verifyKey("secret-2", keyFile)).toBe(true);
});

test("SessionManager 支持多会话隔离、过期请求判定、LRU 回收和持久化恢复", async () => {
	const dataDir = makeTempDir("lime-sessions-");
	const created = new Map<string, ReturnType<typeof createFakeRunner>>();
	const defaultFake = createFakeRunner("default");

	const manager = new SessionManager({
		defaultRunner: defaultFake.runner,
		createSession: async (id) => {
			const fake = createFakeRunner(id);
			created.set(id, fake);
			return fake.runner;
		},
		sessionDataDir: dataDir,
		maxSessions: 3,
		persistSessions: true,
	});

	const mac = await manager.getSession("mac");
	const win = await manager.getSession("win11");
	expect(mac.id).toBe("mac");
	expect(win.id).toBe("win11");

	// Stale keystroke check
	const seq1 = manager.nextCandidateSeq(mac);
	const seq2 = manager.nextCandidateSeq(mac);
	expect(manager.isCandidateStale(mac, seq1)).toBe(true);
	expect(manager.isCandidateStale(mac, seq2)).toBe(false);

	// Isolation + persistence
	await mac.runner.commit("床前明月光");
	manager.markCommit(mac);
	expect(manager.addUserWord(mac, "鼠须管")).toBe(true);
	await win.runner.commit("你好世界");
	manager.markCommit(win);
	await manager.saveAll();

	// Evict LRU non-default session when hitting maxSessions=3
	mac.lastUsedAt = 1000;
	win.lastUsedAt = 2000;
	const extra = await manager.getSession("ipad");
	expect(extra.id).toBe("ipad");
	expect(created.get("mac")?.state.disposed).toBe(true);

	// Restore mac session from disk in a fresh SessionManager
	const restoredCreated = new Map<string, ReturnType<typeof createFakeRunner>>();
	const manager2 = new SessionManager({
		defaultRunner: createFakeRunner("default-2").runner,
		createSession: async (id) => {
			const fake = createFakeRunner(id);
			restoredCreated.set(id, fake);
			return fake.runner;
		},
		sessionDataDir: dataDir,
		maxSessions: 4,
		persistSessions: true,
	});

	const macRestored = await manager2.getSession("mac");
	expect(restoredCreated.get("mac")?.state.restoredFrom).toEqual([
		"床前明月光",
	]);
	expect(restoredCreated.get("mac")?.state.words).toContain("鼠须管");

	// Reset clears contextText while preserving user words
	await manager2.resetSession(macRestored);
	expect(restoredCreated.get("mac")?.state.contextText).toBe("");
	expect(restoredCreated.get("mac")?.state.words).toContain("鼠须管");
});

test("TokenIndexBase 序列化与磁盘缓存命中", () => {
	const dir = makeTempDir("lime-tidx-");
	const fakeModelPath = path.join(dir, "model.gguf");
	writeFileSync(fakeModelPath, "fake-gguf", "utf8");

	let iterateCalls = 0;
	const tokens = new Map<number, string>([
		[1, "你"],
		[2, "好"],
		[3, "世界"],
	]);
	const fakeModel = {
		*iterateAllTokens() {
			iterateCalls++;
			yield* tokens.keys();
		},
		detokenize(ids: number[]) {
			return ids.map((id) => tokens.get(id) ?? "").join("");
		},
	} as unknown as LlamaModel;

	const pyMap: Record<string, string[][]> = {
		你: [["ni"]],
		好: [["hao"]],
		世界: [["shi"], ["jie"]],
		中国长: [["zhong"], ["guo"], ["chang", "zhang"]],
	};
	const ziInd: ZiIndDefinition = {
		allSymbol: new Set(["你", "好", "世", "界"]),
		trans(text: string) {
			return pyMap[text] ?? [];
		},
	};

	const first = loadOrBuildTokenIndexBase(fakeModel, ziInd, {
		modelPath: fakeModelPath,
		cacheDir: dir,
	});
	expect(iterateCalls).toBe(2);
	expect(first.firstPinyinToken.get("ni")?.has(1)).toBe(true);
	expect(first.firstPinyinToken.get("shi")?.has(3)).toBe(true);
	expect(first.unindexedZi.size).toBe(0);

	// Second load should hit cache and skip iterateAllTokens
	const second = loadOrBuildTokenIndexBase(fakeModel, ziInd, {
		modelPath: fakeModelPath,
		cacheDir: dir,
	});
	expect(iterateCalls).toBe(2);
	expect(second.nextTokenId).toBe(first.nextTokenId);
	expect(second.tokenPinyin.get(3)).toEqual([["shi"], ["jie"]]);
	expect(second.firstPinyinToken.get("hao")?.has(2)).toBe(true);
	expect(TokenIndexBase.fromSerialized(second.serialize()).tokenPinyin.size).toBe(
		3,
	);
});
