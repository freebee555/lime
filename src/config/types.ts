import type { ZiIndL } from "../engine/key_map/zi_ind.ts";
import type { IMERunner } from "../engine/main.ts";
import type { SharedVocabStore } from "../server/shared_vocab.ts";

export type Config = {
	runner: IMERunner;
	key2ZiInd: (key: string) => ZiIndL;
	userWordsPath: string;
	createSession?: (sessionId: string) => Promise<IMERunner>;
	sessionDataDir?: string;
	maxSessions?: number;
	persistSessions?: boolean;
	sharedVocab?: SharedVocabStore;
};
