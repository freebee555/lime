import { button, ele, input, p, textarea, view } from "dkh-ui";
import { lime } from "./lime_api.ts";
import { nav } from "./nav.ts";

const limeInstance = new lime();

nav.addInto();

ele("h1").add("LIME 上下文管理").addInto();
p(`当前会话：${limeInstance.getSessionId()}`).addInto();

const actionRow = view("x").addInto();

button("获取上下文")
	.on("click", async () => {
		const data = await limeInstance.userData();
		console.log(data);
		contextView.clear();
		contextView.add(data.context.map((i) => i.t).join(""));
	})
	.addInto(actionRow);

button("清空上下文")
	.on("click", async () => {
		const res = await limeInstance.resetContext();
		contextView.clear();
		statusMsg.clear().add(res.message);
	})
	.addInto(actionRow);

const statusMsg = p("").addInto();
const contextView = view().style({ maxHeight: "50vh" }).addInto();

ele("h2").add("跨设备共享高频词 / 用户词").addInto();
const wordRow = view("x").addInto();
const userWordInput = input().attr({ placeholder: "输入专有词（2-8字）" }).addInto(wordRow);
button("添加（全设备共享）")
	.on("click", async () => {
		const word = userWordInput.gv.trim();
		if (!word) return;
		const res = await limeInstance.addUserWord(word);
		userWordInput.sv("");
		statusMsg
			.clear()
			.add(res.added ? `已添加共享词：${res.word}` : `添加失败：${res.word}`);
		await refreshVocab();
	})
	.addInto(wordRow);

button("刷新高频词")
	.on("click", async () => {
		await refreshVocab();
	})
	.addInto(wordRow);

const vocabListView = view().style({ maxHeight: "40vh", overflow: "auto" }).addInto();

async function refreshVocab() {
	const data = await limeInstance.listVocab(500);
	vocabListView.clear();
	if (data.words.length === 0) {
		vocabListView.add(p("暂无高频词记录"));
		return;
	}
	for (const item of data.words) {
		const row = view("x").addInto(vocabListView);
		row.add(
			p(
				`${item.word}（${item.pinyins.join(" ")}）× ${item.count} [${item.pinned ? "固定" : "自动"}]`,
			),
		);
		button("删除")
			.on("click", async () => {
				await limeInstance.deleteVocabWord(item.word);
				await refreshVocab();
			})
			.addInto(row);
	}
}

void refreshVocab();

ele("h2").add("学习文本").addInto();

const lt = textarea().addInto();

button("学习")
	.on("click", async () => {
		await limeInstance.pushText(lt.gv);
		lt.clear();
		statusMsg.clear().add("文本已提交学习");
	})
	.addInto();

export {};
