import type {
	ControlledEvaluateInputItem,
	LlamaContext,
	LlamaContextSequence,
	LlamaModel,
	Token,
} from "node-llama-cpp";
import { deBounce, Lock } from "./llama.ts";
import type { TokenIndex } from "./token_index.ts";
import type { ExToken } from "./types.ts";

export type LlmSessionOptions = {
	model: LlamaModel;
	context: LlamaContext;
	tokenIndex: TokenIndex;
	omitContext?: boolean;
	preContext?: string;
	commitTopK?: number;
	parallelSequences?: number;
	ownsContext?: boolean;
};

function buildGenerateNext(topK?: number) {
	if (topK === undefined) {
		return {
			probabilities: true,
		};
	}
	if (Number.isFinite(topK)) {
		return {
			probabilities: true,
			options: {
				temperature: 1,
				topK,
			},
		};
	}
	return {
		probabilities: true,
		options: {
			topK: Infinity,
		},
	};
}

/**
 * 一个算法实例独占的模型会话：上下文、评估、裁剪和最近一次概率。
 * 多个算法共享 model，但各自使用独立的 LlmSession。
 */
export class LlmSession {
	readonly model: LlamaModel;
	readonly context: LlamaContext;
	readonly sequence: LlamaContextSequence;
	private readonly workerSequences: LlamaContextSequence[] = [];
	private readonly tokenIndex: TokenIndex;
	private readonly ownsContext: boolean;
	private readonly commitTopK?: number;

	last_context_data = { context: "" };
	private last_result: Map<ExToken, number> | undefined;
	private lastCommitOffset = 0;
	private contextVersion = 0;

	private readonly pre_context: string;
	private readonly modelEvalLock = new Lock();

	/** 运行时触发 */
	private max_count: number;
	/** 空闲时触发，大任务，所以提前打算，触发值小一点 */
	private smallerMaxCount: number;
	private rm_count: number;
	private readonly omitContext: deBounce;

	constructor({
		model,
		context,
		tokenIndex,
		omitContext,
		preContext,
		commitTopK,
		parallelSequences = 1,
		ownsContext = false,
	}: LlmSessionOptions) {
		this.model = model;
		this.context = context;
		this.sequence = context.getSequence();
		const targetWorkers = Math.max(0, parallelSequences - 1);
		while (
			this.workerSequences.length < targetWorkers &&
			context.sequencesLeft > 0
		) {
			this.workerSequences.push(context.getSequence());
		}
		this.tokenIndex = tokenIndex;
		this.commitTopK = commitTopK;
		this.ownsContext = ownsContext;

		this.max_count = context.contextSize - 64;
		this.smallerMaxCount =
			this.max_count - Math.min(512, Math.floor(this.max_count * 0.1));
		this.rm_count = Math.min(
			this.smallerMaxCount - 64,
			Math.floor(this.smallerMaxCount * 0.2),
		);

		this.pre_context = preContext ?? "下面的内容主题多样";

		this.omitContext = new deBounce(1000 * 10, async () => {
			const { release } = await this.modelEvalLock.lock();
			try {
				await this.tryOmitContext();
			} catch (error) {
				console.error("优化上下文失败:", error);
			} finally {
				release();
			}
		});
		if (!omitContext) this.omitContext.cancel();
	}

	private get allSequences(): LlamaContextSequence[] {
		return [this.sequence, ...this.workerSequences];
	}

	get parallelCount(): number {
		return 1 + this.workerSequences.length;
	}

	private maskUserTokens(probs: Map<ExToken, number> | undefined) {
		if (!probs) return;
		for (const i of this.tokenIndex.userTokenIds) {
			probs.set(i, 0);
		}
	}

	private async eraseSequencesFrom(
		sequences: LlamaContextSequence[],
		start: number,
	) {
		const tasks: Promise<void>[] = [];
		for (const seq of sequences) {
			if (seq.contextTokens.length > start) {
				tasks.push(
					seq.eraseContextTokenRanges([
						{
							start,
							end: seq.contextTokens.length,
						},
					]),
				);
			}
		}
		if (tasks.length > 0) {
			await Promise.all(tasks);
		}
	}

	private async syncWorkerSequencesFromTokens(tokens: Token[]) {
		if (this.workerSequences.length === 0) return;
		await Promise.all(
			this.workerSequences.map(async (seq) => {
				await seq.clearHistory();
				if (tokens.length > 0) {
					await seq.evaluateWithoutGeneratingNewTokens(tokens);
				}
			}),
		);
	}

	get lastResult(): Map<ExToken, number> | undefined {
		return this.last_result;
	}

	get committedLength(): number {
		return this.lastCommitOffset;
	}

	/** 上下文变化计数，供算法缓存失效使用。 */
	get version(): number {
		return this.contextVersion;
	}

	get contextTokens(): Token[] {
		return this.sequence.contextTokens;
	}

	setProbability(token: ExToken, value: number) {
		this.last_result?.set(token, value);
	}

	/** 等待正在进行的 commit / 上下文优化评估结束。 */
	async awaitReady() {
		await this.modelEvalLock.acquire();
	}

	/** 需要独占模型评估时使用；普通候选生成不必持有整段锁。 */
	async exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const { release } = await this.modelEvalLock.lock();
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private tryOmitContext = async () => {
		if (this.sequence.contextTokens.length <= this.smallerMaxCount) {
			return;
		}
		const oldTokenLen = this.sequence.contextTokens.length;

		// 输入分词可能有些情况不是像分词器那样的切分，会影响模型性能，这里重编码分词
		const oldTokens = this.sequence.contextTokens.slice();
		const oldText = this.model.detokenize(oldTokens);
		const newTokens = this.model
			.tokenizer(oldText)
			.slice(-Math.max(this.smallerMaxCount - this.rm_count, 1));

		await this.sequence.clearHistory();
		const [res] = await Promise.all([
			this.sequence.controlledEvaluate([
				...newTokens.slice(0, -1),
				[
					// biome-ignore lint/style/noNonNullAssertion: none
					newTokens.at(-1)!,
					{
						generateNext: buildGenerateNext(this.commitTopK ?? Infinity),
					},
				],
			]),
			this.syncWorkerSequencesFromTokens(newTokens),
		]);
		this.last_result = res.at(-1)?.next.probabilities;
		this.maskUserTokens(this.last_result);
		this.lastCommitOffset = this.sequence.contextTokens.length;
		this.contextVersion++;
		console.log(
			`已优化上下文 ${oldTokenLen}->${this.sequence.contextTokens.length}`,
		);
	};

	// 快速从最新删除上下文，保证后面操作不爆
	async fastTryOmitContext(buffer = 64) {
		const maxCount = this.max_count - Math.max(buffer, 64);

		if (this.sequence.contextTokens.length <= maxCount) {
			return;
		}
		await this.eraseSequencesFrom(this.allSequences, maxCount);
		this.lastCommitOffset = this.sequence.contextTokens.length;
		this.contextVersion++;
	}

	commit = async (text: string, update = false, newT = true) => {
		let new_text = "";
		let nt = newT;

		if (update) {
			if (text.startsWith(this.last_context_data.context)) {
				new_text = text.slice(this.last_context_data.context.length);
				this.last_context_data.context = text;
			} else {
				new_text = text;
				nt = true;
			}
		}
		if (nt) {
			this.last_context_data.context = "";
			if (update === false) {
				new_text = text;
			}
		}
		if (!new_text) return;

		// todo shift context

		const to_run = this.model.tokenizer(new_text);
		if (to_run.length === 0) return;

		const pre = to_run.slice(0, -1);
		const last = to_run[to_run.length - 1];
		const { release } = await this.modelEvalLock.lock();
		// 强制commit耗时的部分为异步执行，避免请求阻塞
		(async () => {
			try {
				await this.fastTryOmitContext(pre.length + 1);
				// todo 根据缓存判断，比如长句实际上已经近似提交了
				await this.eraseSequencesFrom(this.allSequences, this.lastCommitOffset);
				const [res] = await Promise.all([
					this.sequence.controlledEvaluate([
						...pre,
						[
							last,
							{
								generateNext: buildGenerateNext(this.commitTopK),
							},
						],
					]),
					this.workerSequences.length > 0
						? Promise.all(
								this.workerSequences.map((seq) =>
									seq.evaluateWithoutGeneratingNewTokens(to_run),
								),
							)
						: Promise.resolve(),
				]);
				this.last_result = res.at(-1)?.next.probabilities;
				this.maskUserTokens(this.last_result);
				this.lastCommitOffset = this.sequence.contextTokens.length;
				this.contextVersion++;
			} catch (error) {
				console.error("commit 评估失败:", error);
			} finally {
				release();
			}
		})();

		this.omitContext.reset();

		return new_text;
	};

	reset_context = async () => {
		const { release } = await this.modelEvalLock.lock();
		try {
			this.last_context_data.context = "";
			await Promise.all(this.allSequences.map((seq) => seq.clearHistory()));
			await this.init_ctx();
		} finally {
			release();
		}
	};

	restoreContextText = async (text: string) => {
		const trimmed = text.trim();
		if (!trimmed) {
			await this.reset_context();
			return;
		}
		const { release } = await this.modelEvalLock.lock();
		try {
			this.last_context_data.context = "";
			await Promise.all(this.allSequences.map((seq) => seq.clearHistory()));
			const maxTokens = Math.min(1024, Math.max(this.smallerMaxCount, 1));
			const tokens = this.model
				.tokenizer(`${this.pre_context}${trimmed}`)
				.slice(-maxTokens);
			const last = tokens.at(-1);
			if (last === undefined) {
				await this.init_ctx();
				return;
			}
			const [res] = await Promise.all([
				this.sequence.controlledEvaluate([
					...tokens.slice(0, -1),
					[
						last,
						{
							generateNext: buildGenerateNext(this.commitTopK ?? Infinity),
						},
					],
				]),
				this.syncWorkerSequencesFromTokens(tokens),
			]);
			this.last_result = res.at(-1)?.next.probabilities;
			this.maskUserTokens(this.last_result);
			this.lastCommitOffset = this.sequence.contextTokens.length;
			this.contextVersion++;
		} finally {
			release();
		}
	};

	getEvalResult = async () => {
		await this.modelEvalLock.acquire();
		return this.last_result;
	};

	exTokens = (tokens: ExToken[]) => {
		const tks = tokens.flatMap(
			(i) => this.tokenIndex.expandToken(i) ?? [i as Token],
		);
		return tks;
	};

	detoken = (tokens: ExToken[]) => {
		return this.model.detokenize(this.exTokens(tokens));
	};

	/**
	 * 重新计算“已提交上下文之后”的下一步概率。
	 * 通过临时移除最后一个 token 再带着 generateNext 评估它，拿到对应分布。
	 * 调用前应先把上下文裁剪到 committedLength。
	 */
	async recomputeNextProbabilities(
		topK = Infinity,
	): Promise<Map<ExToken, number>> {
		const tokens = this.sequence.contextTokens;
		const last = tokens.at(-1);
		if (last === undefined) return new Map();

		await this.sequence.eraseContextTokenRanges([
			{
				start: tokens.length - 1,
				end: tokens.length,
			},
		]);
		const res = await this.sequence.controlledEvaluate([
			[
				last,
				{
					generateNext: buildGenerateNext(topK),
				},
			],
		]);
		const r = res[0]?.next.probabilities || new Map<ExToken, number>();
		this.maskUserTokens(r);
		return r;
	}

	/**
	 * 计算一段 token 在已提交上下文下的总 logprob。
	 * 只需要评估前 n-1 个 token，最后一个 token 的概率从前一项的 next 分布里取。
	 * 调用后上下文会停在该序列的倒数第二个 token，调用方需要自行裁剪回 committedLength。
	 */
	async scoreTokenSequence(
		tokens: Token[],
		op?: {
			topK?: number;
			baseProbs?: Map<ExToken, number>;
		},
	): Promise<number> {
		if (tokens.length === 0) return -Infinity;
		const topK = op?.topK ?? Infinity;
		const baseProbs =
			op?.baseProbs ?? (await this.recomputeNextProbabilities(topK));

		let logprob = Math.log((baseProbs.get(tokens[0]) ?? 0) + 1e-12);
		if (tokens.length === 1) return logprob;

		const generateNext = buildGenerateNext(topK);
		const input: ControlledEvaluateInputItem[] = tokens
			.slice(0, -1)
			.map((token) => [
				token,
				{
					generateNext,
				},
			]);
		const outputs = await this.sequence.controlledEvaluate(input);
		for (const [i, output] of outputs.entries()) {
			const nextToken = tokens[i + 1];
			const probability = output?.next.probabilities?.get(nextToken) ?? 0;
			logprob += Math.log(probability + 1e-12);
		}
		return logprob;
	}

	/**
	 * 评估给定 token，并返回下一步的概率分布。
	 * `topK` 不传时使用模型默认值，和现有候选生成保持一致。
	 */
	async evaluateNext(
		tokens: ExToken[],
		op?: { topK?: number },
	): Promise<Map<ExToken, number>> {
		if (tokens.length === 0) return new Map();
		const tks = this.exTokens(tokens);
		const last = tks.at(-1);
		if (last === undefined) return new Map();

		const res = await this.sequence.controlledEvaluate([
			...tks.slice(0, -1),
			[
				last,
				{
					generateNext: buildGenerateNext(op?.topK),
				},
			],
		]);
		const r = res.at(-1)?.next.probabilities || new Map<ExToken, number>();
		this.maskUserTokens(r);
		return r;
	}

	/**
	 * 使用多序列批量并行评估同一个前缀下的多个候选分支 token。
	 * 调用结束后所有序列均还原到 `committedLength`。
	 */
	async evaluateBranchesBatch(
		prefixTokens: Token[],
		branchTokens: Token[],
		op?: { topK?: number },
	): Promise<Array<Map<ExToken, number>>> {
		if (branchTokens.length === 0) return [];
		const generateNext = buildGenerateNext(op?.topK);
		const results: Array<Map<ExToken, number>> = [];
		const batchSize = Math.min(this.parallelCount, branchTokens.length);

		try {
			for (let offset = 0; offset < branchTokens.length; offset += batchSize) {
				const chunk = branchTokens.slice(offset, offset + batchSize);
				const seqs = chunk.map((_, idx) => this.allSequences[idx]);
				await this.eraseSequencesFrom(seqs, this.lastCommitOffset);
				const chunkResults = await Promise.all(
					chunk.map(async (branchToken, idx) => {
						const seq = seqs[idx];
						const res = await seq.controlledEvaluate([
							...prefixTokens,
							[
								branchToken,
								{
									generateNext,
								},
							],
						]);
						const probs =
							res.at(-1)?.next.probabilities || new Map<ExToken, number>();
						this.maskUserTokens(probs);
						return probs;
					}),
				);
				results.push(...chunkResults);
			}
			return results;
		} finally {
			await this.eraseSequencesFrom(this.allSequences, this.lastCommitOffset);
		}
	}

	init_ctx = async () => {
		const prompt = this.pre_context;
		const tokens = this.model.tokenizer(prompt);
		const [pre, last] = [tokens.slice(0, -1), tokens.at(-1)];
		if (last === undefined) {
			throw "初始token不够";
		}
		const [x] = await Promise.all([
			this.sequence.controlledEvaluate([
				...pre,
				[
					last,
					{
						generateNext: buildGenerateNext(this.commitTopK ?? Infinity),
					},
				],
			]),
			this.syncWorkerSequencesFromTokens(tokens),
		]);
		this.last_result = x.at(-1)?.next.probabilities;
		this.maskUserTokens(this.last_result);
		this.lastCommitOffset = this.sequence.contextTokens.length;
		this.contextVersion++;
	};

	resetIdleOmit() {
		this.omitContext.reset();
	}

	async dispose() {
		this.omitContext.cancel();
		for (const seq of this.allSequences) {
			if (!seq.disposed) {
				seq.dispose();
			}
		}
		if (this.ownsContext && !this.context.disposed) {
			await this.context.dispose();
		}
	}
}
