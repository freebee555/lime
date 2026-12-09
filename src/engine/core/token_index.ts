import { createHash } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlamaModel, Token } from "node-llama-cpp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOKEN_INDEX_CACHE_DIR = path.join(__dirname, "../../../.cache");

export type ZiIndFunc = (zici: string) => string[][];

export type ZiIndDefinition = {
	trans: ZiIndFunc;
	allSymbol: Set<string>;
};

export type TokenPinyin = string[][];

export type SerializedTokenIndex = {
	version: 1;
	nextTokenId: number;
	tokenPinyin: Array<[number, TokenPinyin]>;
	unindexedZi: Array<[string, string[]]>;
};

const EMPTY_TOKEN_SET: Set<number> = new Set();

function addFirstPinyinEntries(
	firstPinyinToken: Map<string, Set<number>>,
	tokenId: number,
	pinyins: TokenPinyin,
) {
	for (const fp of pinyins[0] ?? []) {
		let s = firstPinyinToken.get(fp);
		if (!s) {
			s = new Set();
			firstPinyinToken.set(fp, s);
		}
		s.add(tokenId);
	}
}

/**
 * 模型词表上的不可变拼音索引。
 * 多个算法可以共享同一个实例，避免重复遍历全部 token。
 */
export class TokenIndexBase {
	readonly tokenPinyin = new Map<number, TokenPinyin>();
	readonly firstPinyinToken = new Map<string, Set<number>>();
	readonly unindexedZi = new Map<string, Set<string>>();
	readonly nextTokenId: number;

	constructor(
		model: LlamaModel,
		ziInd: ZiIndDefinition,
		serialized?: SerializedTokenIndex,
	) {
		if (serialized && serialized.version === 1) {
			this.nextTokenId = serialized.nextTokenId;
			for (const [tokenId, pinyins] of serialized.tokenPinyin) {
				this.tokenPinyin.set(tokenId, pinyins);
				addFirstPinyinEntries(this.firstPinyinToken, tokenId, pinyins);
			}
			for (const [py, zis] of serialized.unindexedZi) {
				this.unindexedZi.set(py, new Set(zis));
			}
			return;
		}

		const { trans } = ziInd;
		const allSymbol = new Set(ziInd.allSymbol);

		let max = 0;
		for (const token_id of model.iterateAllTokens()) {
			max = Math.max(max, token_id);
		}
		this.nextTokenId = max + 1;

		for (const token_id of model.iterateAllTokens()) {
			const token = model.detokenize([token_id]);
			if (!token) continue;
			const pinyins = trans(token);
			allSymbol.delete(token);
			if (pinyins.length) {
				this.tokenPinyin.set(token_id, pinyins);
				addFirstPinyinEntries(this.firstPinyinToken, token_id, pinyins);
			}
		}

		for (const zi of allSymbol) {
			const pys = trans(zi);
			if (pys.length === 1) {
				for (const py of pys[0]) {
					const s = this.unindexedZi.get(py) ?? new Set();
					s.add(zi);
					this.unindexedZi.set(py, s);
				}
			}
		}

		if (allSymbol.size > 0) {
			console.log(
				"以下字未直接建立拼音索引:",
				Array.from(allSymbol).slice(0, 10).join(" "),
				"等",
			);
		}
	}

	serialize(): SerializedTokenIndex {
		return {
			version: 1,
			nextTokenId: this.nextTokenId,
			tokenPinyin: Array.from(this.tokenPinyin.entries()),
			unindexedZi: Array.from(this.unindexedZi.entries(), ([py, zis]) => [
				py,
				Array.from(zis),
			]),
		};
	}

	static fromSerialized(data: SerializedTokenIndex): TokenIndexBase {
		return new TokenIndexBase(
			null as unknown as LlamaModel,
			null as unknown as ZiIndDefinition,
			data,
		);
	}
}

function computeTokenIndexCacheKey(
	modelPath: string,
	ziInd: ZiIndDefinition,
): string {
	const stat = statSync(modelPath);
	const sample = Array.from(ziInd.allSymbol).sort().slice(0, 64);
	return createHash("sha256")
		.update(
			JSON.stringify({
				version: 1,
				model: path.basename(modelPath),
				size: stat.size,
				mtimeMs: stat.mtimeMs,
				allSymbolSize: ziInd.allSymbol.size,
				sample,
				probe: ziInd.trans("中国长"),
			}),
		)
		.digest("hex")
		.slice(0, 16);
}

/**
 * 加载或构建模型拼音索引；命中磁盘缓存时跳过 15 万+ token 的遍历与反分词。
 */
export function loadOrBuildTokenIndexBase(
	model: LlamaModel,
	ziInd: ZiIndDefinition,
	op?: { modelPath?: string; cacheDir?: string },
): TokenIndexBase {
	const modelPath = op?.modelPath;
	if (!modelPath) {
		return new TokenIndexBase(model, ziInd);
	}

	let cachePath: string;
	try {
		const cacheDir = op?.cacheDir ?? DEFAULT_TOKEN_INDEX_CACHE_DIR;
		const key = computeTokenIndexCacheKey(modelPath, ziInd);
		cachePath = path.join(cacheDir, `token_index_${key}.json`);
	} catch {
		return new TokenIndexBase(model, ziInd);
	}

	try {
		const startedAt = Date.now();
		const parsed = JSON.parse(
			readFileSync(cachePath, "utf8"),
		) as SerializedTokenIndex;
		if (
			parsed?.version === 1 &&
			Array.isArray(parsed.tokenPinyin) &&
			Array.isArray(parsed.unindexedZi)
		) {
			const base = TokenIndexBase.fromSerialized(parsed);
			console.log(
				`命中拼音索引缓存 (${base.tokenPinyin.size} tokens, ${Date.now() - startedAt}ms): ${cachePath}`,
			);
			return base;
		}
	} catch {
		// 缓存不存在或损坏时重新构建
	}

	const startedAt = Date.now();
	const base = new TokenIndexBase(model, ziInd);
	try {
		mkdirSync(path.dirname(cachePath), { recursive: true });
		const tmpPath = `${cachePath}.${process.pid}.tmp`;
		writeFileSync(tmpPath, JSON.stringify(base.serialize()));
		renameSync(tmpPath, cachePath);
		console.log(
			`已写入拼音索引缓存 (${base.tokenPinyin.size} tokens, ${Date.now() - startedAt}ms): ${cachePath}`,
		);
	} catch {
		// 缓存写入失败不影响正常运行
	}
	return base;
}

/**
 * 每个输入法实例自己的索引：共享基础词表，叠加用户词。
 */
export class TokenIndex {
	readonly base: TokenIndexBase;
	private readonly model: LlamaModel;
	private nextTokenId: number;

	private userTokens = new Map<number, Token[]>();
	private userPinyin = new Map<number, TokenPinyin>();
	private userFirstPinyin = new Map<string, Set<number>>();

	constructor(model: LlamaModel, ziInd: ZiIndDefinition | TokenIndexBase) {
		this.model = model;
		this.base =
			ziInd instanceof TokenIndexBase
				? ziInd
				: new TokenIndexBase(model, ziInd);
		this.nextTokenId = this.base.nextTokenId;
	}

	pinyinOf(tokenId: number): TokenPinyin | undefined {
		return this.userPinyin.get(tokenId) ?? this.base.tokenPinyin.get(tokenId);
	}

	firstTokens(pinyin: string): Set<number> {
		const base = this.base.firstPinyinToken.get(pinyin) ?? EMPTY_TOKEN_SET;
		const user = this.userFirstPinyin.get(pinyin);
		if (!user) return base;
		if (base.size === 0) return user;
		return new Set([...base, ...user]);
	}

	unindexed(pinyin: string): Set<string> | undefined {
		return this.base.unindexedZi.get(pinyin);
	}

	expandToken(tokenId: number): Token[] | undefined {
		return this.userTokens.get(tokenId);
	}

	get userTokenIds(): Iterable<number> {
		return this.userTokens.keys();
	}

	get userWords(): Map<number, Token[]> {
		return this.userTokens;
	}

	checkAddUserWord(word: string): boolean {
		const ts = this.model.tokenizer(word);
		if (ts.length <= 1) return false;
		if (ts.some((i) => !this.pinyinOf(i))) return false;
		return true;
	}

	addUserWord(word: string): number | undefined {
		const ts = this.model.tokenizer(word);
		if (ts.length === 0) return undefined;

		const token_id = this.nextTokenId++;
		this.userTokens.set(token_id, ts);
		this.addUserTokenToIndex(token_id, ts);
		return token_id;
	}

	clearUserWords() {
		this.userTokens.clear();
		this.userPinyin.clear();
		this.userFirstPinyin.clear();
		this.nextTokenId = this.base.nextTokenId;
	}

	loadUserWords(words: Record<number, Token[]>) {
		this.clearUserWords();
		let maxId = this.base.nextTokenId - 1;
		for (const [key, tokens] of Object.entries(words)) {
			const id = Number(key);
			if (!Number.isFinite(id) || tokens.length === 0) continue;
			this.userTokens.set(id, tokens);
			this.addUserTokenToIndex(id, tokens);
			maxId = Math.max(maxId, id);
		}
		this.nextTokenId = maxId + 1;
	}

	private addUserTokenToIndex(token_id: number, ts: Token[]) {
		const pys = ts.flatMap((i) => this.pinyinOf(i) || []);
		this.userPinyin.set(token_id, pys);
		for (const fp of pys[0] ?? []) {
			const s = this.userFirstPinyin.get(fp) ?? new Set();
			s.add(token_id);
			this.userFirstPinyin.set(fp, s);
		}
	}
}
