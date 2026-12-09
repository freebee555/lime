import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { WordDictionary } from "../../src/engine/algorithms/dict/dictionary.ts";
import { keys_to_pinyin } from "../../src/engine/key_map/pinyin/keys_to_pinyin.ts";
import { SharedVocabStore } from "../../src/server/shared_vocab.ts";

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

function createMiniDict(dir: string) {
	const dictFile = path.join(dir, "mini.dict.yaml");
	writeFileSync(dictFile, "你\tni\t10\n好\thao\t10\n", "utf8");
	return new WordDictionary({ files: [dictFile], requireWords: false });
}

test("WordDictionary 支持动态添加、去重更新权重和仅删除动态词", () => {
	const dir = makeTempDir("lime-dyn-dict-");
	const dict = createMiniDict(dir);

	expect(dict.hasWord("你好")).toBe(false);
	expect(dict.addWord("你好", ["ni", "hao"], 5000)).toBe(true);
	expect(dict.hasWord("你好")).toBe(true);
	// 重复添加返回 false
	expect(dict.addWord("你好", ["ni", "hao"], 9000)).toBe(false);

	const matches = dict.matchAt(keys_to_pinyin("nihao", { fuzzy: {} }), 0);
	expect(matches.some((m) => m.entry.word === "你好" && m.entry.weight === 9000)).toBe(
		true,
	);

	// 静态词不能通过 removeDynamicWord 删除
	expect(dict.removeDynamicWord("你")).toBe(false);
	expect(dict.hasWord("你")).toBe(true);

	// 动态词可以正常删除
	expect(dict.removeDynamicWord("你好")).toBe(true);
	expect(dict.hasWord("你好")).toBe(false);
});

test("SharedVocabStore 自动学习、置顶固定、加权上限与持久化恢复", async () => {
	const dir = makeTempDir("lime-shared-vocab-");
	const vocabPath = path.join(dir, "shared_vocab.json");
	const dict = createMiniDict(dir);
	const promoted: string[] = [];

	const store = new SharedVocabStore({
		filePath: vocabPath,
		dictionary: dict,
		promoteCount: 2,
		onPromote: (word) => promoted.push(word),
	});

	// 第 1 次上屏仅计数，尚未提升到词典
	const first = store.recordCommit("赛博朋克");
	expect(first?.count).toBe(1);
	expect(dict.hasWord("赛博朋克")).toBe(false);
	expect(promoted).toEqual([]);

	// 第 2 次上屏达到阈值，自动入库并触发广播回调
	const second = store.recordCommit("赛博朋克");
	expect(second?.count).toBe(2);
	expect(dict.hasWord("赛博朋克")).toBe(true);
	expect(promoted).toEqual(["赛博朋克"]);

	// 手动置顶词汇立即入库并落盘
	const pinned = await store.pinWord("鼠须管");
	expect(pinned?.pinned).toBe(true);
	expect(dict.hasWord("鼠须管")).toBe(true);
	expect(promoted).toContain("鼠须管");

	// 加分受上限 1.8 保护且随时间衰减
	const now = Date.now();
	const boostNow = store.getWordBoost("赛博朋克", now);
	const boostOld = store.getWordBoost("赛博朋克", now + 180 * 86_400_000);
	expect(boostNow).toBeGreaterThan(0);
	expect(boostNow).toBeLessThanOrEqual(1.8);
	expect(boostOld).toBeLessThan(boostNow);

	await store.saveNow();

	// 重启后从 JSON 恢复，新词典也能立即可用
	const dict2 = createMiniDict(dir);
	const store2 = new SharedVocabStore({
		filePath: vocabPath,
		dictionary: dict2,
		promoteCount: 2,
	});
	expect(dict2.hasWord("赛博朋克")).toBe(true);
	expect(dict2.hasWord("鼠须管")).toBe(true);
	expect(store2.list(10).map((item) => item.word)).toEqual([
		"鼠须管",
		"赛博朋克",
	]);

	// 删除词后词典和存储同步清理
	expect(await store2.deleteWord("赛博朋克")).toBe(true);
	expect(dict2.hasWord("赛博朋克")).toBe(false);
});
