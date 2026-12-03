/**
 * agy（Antigravity CLI）のレビュアー。改造していない CLI をヘッドレス（`agy -p`）で呼ぶ
 * （Antigravity の規約が別のハーネスからの呼び出しとして認めている形。認証情報を直接使わない）。
 *
 * agy には Codex の `-s read-only` に当たるモードが無い（plan モードは計画の前置きだけを返して止まり、
 * 許可していないコマンドを 1 回でも試すとレビューがそこで終わる。2026-12-03 実測）。そこで、
 * スナップショットを展開した使い捨てのクローン（review-copy.ts）で動かし、利用者の作業ツリー・ブランチ・stash・設定に
 * 書き込めないようにする。`--sandbox` でコマンドの届く範囲も絞る。
 *
 * サンドボックスは許可していない場所を隠すので、そのままではホームの下（mise など）にある node や bun を起動できず、
 * コピーに無い依存（node_modules）も使えない。設定の agy.readPaths を読み取り専用で見せ、agy.linkPaths は
 * 元のリポジトリの同じ場所へのリンクをコピーに置いて読み取り専用で見せる（ディレクトリは中身を 1 つずつリンクし、`.cache` は
 * コピーの中に作らせる）。コピーが alternates で読む元の .git/objects も読み取り専用で見せる（`--settings` で `read_file(...)` の許可ルールを渡す。
 * 利用者自身の agy の許可ルールは引き継ぐ）。2026-12-03 実測で、これでこのリポジトリの `bun test` が agy の中で通った。
 *
 * 失敗の判定は終了コードだけに頼らない。操作が拒否されて途中で終わっても、終了コード 0・status SUCCESS で
 * 空の応答を返すことがあるので、`--output-format stream-json` の結果行を読み、構造化された最終応答
 * （`structured_output`）が無いか、拒否された操作があれば（途中で打ち切られた不完全なレビューかもしれない）失敗にする。agy には `--ephemeral` に当たるものが無く、
 * レビューのたびに agy の会話履歴が 1 件ずつ残る。
 */
import { lstat, mkdir, readdir, realpath, stat, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import * as v from 'valibot';
import { readTextIfExists, writeJson } from '../fs';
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
	/** `--settings` に渡す設定ファイル。null なら付けない */
	settingsPath: string | null;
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
	...(input.settingsPath === null ? [] : ['--settings', input.settingsPath]),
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

/** `~` と `~/...` を home に置き換える */
export const expandHome = (path: string, home: string): string =>
	path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path;

const realpathOrNull = (path: string): Promise<string | null> =>
	realpath(path).catch(() => null);

const exists = (path: string): Promise<boolean> =>
	lstat(path).then(
		() => true,
		() => false,
	);

/** リンクで置かず、コピーの中に空で作る（書き込める）キャッシュの置き場所。tsc などが node_modules/.cache に書く */
const WRITABLE_ENTRIES = new Set(['.cache']);

/**
 * source を target に置く。ディレクトリなら target を本物のディレクトリにして中身を 1 つずつリンクし、
 * WRITABLE_ENTRIES はリンクしない（コピーの中に作られ、書き込める）。ファイルならそのままリンクする。
 * ディレクトリごとリンクすると、`node_modules/.cache` への書き込み（tsc の型検査のキャッシュなど）が EPERM で落ちる（2026-12-03 実測）
 */
const linkInto = async (source: string, target: string): Promise<void> => {
	await mkdir(dirname(target), { recursive: true });
	if (!(await stat(source)).isDirectory()) {
		await symlink(source, target);
		return;
	}
	await mkdir(target);
	for (const name of await readdir(source)) {
		if (WRITABLE_ENTRIES.has(name)) continue;
		await symlink(join(source, name), join(target, name));
	}
};

/**
 * コピーが alternates で読む、元のリポジトリのオブジェクトの置き場所（実体のパス。入れ子の alternates もたどる）。
 * サンドボックスがこれを隠すと、コピーの中の `git diff` や `git status` が `fatal: bad object HEAD` で落ちる（2026-12-03 実測）
 */
export const findAlternateObjectDirs = async (
	objectsDir: string,
	seen: Set<string> = new Set(),
): Promise<string[]> => {
	const text = await readTextIfExists(join(objectsDir, 'info', 'alternates')).catch(
		() => null,
	);
	if (text === null) return [];
	const found: string[] = [];
	for (const line of text.split('\n')) {
		const entry = line.trim();
		if (entry === '' || entry.startsWith('#')) continue;
		const real = await realpathOrNull(
			isAbsolute(entry) ? entry : resolve(objectsDir, entry),
		);
		if (real === null || seen.has(real)) continue;
		seen.add(real);
		found.push(real, ...(await findAlternateObjectDirs(real, seen)));
	}
	return found;
};

export type SandboxAccess = {
	/** `read_file(...)` の許可ルール */
	rules: string[];
	/** ログに添える補足（飛ばした場所など） */
	notes: string[];
};

/**
 * readPaths と linkPaths から、サンドボックスに見せる場所の許可ルールを作り、linkPaths のリンクをコピーに置く。
 * コピーが読む元のリポジトリのオブジェクト（.git/objects）は、設定に関わらず読み取りを許可する（依頼文の `git diff HEAD <ツリー>` を通すため）。
 * サンドボックスはリンクをたどった先の実体で判定するので、実体のパスを許可する（agy 自身のファイル操作用に、元の書き方のパスも足す）。
 * 無い場所は飛ばして補足に書く（チームの人によってツールの置き場所が違っても、レビューは止めない）。
 */
export const prepareSandboxAccess = async (input: {
	copyDir: string;
	repoRoot: string;
	readPaths: readonly string[];
	linkPaths: readonly string[];
	home: string;
}): Promise<SandboxAccess> => {
	const rules = new Set<string>();
	const notes: string[] = [];
	const allow = (...paths: string[]) => {
		for (const path of paths) rules.add(`read_file(${path})`);
	};
	for (const raw of input.readPaths) {
		const path = expandHome(raw, input.home);
		const real = await realpathOrNull(path);
		if (real === null) {
			notes.push(`agy.readPaths の ${raw} が無いので、許可していません`);
			continue;
		}
		allow(path, real);
	}
	for (const path of input.linkPaths) {
		const source = join(input.repoRoot, path);
		const real = await realpathOrNull(source);
		if (real === null) {
			notes.push(`agy.linkPaths の ${path} がリポジトリに無いので、リンクを置いていません`);
			continue;
		}
		const target = join(input.copyDir, path);
		if (await exists(target)) {
			notes.push(
				`agy.linkPaths の ${path} はレビュー対象のスナップショットにあるので、リンクを置いていません`,
			);
			continue;
		}
		await linkInto(real, target);
		allow(real);
	}
	for (const dir of await findAlternateObjectDirs(join(input.copyDir, '.git', 'objects'))) {
		allow(dir);
	}
	return { rules: [...rules], notes };
};

/** 利用者の agy の設定ファイル（許可ルールを引き継ぐため） */
const userAgySettingsPath = (home: string): string =>
	join(home, '.gemini', 'antigravity-cli', 'settings.json');

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `--settings` に渡す設定。利用者の設定の `permissions`（deny や ask を含む）に、allow のルールを足したもの。
 * `--settings` が利用者の permissions を置き換えても、利用者の deny が外れないようにする
 */
export const buildAgySettings = (
	userSettings: unknown,
	rules: readonly string[],
): { permissions: Record<string, unknown> } => {
	const permissions =
		isRecord(userSettings) && isRecord(userSettings.permissions)
			? userSettings.permissions
			: {};
	const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
	return { permissions: { ...permissions, allow: [...allow, ...rules] } };
};

const readUserAgySettings = async (home: string): Promise<unknown> => {
	const text = await readTextIfExists(userAgySettingsPath(home)).catch(() => null);
	if (text === null) return {};
	try {
		return JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch {
		return {};
	}
};

export const agyReviewer: Reviewer = {
	id: 'agy',
	run: async (invocation) => {
		const settingsPath = `${invocation.filePrefix}.agy-settings.json`;
		const describe = (args: readonly string[]) =>
			`agy ${args.join(' ')} "$(cat ${invocation.promptDisplayPath})"`;
		const argsFor = (withSettings: boolean) =>
			buildAgyArgs({
				model: invocation.model,
				effort: invocation.effort,
				schemaPath: invocation.schemaPath,
				timeoutMinutes: invocation.timeoutMinutes,
				settingsPath: withSettings ? settingsPath : null,
			});
		const notStarted = (message: string, notes: string[] = []): ReviewerAttempt => ({
			commandLine: describe(argsFor(false)),
			process: null,
			notes,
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
			const home = homedir();
			let access: SandboxAccess;
			try {
				access = await prepareSandboxAccess({
					copyDir: copy.dir,
					repoRoot: invocation.repoRoot,
					readPaths: invocation.sandbox.readPaths,
					linkPaths: invocation.sandbox.linkPaths,
					home,
				});
				if (access.rules.length > 0) {
					await writeJson(
						settingsPath,
						buildAgySettings(await readUserAgySettings(home), access.rules),
					);
				}
			} catch (error) {
				return notStarted(
					`agy のサンドボックスに見せる場所を用意できません: ${errorMessage(error)}`,
				);
			}
			const args = argsFor(access.rules.length > 0);
			const accessNotes = [
				...(access.rules.length === 0
					? []
					: [`サンドボックスに読み取り専用で見せる場所: ${access.rules.join(' ')}`]),
				...access.notes,
			];
			let run: ProcessResult;
			try {
				run = await runProcess('agy', [...args, invocation.prompt], {
					cwd: copy.dir,
					env: withoutGitLocalEnv(process.env),
					timeoutMs: invocation.timeoutMinutes * 60_000 + KILL_GRACE_MS,
					onSpawn: invocation.onSpawn,
				});
			} catch (error) {
				return notStarted(
					`agy を起動できません: ${errorMessage(error)}`,
					accessNotes,
				);
			}
			const judged = judgeAgyRun(run, invocation.timeoutMinutes);
			return {
				commandLine: `(cd ${copy.dir}) ${describe(args)}`,
				process: run,
				notes: [...accessNotes, ...judged.notes],
				outcome: judged.outcome,
			};
		} finally {
			await copy.remove();
		}
	},
};
