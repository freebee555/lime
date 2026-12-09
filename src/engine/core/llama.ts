import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getLlama,
	type LlamaContext,
	type LlamaModel,
	type LlamaOptions,
} from "node-llama-cpp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type LoadModelOptions = {
	modelPath?: string;
	contextSize?: number;
	sequences?: number;
	gpu?: LlamaOptions["gpu"];
};

export type LoadedModel = {
	model: LlamaModel;
	context: LlamaContext;
	modelPath: string;
};

export const DEFAULT_MODEL_PATH = path.join(
	__dirname,
	"../../../../Qwen3-4B-Base-GGUF/Qwen3-4B-Base.Q8_0.gguf",
);

export function resolveModelPath(modelPath?: string): string {
	return modelPath ?? DEFAULT_MODEL_PATH;
}

export async function createContextForModel(
	model: LlamaModel,
	op?: { contextSize?: number; sequences?: number },
): Promise<LlamaContext> {
	return await model.createContext({
		contextSize: { max: op?.contextSize ?? 4096 },
		sequences: op?.sequences ?? 1,
	});
}

export async function loadLlamaModel(op?: {
	modelPath?: string;
	gpu?: LlamaOptions["gpu"];
}): Promise<{ model: LlamaModel; modelPath: string }> {
	const modelPath = resolveModelPath(op?.modelPath);

	const llama = await getLlama({
		gpu: op?.gpu ?? (process.platform === "darwin" ? "metal" : "auto"),
	});

	console.log("加载模型", modelPath, "GPU:", llama.gpu || "cpu");

	const model = await llama.loadModel({
		modelPath: modelPath,
	});

	return { model, modelPath };
}

export async function loadModel(op?: LoadModelOptions): Promise<LoadedModel> {
	const { model, modelPath } = await loadLlamaModel(op);
	const context = await createContextForModel(model, op);
	console.log("加载完成");

	return { model, context, modelPath };
}

export class Lock {
	private pm: Promise<void> | null = null;

	async acquire() {
		if (this.pm) await this.pm;
	}

	async lock() {
		await this.acquire();
		const p = Promise.withResolvers<void>();
		this.pm = p.promise;

		return {
			release: () => {
				p.resolve();
			},
		};
	}
}

export class deBounce {
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private delay: number;
	private fun = () => {};
	private cancelled = false;
	constructor(delay: number, fun: () => void) {
		this.delay = delay;
		this.fun = fun;
	}

	reset() {
		if (this.timeout) clearTimeout(this.timeout);
		if (this.cancelled) return;
		this.timeout = setTimeout(() => {
			this.fun();
		}, this.delay);
	}

	cancel() {
		if (this.timeout) clearTimeout(this.timeout);
		this.cancelled = true;
	}
}
