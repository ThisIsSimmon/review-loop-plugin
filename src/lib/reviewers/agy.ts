/**
 * agy（Antigravity CLI）のレビュアー。改造していない CLI をヘッドレス（`agy -p`）で呼ぶ
 * （Antigravity の規約が別のハーネスからの呼び出しとして認めている形。認証情報を直接使わない）。
 *
 * agy には Codex の `-s read-only` に当たるモードが無い（plan モードは計画の前置きだけを返して止まり、
 * 許可していないコマンドを 1 回でも試すとレビューがそこで終わる。2026-12-03 実測）。そこで、
 * スナップショットを展開した使い捨てのクローン（review-copy.ts）で動かし、利用者の作業ツリー・ブランチ・stash・設定に
 * 書き込めないようにする。`--sandbox` でコマンドの届く範囲も絞る。
 *
 * 失敗の判定は終了コードだけに頼らない。操作が拒否されて途中で終わっても、終了コード 0・status SUCCESS で
 * 空の応答を返すことがあるので、`--output-format stream-json` の結果行を読み、構造化された最終応答
 * （`structured_output`）が無いか、拒否された操作があれば（途中で打ち切られた不完全なレビューかもしれない）失敗にする。agy には `--ephemeral` に当たるものが無く、
 * レビューのたびに agy の会話履歴が 1 件ずつ残る。
 */
import * as v from 'valibot';
import { withoutGitLocalEnv } from '../git';
import { type ProcessResult, runProcess } from '../process';
import { createReviewCopy, type ReviewCopy } from '../review-copy';
import { ReviewerOutputSchema } from '../review-result';
import { errorMessage, formatIssues } from '../util';
import type { Reviewer, ReviewerAttempt } from './types';

export type AgyArgsInput = {
	model: string | null;
	effort: string | null;
	schemaPath: string;
	timeoutMinutes: number;
};

/** 依頼文は最後の `-p` の値として渡す（`-p` の直後に別のフラグを置くと、それを依頼文と取り違える） */
export const buildAgyArgs = (input: AgyArgsInput): string[] => [
	'--sandbox',
	'--disable-slash-commands',
	'--output-format',
	'stream-json',
	'--json-schema',
	input.schemaPath,
	'--print-timeout',
	`${input.timeoutMinutes}m`,
	...(input.model === null ? [] : ['--model', input.model]),
	...(input.effort === null ? [] : ['--effort', input.effort]),
	'-p',
];

/** agy が `--print-timeout` で自分から終わるのを待つ猶予。過ぎたら止める */
const KILL_GRACE_MS = 60_000;

/** print-timeout で打ち切られたときの終了コード */
const PRINT_TIMEOUT_EXIT_CODE = 3;

const AgyResultSchema = v.object({
	status: v.string(),
	response: v.optional(v.string()),
	error: v.optional(v.string()),
	finished_reason: v.optional(v.string()),
	structured_output: v.optional(v.unknown()),
	denied_actions: v.optional(
		v.array(
			v.object({
				action: v.optional(v.string()),
				display_name: v.optional(v.string()),
			}),
		),
	),
});
export type AgyResult = v.InferOutput<typeof AgyResultSchema>;

export type AgyStream = {
	/** 最後の result イベント。無ければ null */
	result: AgyResult | null;
	/** 実行したコマンド（ログ用） */
	commands: string[];
};

/** `--output-format stream-json` の出力（1 行 1 イベントの NDJSON）から、結果と実行したコマンドを取り出す */
export const parseAgyStream = (stdout: string): AgyStream => {
	let result: AgyResult | null = null;
	const commands: string[] = [];
	for (const line of stdout.split('\n')) {
		if (line.trim() === '') continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof event !== 'object' || event === null) continue;
		const record = event as Record<string, unknown>;
		if (record.event === 'result') {
			const parsed = v.safeParse(AgyResultSchema, record.result);
			if (parsed.success) result = parsed.output;
			continue;
		}
		const step = record.step_update as
			| { state?: unknown; tool_info?: { parameters?: { CommandLine?: unknown } } }
			| undefined;
		const command = step?.tool_info?.parameters?.CommandLine;
		if (step?.state === 'DONE' && typeof command === 'string') {
			commands.push(command);
		}
	}
	return { result, commands };
};

/** 実行結果から、レビューの成否を決める */
export const judgeAgyRun = (
	run: ProcessResult,
	timeoutMinutes: number,
): Pick<ReviewerAttempt, 'notes' | 'outcome'> => {
	const { result, commands } = parseAgyStream(run.stdout);
	const denied = (result?.denied_actions ?? []).map(
		(item) => item.display_name ?? item.action ?? '不明',
	);
	const notes = [
		`実行したコマンド: ${commands.length === 0 ? 'なし' : commands.join(' / ')}`,
		...(denied.length === 0 ? [] : [`拒否された操作: ${denied.join('、')}`]),
	];
	const failed = (message: string) => ({
		notes,
		outcome: { ok: false as const, message },
	});
	if (run.timedOut || run.exitCode === PRINT_TIMEOUT_EXIT_CODE) {
		return failed(`agy のレビューを ${timeoutMinutes} 分で打ち切りました`);
	}
	if (run.exitCode !== 0) {
		return failed(`agy が失敗しました（exit ${run.exitCode}）`);
	}
	if (result === null) {
		return failed('agy の出力に結果（result イベント）がありません');
	}
	if (result.status !== 'SUCCESS' || result.finished_reason !== undefined) {
		return failed(
			`agy が最後まで終わりませんでした（status ${result.status}${result.finished_reason === undefined ? '' : ` / ${result.finished_reason}`}${result.error ? `: ${result.error}` : ''}）`,
		);
	}
	if (denied.length > 0) {
		return failed(
			`agy が許可されていない操作（${denied.join('、')}）を試み、レビューが途中で終わったおそれがあります。同じコマンドで再実行するか、依頼者に報告してください`,
		);
	}
	if (result.structured_output === undefined) {
		return failed(
			'agy の応答に構造化された最終応答（structured_output）がありません',
		);
	}
	const parsed = v.safeParse(ReviewerOutputSchema, result.structured_output);
	if (!parsed.success) {
		return failed(
			`agy の最終応答の形式が不正です: ${formatIssues(parsed.issues)}`,
		);
	}
	return { notes, outcome: { ok: true, output: parsed.output } };
};

export const agyReviewer: Reviewer = {
	id: 'agy',
	run: async (invocation) => {
		const args = buildAgyArgs({
			model: invocation.model,
			effort: invocation.effort,
			schemaPath: invocation.schemaPath,
			timeoutMinutes: invocation.timeoutMinutes,
		});
		const commandLine = `agy ${args.join(' ')} "$(cat ${invocation.promptDisplayPath})"`;
		const notStarted = (message: string): ReviewerAttempt => ({
			commandLine,
			process: null,
			notes: [],
			outcome: { ok: false, message },
		});
		let copy: ReviewCopy;
		try {
			copy = await createReviewCopy(
				invocation.git,
				invocation.repoRoot,
				invocation.tree,
			);
		} catch (error) {
			return notStarted(
				`レビュー用のコピーを作れません: ${errorMessage(error)}`,
			);
		}
		try {
			let run: ProcessResult;
			try {
				run = await runProcess('agy', [...args, invocation.prompt], {
					cwd: copy.dir,
					env: withoutGitLocalEnv(process.env),
					timeoutMs: invocation.timeoutMinutes * 60_000 + KILL_GRACE_MS,
					onSpawn: invocation.onSpawn,
				});
			} catch (error) {
				return notStarted(`agy を起動できません: ${errorMessage(error)}`);
			}
			return {
				commandLine: `(cd ${copy.dir}) ${commandLine}`,
				process: run,
				...judgeAgyRun(run, invocation.timeoutMinutes),
			};
		} finally {
			await copy.remove();
		}
	},
};
