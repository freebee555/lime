import type { InputLog, Result, UserData } from "../../src/shared/api.ts";

export class lime {
	constructor() {
		const p = this.getPassword();
		if (!p) {
			alert("请在 URL 中通过参数 passwd 指定访问密码，例如 ?passwd=你的密码");
		}
	}
	getSessionId(): string {
		return new URLSearchParams(location.search).get("session") || "default";
	}
	private getPassword(): string {
		return new URLSearchParams(location.search).get("passwd") || "";
	}
	private getHeader() {
		const headers = new Headers({
			"Content-Type": "application/json",
			Authorization: `Bearer ${this.getPassword()}`,
		});
		const sessionId = new URLSearchParams(location.search).get("session");
		if (sessionId) {
			headers.set("X-Lime-Session-Id", sessionId);
		}
		return headers;
	}
	private getServerUrl(): string {
		const baseUrl = new URL(
			new URLSearchParams(location.search).get("server") || location.origin,
		);
		baseUrl.pathname = "/api";
		return baseUrl.toString();
	}
	async candidates(keys: string) {
		const data = fetch(`${this.getServerUrl()}/candidates`, {
			method: "POST",
			headers: this.getHeader(),
			body: JSON.stringify({ keys: keys }),
		});
		const res = await (await data).json();
		return res as Result;
	}
	async commit(word: string, newT: boolean) {
		await fetch(`${this.getServerUrl()}/commit`, {
			method: "POST",
			headers: this.getHeader(),
			body: JSON.stringify({ text: word, new: newT }),
		});
	}
	async userData() {
		const data = await fetch(`${this.getServerUrl()}/userdata`, {
			method: "GET",
			headers: this.getHeader(),
		});
		const res = await data.json();
		return res as UserData;
	}
	async inputlog() {
		const data = await fetch(`${this.getServerUrl()}/inputlog`, {
			method: "GET",
			headers: this.getHeader(),
		});
		const res = await data.json();
		return res as InputLog;
	}
	async pushText(text: string) {
		await fetch(`${this.getServerUrl()}/learntext`, {
			method: "POST",
			headers: this.getHeader(),
			body: text,
		});
	}
	async resetContext() {
		const data = await fetch(`${this.getServerUrl()}/reset`, {
			method: "POST",
			headers: this.getHeader(),
		});
		return (await data.json()) as { message: string; sessionId: string };
	}
	async addUserWord(word: string) {
		const data = await fetch(`${this.getServerUrl()}/userword`, {
			method: "POST",
			headers: this.getHeader(),
			body: JSON.stringify({ word }),
		});
		return (await data.json()) as {
			added: boolean;
			word: string;
			sessionId: string;
		};
	}
	async sessions() {
		const data = await fetch(`${this.getServerUrl()}/sessions`, {
			method: "GET",
			headers: this.getHeader(),
		});
		return (await data.json()) as {
			sessions: Array<{
				id: string;
				ziCount: number;
				contextLength: number;
				userWordsCount: number;
				lastUsedAt: number;
			}>;
		};
	}
	async listVocab(limit = 100) {
		const data = await fetch(`${this.getServerUrl()}/vocab?limit=${limit}`, {
			method: "GET",
			headers: this.getHeader(),
		});
		return (await data.json()) as {
			words: Array<{
				word: string;
				pinyins: string[];
				count: number;
				pinned: boolean;
				lastUsedAt: number;
			}>;
		};
	}
	async deleteVocabWord(word: string) {
		const data = await fetch(`${this.getServerUrl()}/vocab/delete`, {
			method: "POST",
			headers: this.getHeader(),
			body: JSON.stringify({ word }),
		});
		return (await data.json()) as { deleted: boolean; word: string };
	}
}
