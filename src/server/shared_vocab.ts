import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pinyin } from "pinyin-pro";
import type { WordDictionary } from "../engine/algorithms/dict/dictionary.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_VOCAB_FILE = path.join(__dirname, "../../.data/shared_vocab.json");
const HANZI_PHRASE_RE = /^[\p{Script=Han}]{2,8}$/u;
const AUTO_SAVE_DELAY_MS = 10_000;
const DAY_MS = 86_400_000;

export type SharedVocabEntry = {
	word: string;
	pinyins: string[];
	count: number;
	pinned: boolean;
	lastUsedAt: number;
};

type PersistedSharedVocab = {
	version: 1;
	updatedAt: string;
	entries: SharedVocabEntry[];
};

export type SharedVocabOptions = {
	filePath?: string;
	dictionary?: WordDictionary;
	maxEntries?: number;
	promoteCount?: number;
	onPromote?: (word: string) => void;
};

function derivePinyins(word: string): string[] | undefined {
	if (!HANZI_PHRASE_RE.test(word)) return undefined;
	const list = pinyin(word, { toneType: "none", type: "array", v: true })
		.map((item) => item.trim().toLowerCase().replace(/ü/g, "v"))
		.filter((item) => /^[a-z]+$/.test(item));
	return list.length === Array.from(word).length ? list : undefined;
}

export class SharedVocabStore {
	private readonly filePath: string;
	private readonly dictionary?: WordDictionary;
	private readonly maxEntries: number;
	private readonly promoteCount: number;
	private readonly entries = new Map<string, SharedVocabEntry>();
	private onPromote?: (word: string) => void;
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	private dirty = false;

	constructor(options: SharedVocabOptions = {}) {
		this.filePath = options.filePath ?? DEFAULT_VOCAB_FILE;
		this.dictionary = options.dictionary;
		this.maxEntries = Math.max(100, options.maxEntries ?? 5000);
		this.promoteCount = Math.max(1, options.promoteCount ?? 2);
		this.onPromote = options.onPromote;
		this.loadSync();
	}

	setOnPromote(handler: ((word: string) => void) | undefined) {
		this.onPromote = handler;
	}

	private loadSync() {
		try {
			const raw = readFileSync(this.filePath, "utf8");
			const parsed = JSON.parse(raw) as PersistedSharedVocab;
			if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return;

			let promoted = 0;
			for (const item of parsed.entries) {
				if (
					!item ||
					typeof item.word !== "string" ||
					!Array.isArray(item.pinyins) ||
					item.pinyins.length === 0
				) {
					continue;
				}
				const entry: SharedVocabEntry = {
					word: item.word,
					pinyins: item.pinyins,
					count: Math.max(1, Number(item.count) || 1),
					pinned: Boolean(item.pinned),
					lastUsedAt: Number(item.lastUsedAt) || Date.now(),
				};
				this.entries.set(entry.word, entry);
				if (entry.pinned || entry.count >= this.promoteCount) {
					this.registerInDictionary(entry);
					promoted++;
				}
			}
			if (this.entries.size > 0) {
				console.log(
					`已加载跨设备共享词库 ${this.entries.size} 条（激活 ${promoted} 条）`,
				);
			}
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				(error as NodeJS.ErrnoException).code === "ENOENT"
			) {
				return;
			}
			console.error("加载跨设备共享词库失败:", error);
		}
	}

	private registerInDictionary(entry: SharedVocabEntry) {
		if (!this.dictionary) return;
		const weight = Math.max(
			5000,
			(entry.pinned ? Math.max(entry.count, 3) : entry.count) * 1000,
		);
		this.dictionary.addWord(entry.word, entry.pinyins, weight);
	}

	private pruneIfNeeded() {
		if (this.entries.size <= this.maxEntries) return;
		const unpinned = Array.from(this.entries.values())
			.filter((entry) => !entry.pinned)
			.sort(
				(a, b) => a.count - b.count || a.lastUsedAt - b.lastUsedAt,
			);
		for (const victim of unpinned) {
			if (this.entries.size <= this.maxEntries) break;
			this.entries.delete(victim.word);
			this.dictionary?.removeDynamicWord(victim.word);
		}
	}

	private scheduleSave() {
		this.dirty = true;
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
		}
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.saveNow();
		}, AUTO_SAVE_DELAY_MS);
	}

	recordCommit(text: string): SharedVocabEntry | undefined {
		const word = text.trim();
		if (!HANZI_PHRASE_RE.test(word)) return undefined;

		const now = Date.now();
		let entry = this.entries.get(word);
		const wasPromoted = entry
			? entry.pinned || entry.count >= this.promoteCount
			: false;

		if (entry) {
			entry.count += 1;
			entry.lastUsedAt = now;
		} else {
			const pinyins = derivePinyins(word);
			if (!pinyins) return undefined;
			entry = {
				word,
				pinyins,
				count: 1,
				pinned: false,
				lastUsedAt: now,
			};
			this.entries.set(word, entry);
			this.pruneIfNeeded();
		}

		const isPromoted = entry.pinned || entry.count >= this.promoteCount;
		if (isPromoted) {
			this.registerInDictionary(entry);
			if (!wasPromoted) {
				this.onPromote?.(entry.word);
			}
		}

		this.scheduleSave();
		return entry;
	}

	async pinWord(
		wordInput: string,
		customPinyins?: string[],
	): Promise<SharedVocabEntry | undefined> {
		const word = wordInput.trim();
		if (!HANZI_PHRASE_RE.test(word)) return undefined;

		let pinyins: string[] | undefined;
		if (customPinyins && customPinyins.length === Array.from(word).length) {
			const normalized = customPinyins
				.map((item) => item.trim().toLowerCase().replace(/ü/g, "v"))
				.filter((item) => /^[a-z]+$/.test(item));
			if (normalized.length === customPinyins.length) {
				pinyins = normalized;
			}
		}
		pinyins ??= derivePinyins(word);
		if (!pinyins) return undefined;

		const now = Date.now();
		let entry = this.entries.get(word);
		if (entry) {
			entry.pinned = true;
			entry.pinyins = pinyins;
			entry.count = Math.max(entry.count, 1);
			entry.lastUsedAt = now;
		} else {
			entry = {
				word,
				pinyins,
				count: 1,
				pinned: true,
				lastUsedAt: now,
			};
			this.entries.set(word, entry);
		}

		this.registerInDictionary(entry);
		this.onPromote?.(entry.word);
		this.dirty = true;
		await this.saveNow();
		return entry;
	}

	async deleteWord(wordInput: string): Promise<boolean> {
		const word = wordInput.trim();
		const existed = this.entries.delete(word);
		const dictRemoved = this.dictionary?.removeDynamicWord(word) ?? false;
		if (existed || dictRemoved) {
			this.dirty = true;
			await this.saveNow();
		}
		return existed || dictRemoved;
	}

	getWordBoost(word: string, now = Date.now()): number {
		const entry = this.entries.get(word);
		if (!entry) return 0;
		const ageDays = Math.max(0, (now - entry.lastUsedAt) / DAY_MS);
		const decay = Math.exp(-ageDays / 90);
		const base = entry.pinned ? Math.max(entry.count, 3) : entry.count;
		return Math.min(1.8, 0.45 * Math.log1p(base) * decay);
	}

	getPromotedWords(): string[] {
		const words: string[] = [];
		for (const entry of this.entries.values()) {
			if (entry.pinned || entry.count >= this.promoteCount) {
				words.push(entry.word);
			}
		}
		return words;
	}

	list(limit = 100): SharedVocabEntry[] {
		return Array.from(this.entries.values())
			.sort(
				(a, b) =>
					Number(b.pinned) - Number(a.pinned) ||
					b.count - a.count ||
					b.lastUsedAt - a.lastUsedAt,
			)
			.slice(0, Math.max(1, limit));
	}

	async saveNow(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		if (!this.dirty) return;

		const payload: PersistedSharedVocab = {
			version: 1,
			updatedAt: new Date().toISOString(),
			entries: Array.from(this.entries.values()),
		};

		try {
			await mkdir(path.dirname(this.filePath), { recursive: true });
			const tmp = `${this.filePath}.${process.pid}.tmp`;
			await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
			await rename(tmp, this.filePath);
			this.dirty = false;
		} catch (error) {
			console.error("保存跨设备共享词库失败:", error);
		}
	}
}
