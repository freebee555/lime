import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IMERunner } from "../engine/main.ts";
import type { InputLog } from "../shared/api.ts";
import type { SharedVocabStore } from "./shared_vocab.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SESSION_DATA_DIR = path.join(__dirname, "../../.data/sessions");
const DEFAULT_PRE_CONTEXT = "下面的内容主题多样";
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const AUTO_SAVE_DELAY_MS = 15_000;
const MAX_PERSISTED_CONTEXT_CHARS = 500;
const MAX_PERSISTED_HISTORY_CHARS = 20_000;

export type PersistedSessionData = {
	version: 1;
	sessionId: string;
	updatedAt: string;
	words: string[];
	contextText: string;
	history: string;
};

export type SessionEntry = {
	id: string;
	runner: IMERunner;
	inputLog: InputLog;
	latestCandidateSeq: number;
	lastUsedAt: number;
	words: Set<string>;
	saveTimer: ReturnType<typeof setTimeout> | null;
	dirty: boolean;
};

export type SessionSummary = {
	id: string;
	ziCount: number;
	contextLength: number;
	userWordsCount: number;
	lastUsedAt: number;
};

export type SessionManagerOptions = {
	defaultRunner: IMERunner;
	createSession?: (sessionId: string) => Promise<IMERunner>;
	userWordsPath?: string;
	sessionDataDir?: string;
	maxSessions?: number;
	persistSessions?: boolean;
	sharedVocab?: SharedVocabStore;
};

export function sanitizeSessionId(raw?: string | null): string {
	if (!raw) return "default";
	const trimmed = raw.trim();
	return SESSION_ID_RE.test(trimmed) ? trimmed : "default";
}

export function createEmptyInputLog(): InputLog {
	return {
		keyDeltaTimes: [],
		lastKeyTime: null,
		ziDeltaTimes: [],
		lastZiTime: null,
		ziCount: 0,
		lastCandidates: {
			time: 0,
			candidates: [],
		},
		offsetTimes: {},
		history: "",
	};
}

export class SessionManager {
	private readonly sessions = new Map<string, SessionEntry>();
	private readonly initPromises = new Map<string, Promise<SessionEntry>>();
	private readonly createSessionFn?: (sessionId: string) => Promise<IMERunner>;
	private readonly sessionDataDir: string;
	private readonly maxSessions: number;
	private readonly persistSessions: boolean;
	private readonly preloadWords: string[];
	private readonly sharedVocab?: SharedVocabStore;

	constructor(options: SessionManagerOptions) {
		this.createSessionFn = options.createSession;
		this.sessionDataDir = options.sessionDataDir ?? DEFAULT_SESSION_DATA_DIR;
		this.maxSessions = Math.max(1, options.maxSessions ?? 8);
		this.persistSessions = options.persistSessions ?? true;
		this.sharedVocab = options.sharedVocab;
		this.preloadWords = this.loadPreloadWords(options.userWordsPath);

		const defaultEntry = this.makeEntry("default", options.defaultRunner);
		this.sessions.set("default", defaultEntry);
		const hydration = this.hydrateSession(defaultEntry).then(
			() => defaultEntry,
		);
		this.initPromises.set("default", hydration);
	}

	private loadPreloadWords(userWordsPath?: string): string[] {
		if (!userWordsPath) return [];
		try {
			const words = readFileSync(userWordsPath, "utf8")
				.split("\n")
				.map((w) => w.trim())
				.filter(Boolean);
			if (words.length > 0) {
				console.log(`已读取预加载用户词 ${words.length} 条`);
			}
			return words;
		} catch {
			return [];
		}
	}

	private makeEntry(id: string, runner: IMERunner): SessionEntry {
		return {
			id,
			runner,
			inputLog: createEmptyInputLog(),
			latestCandidateSeq: 0,
			lastUsedAt: Date.now(),
			words: new Set(),
			saveTimer: null,
			dirty: false,
		};
	}

	getDefaultInputLog(): InputLog {
		// biome-ignore lint/style/noNonNullAssertion: default session always exists
		return this.sessions.get("default")!.inputLog;
	}

	private sessionFilePath(sessionId: string): string {
		return path.join(this.sessionDataDir, `${sessionId}.json`);
	}

	private applyPreloadWords(entry: SessionEntry) {
		for (const word of this.preloadWords) {
			entry.runner.addUserWord(word);
		}
		if (this.sharedVocab) {
			for (const word of this.sharedVocab.getPromotedWords()) {
				entry.runner.addUserWord(word);
			}
		}
		for (const word of entry.words) {
			entry.runner.addUserWord(word);
		}
	}

	broadcastUserWord(word: string) {
		const trimmed = word.trim();
		if (!trimmed) return;
		for (const entry of this.sessions.values()) {
			entry.runner.addUserWord(trimmed);
		}
	}

	private async hydrateSession(entry: SessionEntry): Promise<void> {
		this.applyPreloadWords(entry);
		if (!this.persistSessions) return;

		try {
			const raw = await readFile(this.sessionFilePath(entry.id), "utf8");
			const parsed = JSON.parse(raw) as PersistedSessionData;
			if (parsed?.version !== 1) return;

			if (Array.isArray(parsed.words)) {
				for (const word of parsed.words) {
					if (typeof word !== "string" || !word.trim()) continue;
					const trimmed = word.trim();
					entry.words.add(trimmed);
					entry.runner.addUserWord(trimmed);
				}
			}

			if (typeof parsed.history === "string" && parsed.history.length > 0) {
				entry.inputLog.history = parsed.history;
			}

			if (
				typeof parsed.contextText === "string" &&
				parsed.contextText.trim() &&
				entry.runner.restoreContextText
			) {
				await entry.runner.restoreContextText(
					parsed.contextText.slice(-MAX_PERSISTED_CONTEXT_CHARS),
				);
			}
			console.log(
				`已恢复会话 [${entry.id}] (用户词 ${entry.words.size}, 上下文 ${parsed.contextText?.length ?? 0} 字)`,
			);
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				(error as NodeJS.ErrnoException).code === "ENOENT"
			) {
				return;
			}
			console.error(`恢复会话 [${entry.id}] 失败:`, error);
		}
	}

	private async evictIfNeeded() {
		while (this.sessions.size >= this.maxSessions) {
			let oldest: SessionEntry | undefined;
			for (const entry of this.sessions.values()) {
				if (entry.id === "default") continue;
				if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
					oldest = entry;
				}
			}
			if (!oldest) break;

			this.sessions.delete(oldest.id);
			if (oldest.saveTimer) {
				clearTimeout(oldest.saveTimer);
				oldest.saveTimer = null;
			}
			if (oldest.dirty) {
				await this.saveSession(oldest);
			}
			await oldest.runner.dispose?.();
			console.log(`已回收闲置会话 [${oldest.id}]`);
		}
	}

	async getSession(rawSessionId?: string | null): Promise<SessionEntry> {
		const id = sanitizeSessionId(rawSessionId);

		const existing = this.sessions.get(id);
		if (existing) {
			existing.lastUsedAt = Date.now();
			const pending = this.initPromises.get(id);
			if (pending) {
				await pending;
				this.initPromises.delete(id);
			}
			return existing;
		}

		const inflight = this.initPromises.get(id);
		if (inflight) {
			const entry = await inflight;
			entry.lastUsedAt = Date.now();
			return entry;
		}

		if (!this.createSessionFn) {
			return await this.getSession("default");
		}

		const createPromise = (async () => {
			await this.evictIfNeeded();
			const runner = await this.createSessionFn!(id);
			const entry = this.makeEntry(id, runner);
			await this.hydrateSession(entry);
			this.sessions.set(id, entry);
			return entry;
		})();

		this.initPromises.set(id, createPromise);
		try {
			return await createPromise;
		} finally {
			this.initPromises.delete(id);
		}
	}

	nextCandidateSeq(entry: SessionEntry): number {
		entry.latestCandidateSeq += 1;
		entry.lastUsedAt = Date.now();
		return entry.latestCandidateSeq;
	}

	isCandidateStale(entry: SessionEntry, seq: number): boolean {
		return entry.latestCandidateSeq !== seq;
	}

	scheduleSave(entry: SessionEntry) {
		if (!this.persistSessions) return;
		entry.dirty = true;
		if (entry.saveTimer) {
			clearTimeout(entry.saveTimer);
		}
		entry.saveTimer = setTimeout(() => {
			entry.saveTimer = null;
			void this.saveSession(entry);
		}, AUTO_SAVE_DELAY_MS);
	}

	markCommit(entry: SessionEntry) {
		entry.lastUsedAt = Date.now();
		this.scheduleSave(entry);
	}

	addUserWord(entry: SessionEntry, word: string): boolean {
		const trimmed = word.trim();
		if (!trimmed) return false;
		const added = entry.runner.addUserWord(trimmed);
		if (added) {
			entry.words.add(trimmed);
			entry.lastUsedAt = Date.now();
			this.scheduleSave(entry);
		}
		return added;
	}

	async resetSession(entry: SessionEntry): Promise<void> {
		entry.lastUsedAt = Date.now();
		entry.latestCandidateSeq += 1;
		await entry.runner.reset_context();
		this.applyPreloadWords(entry);
		entry.inputLog.history = "";
		entry.inputLog.lastCandidates = { time: 0, candidates: [] };
		entry.inputLog.lastKeyTime = null;
		entry.inputLog.lastZiTime = null;
		if (entry.saveTimer) {
			clearTimeout(entry.saveTimer);
			entry.saveTimer = null;
		}
		entry.dirty = true;
		await this.saveSession(entry, { clearContext: true });
	}

	async saveSession(
		entry: SessionEntry,
		op?: { clearContext?: boolean },
	): Promise<void> {
		if (!this.persistSessions) return;
		let contextText = "";
		if (!op?.clearContext) {
			const raw = entry.runner
				.getUserData()
				.context.map((item) => item.t)
				.join("");
			const stripped = raw.startsWith(DEFAULT_PRE_CONTEXT)
				? raw.slice(DEFAULT_PRE_CONTEXT.length)
				: raw;
			contextText = stripped.slice(-MAX_PERSISTED_CONTEXT_CHARS);
		}

		const payload: PersistedSessionData = {
			version: 1,
			sessionId: entry.id,
			updatedAt: new Date().toISOString(),
			words: Array.from(entry.words),
			contextText,
			history: entry.inputLog.history.slice(-MAX_PERSISTED_HISTORY_CHARS),
		};

		try {
			await mkdir(this.sessionDataDir, { recursive: true });
			const target = this.sessionFilePath(entry.id);
			const tmp = `${target}.${process.pid}.tmp`;
			await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
			await rename(tmp, target);
			entry.dirty = false;
		} catch (error) {
			console.error(`保存会话 [${entry.id}] 失败:`, error);
		}
	}

	async saveAll(): Promise<void> {
		const saves: Promise<void>[] = [];
		for (const entry of this.sessions.values()) {
			if (entry.saveTimer) {
				clearTimeout(entry.saveTimer);
				entry.saveTimer = null;
			}
			if (entry.dirty) {
				saves.push(this.saveSession(entry));
			}
		}
		await Promise.all(saves);
	}

	listSessions(): SessionSummary[] {
		return Array.from(this.sessions.values()).map((entry) => ({
			id: entry.id,
			ziCount: entry.inputLog.ziCount,
			contextLength: entry.runner.getUserData().context.length,
			userWordsCount: entry.words.size,
			lastUsedAt: entry.lastUsedAt,
		}));
	}
}
