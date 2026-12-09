import { expect, test } from "vitest";
import { keys_to_pinyin } from "../../src/engine/key_map/pinyin/keys_to_pinyin.ts";

const noFuzzy = { fuzzy: {} };

function indsOf(keys: string, op?: Parameters<typeof keys_to_pinyin>[1]) {
	return keys_to_pinyin(keys, op ?? noFuzzy).map((slot) =>
		slot.map((item) => item.ind),
	);
}

test("常见相邻字母倒序自动纠错且保留原输入 key 长度", () => {
	expect(keys_to_pinyin("gogn", noFuzzy)).toEqual([
		[{ ind: "gong", key: "gogn", preeditShow: "gong" }],
	]);
	expect(indsOf("gognzuo")).toEqual([["gong"], ["zuo"]]);
	expect(indsOf("zhognwen")).toEqual([["zhong"], ["wen"]]);
	expect(indsOf("shagnban")).toEqual([["shang"], ["ban"]]);
	expect(indsOf("shegn")).toEqual([["sheng"]]);
	expect(indsOf("mignbai")).toEqual([["ming"], ["bai"]]);
	expect(indsOf("haunying")).toEqual([["huan"], ["ying"]]);
	expect(indsOf("xainzai")).toEqual([["xian"], ["zai"]]);
	expect(indsOf("xaioxue")).toEqual([["xiao"], ["xue"]]);
	expect(indsOf("taiojian")).toEqual([["tiao"], ["jian"]]);
	expect(indsOf("taio")).toEqual([["tiao"]]);
	expect(indsOf("nihoa")).toEqual([["ni"], ["hao"]]);
	expect(indsOf("zhnegque")).toEqual([["zheng"], ["que"]]);
	expect(indsOf("hzongguo")).toEqual([["zhong"], ["guo"]]);
	expect(indsOf("gognzhogn")).toEqual([["gong"], ["zhong"]]);
});

test("误触重复字母自动折叠纠错", () => {
	expect(keys_to_pinyin("zhoongwen", noFuzzy)).toEqual([
		[{ ind: "zhong", key: "zhoong", preeditShow: "zhong" }],
		[{ ind: "wen", key: "wen", preeditShow: "wen" }],
	]);
	expect(keys_to_pinyin("zhonggguo", noFuzzy)).toEqual([
		[{ ind: "zhong", key: "zhongg", preeditShow: "zhong" }],
		[{ ind: "guo", key: "guo", preeditShow: "guo" }],
	]);
	expect(keys_to_pinyin("niihao", noFuzzy)).toEqual([
		[{ ind: "ni", key: "nii", preeditShow: "ni" }],
		[{ ind: "hao", key: "hao", preeditShow: "hao" }],
	]);
});

test("纠错后总消费键数等于原始输入长度，支持关闭并与模糊音兼容", () => {
	const parsed = keys_to_pinyin("gognzuo");
	const totalKeyLen = parsed.reduce((sum, slot) => sum + slot[0].key.length, 0);
	expect(totalKeyLen).toBe("gognzuo".length);
	expect(parsed[0][0].ind).toBe("gong");
	expect(parsed[1].map((item) => item.ind)).toContain("zuo");

	expect(indsOf("gogn", { ...noFuzzy, typoCorrection: false })).not.toContainEqual([
		"gong",
	]);
});

test("不误伤正常拼音、多音节切分、未打完前缀和双拼", () => {
	expect(indsOf("nihao")).toEqual([["ni"], ["hao"]]);
	expect(indsOf("zhongguo")).toEqual([["zhong"], ["guo"]]);
	expect(indsOf("cehua")).toEqual([["ce"], ["hua"]]);
	expect(indsOf("ceh").slice(0, 1)).toEqual([["ce"]]);
	expect(indsOf("tainan")).toEqual([["tai"], ["nan"]]);
	expect(indsOf("tain").slice(0, 1)).toEqual([["tai"]]);
	expect(indsOf("zihao")).toEqual([["zi"], ["hao"]]);
	expect(indsOf("sihai")).toEqual([["si"], ["hai"]]);
	expect(indsOf("shanghai")).toEqual([["shang"], ["hai"]]);
	expect(indsOf("anna")).toEqual([["an"], ["na"]]);
	expect(indsOf("bina")).toEqual(
		indsOf("bina", { ...noFuzzy, typoCorrection: false }),
	);
	expect(indsOf("shuo")).toEqual([["shuo"]]);
	expect(indsOf("shou")).toEqual([["shou"]]);
	// 打到 zhongg（准备继续打 zhongguo）时保留 zhong + g 前缀
	expect(indsOf("zhongg")[0]).toEqual(["zhong"]);
	expect(indsOf("zhongg")[1]).toContain("guo");
	// 双拼不受影响
	expect(indsOf("xxxx", { shuangpin: "自然码" })).toEqual([
		["xie"],
		["xie"],
	]);
});
