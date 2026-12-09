import type { ZiIndAndKey, ZiIndL } from "../zi_ind.ts";
import { generate_pinyin } from "./all_pinyin.ts";
import {
	type FuzzyPinyinConfig,
	generate_fuzzy_pinyin,
} from "./fuzzy_pinyin.ts";
import {
	generate_shuang_pinyin,
	type ShuangpinMap,
	shuangpinMaps,
} from "./shuangpin.ts";
import {
	type TypoCorrectionOptions,
	tryMatchTypo,
} from "./typo_correction.ts";

export type PinyinToKeyOptions = {
	shuangpin?: keyof typeof shuangpinMaps | false | ShuangpinMap;
	fuzzy?: FuzzyPinyinConfig;
	typoCorrection?: boolean | TypoCorrectionOptions;
};

const pinyin_k_l = generate_pinyin().toSorted((a, b) => b.length - a.length);

export function key_to_pinyin_part(
	k: string,
	shuangpinMap: ReturnType<typeof generate_shuang_pinyin>,
): ZiIndAndKey[] {
	for (let plen = 0; plen < k.length; plen++) {
		const xk = k.slice(0, plen + 1);
		let nxk = xk;
		const ll: ZiIndAndKey[] = [];
		for (const [i, pys] of Object.entries(shuangpinMap)) {
			for (const py of pys)
				if (i.startsWith(xk)) {
					const next = k.at(xk.length);
					if (next === split_key) {
						nxk = xk + split_key;
					}
					ll.push({
						ind: py,
						key: nxk,
						preeditShow: ["zh", "ch", "sh"].includes(py.slice(0, 2))
							? py.slice(0, 2)
							: py[0],
					});
				}
		}
		for (const i of pinyin_k_l) {
			if (i.startsWith(xk)) {
				const next = k.at(xk.length);
				if (next === split_key) {
					nxk = xk + split_key;
				}
				ll.push({
					ind: i,
					key: nxk,
					preeditShow: xk,
				});
			}
		}
		k = k.slice(nxk.length);
		if (ll.length) {
			return ll;
		}
	}
	return [];
}

const split_key = "'";

export function keys_to_pinyin(keys: string, op?: PinyinToKeyOptions): ZiIndL {
	const l: ZiIndL = [];
	let k = keys;
	if (keys.startsWith(split_key)) return [];
	const shuangpinMap = op?.shuangpin
		? generate_shuang_pinyin(
				pinyin_k_l,
				typeof op.shuangpin === "string"
					? shuangpinMaps[op.shuangpin]
					: op.shuangpin,
			)
		: {};

	function tryMatch(k: string): {
		restK: string;
		l: ZiIndAndKey[];
		matchMore: boolean;
	} {
		const kl: { i: string; pinyin: string }[] = [];
		for (const i in shuangpinMap) {
			for (const x of shuangpinMap[i]) kl.push({ i, pinyin: x });
		}
		for (const i of pinyin_k_l) {
			kl.push({ i, pinyin: i });
		}
		let exactMatch: {
			i: string;
			restK: string;
			l: ZiIndAndKey[];
			matchMore: boolean;
		} | null = null;
		for (const { i, pinyin } of kl) {
			if (k.startsWith(i)) {
				const pinyin_variants = generate_fuzzy_pinyin(pinyin, op?.fuzzy);

				let ni = i;
				const next = k.at(i.length);
				if (next === split_key) {
					ni = i + split_key;
				}

				const ll = pinyin_variants.map((py) => ({
					ind: py,
					key: ni,
					preeditShow: py,
				}));
				const restK = k.slice(ni.length);
				exactMatch = {
					i,
					restK,
					l: ll,
					matchMore: ["a", "e", "o", "m", "n"].includes(i),
				};
				break;
			}
		}

		if (
			!op?.shuangpin &&
			op?.typoCorrection !== false &&
			(!exactMatch || k.at(exactMatch.i.length) !== split_key)
		) {
			const typoOp =
				typeof op?.typoCorrection === "object"
					? op.typoCorrection
					: undefined;
			const typoMatch = tryMatchTypo(
				k,
				exactMatch ? exactMatch.i.length : 0,
				exactMatch ? exactMatch.restK : k,
				typoOp,
			);
			if (typoMatch) {
				let ni = typoMatch.consumed;
				if (k.at(ni.length) === split_key) {
					ni += split_key;
				}
				const seen = new Set<string>();
				const ll: ZiIndAndKey[] = [];
				for (const target of typoMatch.pinyins) {
					for (const py of generate_fuzzy_pinyin(target, op?.fuzzy)) {
						if (seen.has(py)) continue;
						seen.add(py);
						ll.push({
							ind: py,
							key: ni,
							preeditShow: py,
						});
					}
				}
				return { restK: k.slice(ni.length), l: ll, matchMore: false };
			}
		}

		if (exactMatch) {
			return {
				restK: exactMatch.restK,
				l: exactMatch.l,
				matchMore: exactMatch.matchMore,
			};
		}
		return { restK: k, l: [], matchMore: true };
	}

	let _count = 0;
	while (k.length > 0) {
		_count++;
		if (_count > keys.length * 2) {
			console.error("keys_to_pinyin possible infinite loop:", {
				keys,
				op,
				l,
				k,
			});
			break;
		}

		if (k.startsWith(split_key)) {
			l.push([{ ind: "*", key: split_key, preeditShow: "*" }]);
			k = k.slice(1);
		}
		const { restK: nk, l: ll, matchMore } = tryMatch(k);

		if (matchMore) {
			ll.push(...key_to_pinyin_part(k, shuangpinMap));
		}
		k = k === nk ? k.slice(1) : nk;
		if (ll.length) l.push(ll);
	}
	return l;
}
