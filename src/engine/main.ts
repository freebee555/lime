import type { LlamaContext, LlamaModel, Token } from "node-llama-cpp";
import type {
	Candidate,
	Result,
	UserData as ApiUserData,
} from "../shared/api.ts";
import {
	type AlgorithmFactory,
	type AlgorithmId,
	type CandidateAlgorithm,
	createAlgorithm,
} from "./algorithms/index.ts";
import type { ZiIndL } from "./key_map/zi_ind.ts";
import {
	createContextForModel,
	loadLlamaModel,
	loadModel,
	type LoadModelOptions,
	resolveModelPath,
} from "./core/llama.ts";
import { LlmSession } from "./core/session.ts";
import {
	loadOrBuildTokenIndexBase,
	TokenIndexBase,
	TokenIndex,
	type ZiIndDefinition,
} from "./core/token_index.ts";

export type { Candidate, Result };
export type UserData = ApiUserData<Token>;
export type { LoadModelOptions, LoadedModel } from "./core/llama.ts";
export {
	createContextForModel,
	loadLlamaModel,
	loadModel,
} from "./core/llama.ts";
export { Lock, deBounce } from "./core/llama.ts";
export type {
	AlgorithmFactory,
	AlgorithmId,
	CandidateAlgorithm,
} from "./algorithms/index.ts";
export { algorithmFactories, createAlgorithm } from "./algorithms/index.ts";
export {
	loadOrBuildTokenIndexBase,
	TokenIndexBase,
	TokenIndex,
} from "./core/token_index.ts";

export type AfterReSortFunc = (candidates: Candidate[]) => Candidate[];

export interface IMERunner {
	single_ci(
		input: ZiIndL,
		options?: { isStale?: () => boolean },
	): Promise<Result>;
	commit(
		text: string,
		update?: boolean,
		newT?: boolean,
	): Promise<string | undefined>;
	reset_context(): Promise<void>;
	restoreContextText?(text: string): Promise<void>;
	dispose?(): Promise<void>;
	getEvalResult(): Promise<Map<number, number> | undefined>;
	getUserData(): UserData;
	loadUserData(data: UserData): void;
	addUserWord(word: string): boolean;
	checkAddUserWord(word: string): Promise<boolean>;
}

export type InitLIMEOptions = LoadModelOptions & {
	ziInd: ZiIndDefinition;
	omitContext?: boolean;
	afterReSort?: AfterReSortFunc[];
	algorithm?: AlgorithmId | AlgorithmFactory | CandidateAlgorithm;
	preContext?: string;
	/** 已构建的基础索引，多个算法可共享。 */
	tokenIndex?: TokenIndexBase;
	commitTopK?: number;
	parallelSequences?: number;
	cacheDir?: string;
	useTokenIndexCache?: boolean;
};

export type IMEOptions = Omit<
	InitLIMEOptions,
	| "modelPath"
	| "contextSize"
	| "sequences"
	| "gpu"
	| "cacheDir"
	| "useTokenIndexCache"
> & {
	model: LlamaModel;
	context: LlamaContext;
	ownsContext?: boolean;
};

/**
 * 输入法门面：组合共享会话、token 索引和某个候选算法。
 * 服务器只依赖这个门面，不关心具体算法。
 */
export class IME implements IMERunner {
	readonly model: LlamaModel;
	readonly context: LlamaContext;
	readonly session: LlmSession;
	readonly index: TokenIndex;
	readonly algorithm: CandidateAlgorithm;

	private afterReSort: AfterReSortFunc[];

	constructor({
		model,
		context,
		ziInd,
		omitContext,
		afterReSort,
		algorithm,
		preContext,
		tokenIndex,
		commitTopK,
		parallelSequences,
		ownsContext,
	}: IMEOptions) {
		this.model = model;
		this.context = context;
		this.index = new TokenIndex(model, tokenIndex ?? ziInd);
		this.session = new LlmSession({
			model,
			context,
			tokenIndex: this.index,
			omitContext,
			preContext,
			commitTopK,
			parallelSequences,
			ownsContext,
		});
		this.algorithm = createAlgorithm(algorithm);
		this.afterReSort = afterReSort ?? [];

		console.log(`使用算法 ${this.algorithm.id}（${this.algorithm.label}）`);
	}

	init_ctx = async () => {
		await this.session.init_ctx();
	};

	single_ci = async (
		pinyin_input: ZiIndL,
		options?: { isStale?: () => boolean },
	): Promise<Result> => {
		const result = await this.algorithm.candidates(pinyin_input, {
			session: this.session,
			index: this.index,
			isStale: options?.isStale,
		});
		let tc = result.candidates;
		for (const f of this.afterReSort) {
			tc = f(tc);
		}
		return { candidates: tc };
	};

	commit = async (text: string, update = false, newT = true) => {
		this.algorithm.onCommit?.(text, update, newT);
		return this.session.commit(text, update, newT);
	};

	reset_context = async () => {
		this.algorithm.reset?.();
		this.index.clearUserWords();
		await this.session.reset_context();
	};

	restoreContextText = async (text: string) => {
		this.algorithm.reset?.();
		await this.session.restoreContextText(text);
	};

	dispose = async () => {
		this.algorithm.reset?.();
		await this.session.dispose();
	};

	getEvalResult = async () => {
		return await this.session.getEvalResult();
	};

	addUserWord = (word: string): boolean => {
		const token_id = this.index.addUserWord(word);
		if (token_id === undefined) return false;
		this.session.setProbability(token_id, 0);
		return true;
	};

	checkAddUserWord = async (word: string): Promise<boolean> => {
		return this.index.checkAddUserWord(word);
	};

	getUserData = (): UserData => {
		return {
			words: Object.fromEntries(this.index.userWords),
			context: this.session.contextTokens.map((t) => ({
				t: this.model.detokenize([t]) || "",
				token: t,
			})),
		} as UserData;
	};

	loadUserData = (data: UserData) => {
		if (this.index.userWords.size > 0) {
			console.log("已存在用户数据");
			return;
		}
		this.index.loadUserWords(data.words as Record<number, Token[]>);
		for (const token_id of this.index.userTokenIds) {
			this.session.setProbability(token_id, 0);
		}
	};
}

/** 兼容旧入口。 */
export type LIME = IME;
export const LIME = IME;

function parseEnvInt(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveRunnerRuntimeOptions(op: InitLIMEOptions) {
	const parallelSequences =
		op.parallelSequences ??
		parseEnvInt(process.env.LIME_PARALLEL_SEQUENCES) ??
		1;
	const commitTopK =
		op.commitTopK ?? parseEnvInt(process.env.LIME_COMMIT_TOPK);
	const sequences = Math.max(op.sequences ?? 1, parallelSequences);
	return { parallelSequences, commitTopK, sequences };
}

export async function initLIME(op: InitLIMEOptions): Promise<IME> {
	const { parallelSequences, commitTopK, sequences } =
		resolveRunnerRuntimeOptions(op);
	const resolvedModelPath = resolveModelPath(op.modelPath);
	const { model, context } = await loadModel({
		...op,
		modelPath: resolvedModelPath,
		sequences,
	});
	const tokenIndex =
		op.tokenIndex ??
		(op.useTokenIndexCache !== false
			? loadOrBuildTokenIndexBase(model, op.ziInd, {
					modelPath: resolvedModelPath,
					cacheDir: op.cacheDir,
				})
			: undefined);
	const lime = new IME({
		model,
		context,
		ziInd: op.ziInd,
		omitContext: op.omitContext,
		afterReSort: op.afterReSort,
		algorithm: op.algorithm,
		preContext: op.preContext,
		tokenIndex,
		commitTopK,
		parallelSequences,
		ownsContext: true,
	});
	await lime.init_ctx();
	return lime;
}

export type SharedEngine = {
	model: LlamaModel;
	tokenIndex: TokenIndexBase;
	createRunner: (overrides?: Partial<InitLIMEOptions>) => Promise<IME>;
	dispose: () => Promise<void>;
};

/**
 * 加载一次模型和拼音索引，按需创建共享同一权重和索引的独立上下文会话。
 */
export async function createSharedEngine(
	op: InitLIMEOptions,
): Promise<SharedEngine> {
	const resolvedModelPath = resolveModelPath(op.modelPath);
	const { model } = await loadLlamaModel({
		modelPath: resolvedModelPath,
		gpu: op.gpu,
	});
	const tokenIndex =
		op.tokenIndex ??
		(op.useTokenIndexCache !== false
			? loadOrBuildTokenIndexBase(model, op.ziInd, {
					modelPath: resolvedModelPath,
					cacheDir: op.cacheDir,
				})
			: new TokenIndexBase(model, op.ziInd));
	console.log("加载完成");

	const createRunner = async (overrides: Partial<InitLIMEOptions> = {}) => {
		const merged = { ...op, ...overrides };
		const { parallelSequences, commitTopK, sequences } =
			resolveRunnerRuntimeOptions(merged);
		const context = await createContextForModel(model, {
			contextSize: merged.contextSize,
			sequences,
		});
		const lime = new IME({
			model,
			context,
			ziInd: merged.ziInd,
			omitContext: merged.omitContext,
			afterReSort: merged.afterReSort,
			algorithm: merged.algorithm,
			preContext: merged.preContext,
			tokenIndex,
			commitTopK,
			parallelSequences,
			ownsContext: true,
		});
		await lime.init_ctx();
		return lime;
	};

	return {
		model,
		tokenIndex,
		createRunner,
		dispose: async () => {
			if (!model.disposed) {
				await model.dispose();
			}
		},
	};
}
