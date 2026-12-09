import { generate_pinyin } from "./all_pinyin.ts";

export type TypoCorrectionOptions = {
	transposition?: boolean;
	duplicate?: boolean;
};

const PSEUDO_PINYINS = new Set(["ten", "len", "fong"]);
const ALL_PINYINS = generate_pinyin();
const REAL_PINYINS = ALL_PINYINS.filter((p) => !PSEUDO_PINYINS.has(p));

const VALID_PINYIN_SET = new Set(ALL_PINYINS);
const REAL_PINYIN_2PLUS_SET = new Set(REAL_PINYINS.filter((p) => p.length >= 2));
const VALID_2PLUS_SET = new Set(ALL_PINYINS.filter((p) => p.length >= 2));

const VALID_PREFIXES = new Set<string>();
for (const py of ALL_PINYINS) {
	for (let i = 1; i <= py.length; i++) {
		VALID_PREFIXES.add(py.slice(0, i));
	}
}

const MAX_PINYIN_LEN = ALL_PINYINS.reduce(
	(max, py) => Math.max(max, py.length),
	0,
);

function splitsIntoTwoValidPinyins(word: string): boolean {
	for (let i = 1; i < word.length; i++) {
		const left = word.slice(0, i);
		const right = word.slice(i);
		if (VALID_PINYIN_SET.has(left) && VALID_PINYIN_SET.has(right)) {
			// 允许 *aio -> *iao（如 taio -> tiao），避免被 ta+o / tai+o 误拦截
			if (right === "o" && word.endsWith("aio")) {
				continue;
			}
			return true;
		}
	}
	return false;
}

const TRANSPOSITION_MAP = new Map<string, string[]>();
for (const py of REAL_PINYINS) {
	if (py.length < 3) continue;
	for (let i = 0; i < py.length - 1; i++) {
		if (py[i] === py[i + 1]) continue;
		const swapped = `${py.slice(0, i)}${py[i + 1]}${py[i]}${py.slice(i + 2)}`;
		if (VALID_PINYIN_SET.has(swapped)) continue;
		if (splitsIntoTwoValidPinyins(swapped)) continue;

		const list = TRANSPOSITION_MAP.get(swapped) ?? [];
		if (!list.includes(py)) {
			list.push(py);
		}
		TRANSPOSITION_MAP.set(swapped, list);
	}
}

/**
 * 判断剩余输入 `rem` 是否能够合法衔接后续拼音（完整双字母以上音节或合理输入前缀）。
 */
export function isValidPinyinStart(rem: string): boolean {
	if (rem === "" || rem.startsWith("'")) return true;
	if (rem.length === 1) return VALID_PREFIXES.has(rem);
	if (VALID_PREFIXES.has(rem)) return true;

	const maxCheck = Math.min(rem.length, MAX_PINYIN_LEN);
	for (let len = 2; len <= maxCheck; len++) {
		if (VALID_2PLUS_SET.has(rem.slice(0, len))) {
			return true;
		}
	}
	return false;
}

function findDuplicateTargets(slice: string): string[] {
	if (slice.length < 3 || VALID_PINYIN_SET.has(slice)) return [];
	const targets: string[] = [];
	for (let i = 0; i < slice.length - 1; i++) {
		if (slice[i] !== slice[i + 1]) continue;
		const collapsed = `${slice.slice(0, i)}${slice.slice(i + 1)}`;
		if (REAL_PINYIN_2PLUS_SET.has(collapsed) && !targets.includes(collapsed)) {
			targets.push(collapsed);
		}
	}
	return targets;
}

function collectTypoTargets(
	slice: string,
	allowTransposition: boolean,
	allowDuplicate: boolean,
): string[] {
	const results: string[] = [];
	if (allowTransposition) {
		const swapped = TRANSPOSITION_MAP.get(slice);
		if (swapped) {
			for (const py of swapped) {
				if (!results.includes(py)) results.push(py);
			}
		}
	}
	if (allowDuplicate) {
		for (const py of findDuplicateTargets(slice)) {
			if (!results.includes(py)) results.push(py);
		}
	}
	return results;
}

/**
 * 在精确匹配失败或精确匹配后残留无法构成合法拼音的碎片时，
 * 尝试对当前前缀做相邻字母互换或误触重复字母折叠纠错。
 */
export function tryMatchTypo(
	k: string,
	exactLen: number,
	exactRest: string,
	op?: TypoCorrectionOptions,
): { consumed: string; pinyins: string[] } | undefined {
	const allowTransposition = op?.transposition !== false;
	const allowDuplicate = op?.duplicate !== false;
	if (!allowTransposition && !allowDuplicate) return undefined;

	const aioTrailing =
		exactRest === "o" &&
		exactLen >= 2 &&
		k.slice(0, exactLen + 1).endsWith("aio");
	const shouldTry =
		exactLen === 0 || !isValidPinyinStart(exactRest) || aioTrailing;
	if (!shouldTry) return undefined;

	const minLen = Math.max(3, exactLen + 1);
	const maxLen = Math.min(k.length, MAX_PINYIN_LEN + 1);
	let fallback: { consumed: string; pinyins: string[] } | undefined;

	for (let len = maxLen; len >= minLen; len--) {
		const slice = k.slice(0, len);
		if (slice.includes("'")) continue;

		const targets = collectTypoTargets(
			slice,
			allowTransposition,
			allowDuplicate,
		);
		if (targets.length === 0) continue;

		const after = k.slice(len);
		if (isValidPinyinStart(after)) {
			return { consumed: slice, pinyins: targets };
		}
		if (exactLen === 0 && !fallback) {
			fallback = { consumed: slice, pinyins: targets };
		}
	}

	return fallback;
}
