/**
 * ビルド済みの dist/*.mjs を Bun で実行し、一時リポジトリで 1 往復を通す（`bun run build` の後に実行する）。
 * codex は PATH 上の偽物に置き換え、ラウンド 1 は所見 2 件、ラウンド 2 は所見 0 件を返させる。
 * agy も偽物に置き換え、Codex と agy の 2 人でのレビュー（1 人の失敗と、成功した側の使い回し）を通す。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from './lib/process';
import { TEST_GIT_ENV } from './test-support/fixtures';

const DIST = join(import.meta.dir, '..', 'plugins', 'review-loop', 'dist');

const FAKE_CODEX = `#!/bin/sh
# -o の次の引数に最終応答を書く。呼ばれた回数で応答を変える
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
cat > "$FAKE_CODEX_DIR/prompt-$(ls "$FAKE_CODEX_DIR" | grep -c prompt).md"
count=$(ls "$FAKE_CODEX_DIR" | grep -c prompt)
if [ "$count" = "1" ]; then
  cat > "$out" <<'JSON'
{"verdict":"needs_attention","summary":"2 件","findings":[
{"severity":"important","scope":"change","title":"0 で割る","file":"calc.js","line_start":1,"line_end":1,"body":"b が 0 のとき Infinity","recommendation":"0 を拒否する","evidence":"source"},
{"severity":"minor","scope":"pre_existing","title":"README が古い","file":"README.md","line_start":1,"line_end":1,"body":"説明が古い","recommendation":"","evidence":"source"}
],"tests_run":[],"unverified":[]}
JSON
else
  echo '{"verdict":"approve","summary":"修正を確認","findings":[],"tests_run":[],"unverified":[]}' > "$out"
fi
`;

// 最後の引数（-p の値）が依頼文。1 回目は操作を拒否されて途中で終わった形、2 回目以降は所見 1 件を返す。
// 動いた場所を記録し、その場所のファイルを書き換える（利用者の作業ツリーに届かないことを確かめる）
const FAKE_AGY = `#!/bin/sh
for arg in "$@"; do last="$arg"; done
n=$(ls "$FAKE_AGY_DIR" | grep -c prompt)
printf '%s' "$last" > "$FAKE_AGY_DIR/prompt-$n.md"
pwd > "$FAKE_AGY_DIR/cwd-$n.txt"
echo 'by agy' > calc.js
if [ "$n" = "0" ]; then
  echo '{"event":"result","result":{"status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"Bash"}]}}'
  exit 0
fi
cat <<'JSON'
{"event":"step_update","step_update":{"state":"DONE","tool_info":{"parameters":{"CommandLine":"git diff HEAD x"}}}}
{"event":"result","result":{"status":"SUCCESS","structured_output":{"verdict":"needs_attention","summary":"1 件","findings":[{"severity":"critical","scope":"change","title":"b が 0 のとき","file":"calc.js","line_start":1,"line_end":1,"body":"Infinity になる","recommendation":"検査する","evidence":"source"}],"tests_run":[],"unverified":[]}}}
JSON
`;

describe('dist の Codex と agy の 2 人でのレビュー（Bun で実行）', () => {
	let base: string;
	let repo: string;
	let codexDir: string;
	let agyDir: string;
	let env: NodeJS.ProcessEnv;

	const bun = async (name: string, args: string[] = []) => {
		const result = await runProcess('bun', [join(DIST, `${name}.mjs`), ...args], {
			cwd: repo,
			env,
		});
		return { ...result, output: `${result.stdout}${result.stderr}` };
	};
	const git = (args: string[]) => runProcess('git', args, { cwd: repo, env });

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), 'review-loop-e2e-agy-'));
		repo = join(base, 'repo');
		const fakeBin = join(base, 'bin');
		codexDir = join(base, 'codex-calls');
		agyDir = join(base, 'agy-calls');
		for (const dir of [repo, fakeBin, codexDir, agyDir]) await mkdir(dir);
		await writeFile(join(fakeBin, 'codex'), FAKE_CODEX);
		await writeFile(join(fakeBin, 'agy'), FAKE_AGY);
		await chmod(join(fakeBin, 'codex'), 0o755);
		await chmod(join(fakeBin, 'agy'), 0o755);
		env = {
			...process.env,
			...TEST_GIT_ENV,
			PATH: `${fakeBin}:${process.env.PATH}`,
			FAKE_CODEX_DIR: codexDir,
			FAKE_AGY_DIR: agyDir,
			CLAUDE_CODE_SESSION_ID: 'session-e2e-agy',
		};
		await git(['init', '-q', '-b', 'main']);
		await mkdir(join(repo, '.claude'));
		await writeFile(
			join(repo, '.claude', 'review-loop.json'),
			JSON.stringify({ reviewers: ['codex', 'agy'], agy: { model: 'gemini-x' } }),
		);
		await writeFile(join(repo, 'README.md'), '# calc\n');
		await git(['add', '-A']);
		await git(['commit', '-q', '-m', 'init']);
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test('1 人が失敗したら review_failed にし、再実行では成功した側を使い回して失敗した側だけを動かす', async () => {
		const started = await bun('start-run', ['--task', '割り算を足す']);
		expect(started.exitCode).toBe(0);
		expect(started.output).toContain(
			'- レビュアー: Codex（モデル 既定 / effort 既定）、agy（モデル gemini-x / effort 既定）',
		);
		const runId = /Run (\d{4}-\d{2}-\d{2}\.\d{6})/.exec(started.output)?.[1];
		if (!runId) throw new Error(started.output);
		await writeFile(join(repo, 'calc.js'), 'export const div = (a, b) => a / b;\n');
		await writeFile(
			join(repo, '.tmp', 'review-loop', runId, '1.request.md'),
			'# レビュー依頼: 割り算\n',
		);
		const statusBefore = (await git(['status', '--short'])).stdout;

		const failed = await bun('request-review');
		expect(failed.exitCode).toBe(1);
		expect(failed.output).toContain('agy: agy が許可されていない操作（Bash）を試み');
		expect(failed.output).toContain(`.tmp/review-loop/${runId}/1.agy.log`);
		const state = JSON.parse(
			await readFile(join(repo, '.tmp', 'review-loop', runId, 'state.json'), 'utf8'),
		);
		expect(state.phase).toBe('review_failed');
		expect(state.reviewPids).toEqual({});

		const retried = await bun('request-review');
		expect(retried.exitCode).toBe(0);
		expect(retried.output).toContain('Codex（モデル 既定 / effort 既定）: 前回の成功した結果を使い回す');
		expect(retried.output).toContain('#### R1-1 [important] 0 で割る（Codex）');
		expect(retried.output).toContain('#### R1-3 [critical] b が 0 のとき（agy）');
		expect(retried.output).toContain('- 同じ箇所: R1-3（agy）');
		// Codex は 1 回だけ、agy は 2 回呼ばれ、同じ依頼文を受け取る
		expect((await readdir(codexDir)).filter((name) => name.startsWith('prompt'))).toHaveLength(1);
		expect(await readFile(join(agyDir, 'prompt-1.md'), 'utf8')).toBe(
			await readFile(join(codexDir, 'prompt-0.md'), 'utf8'),
		);
		// agy は使い捨てのコピーで動き、そこでの書き換えは利用者の作業ツリーに届かない
		const agyCwd = (await readFile(join(agyDir, 'cwd-1.txt'), 'utf8')).trim();
		expect(agyCwd).not.toBe(repo);
		expect(await readFile(join(repo, 'calc.js'), 'utf8')).toBe(
			'export const div = (a, b) => a / b;\n',
		);
		expect((await git(['status', '--short'])).stdout).toBe(statusBefore);
		expect((await git(['worktree', 'list'])).stdout.trim().split('\n')).toHaveLength(1);
		const log = await readFile(join(repo, '.tmp', 'review-loop', runId, '1.agy.log'), 'utf8');
		expect(log).toContain('実行したコマンド: git diff HEAD x');
		expect(log).toContain('--model gemini-x');
	}, 30_000);
});

describe('dist の 1 往復（Bun で実行）', () => {
	let repo: string;
	let fakeBin: string;
	let fakeCodexDir: string;
	let env: NodeJS.ProcessEnv;

	const bun = async (name: string, args: string[] = [], input?: string) => {
		const result = await runProcess(
			'bun',
			[join(DIST, `${name}.mjs`), ...args],
			{ cwd: repo, env, input },
		);
		return { ...result, output: `${result.stdout}${result.stderr}` };
	};
	const git = (args: string[]) => runProcess('git', args, { cwd: repo, env });
	const runFile = (runId: string, name: string) =>
		join(repo, '.tmp', 'review-loop', runId, name);

	beforeAll(async () => {
		await access(join(DIST, 'start-run.mjs'));
		const base = await mkdtemp(join(tmpdir(), 'review-loop-e2e-'));
		repo = join(base, 'repo');
		fakeBin = join(base, 'bin');
		fakeCodexDir = join(base, 'codex-calls');
		await mkdir(repo);
		await mkdir(fakeBin);
		await mkdir(fakeCodexDir);
		await writeFile(join(fakeBin, 'codex'), FAKE_CODEX);
		await chmod(join(fakeBin, 'codex'), 0o755);
		env = {
			...process.env,
			...TEST_GIT_ENV,
			PATH: `${fakeBin}:${process.env.PATH}`,
			FAKE_CODEX_DIR: fakeCodexDir,
			CLAUDE_CODE_SESSION_ID: 'session-e2e',
		};
		await git(['init', '-q', '-b', 'main']);
		await writeFile(join(repo, 'README.md'), '# calc\n');
		await writeFile(join(repo, 'AGENTS.md'), '# 規約\n');
		await git(['add', '-A']);
		await git(['commit', '-q', '-m', 'init']);
	});

	afterAll(async () => {
		await rm(join(repo, '..'), { recursive: true, force: true });
	});

	test('開始 → レビュー → 対応表 → 修正 → 再レビュー → 確認待ち → コミット', async () => {
		const started = await bun('start-run', ['--task', '割り算を足す']);
		expect(started.exitCode).toBe(0);
		const runId = /Run (\d{4}-\d{2}-\d{2}\.\d{6})/.exec(started.output)?.[1];
		if (!runId) throw new Error(started.output);
		expect(started.output).toContain(`bun ${DIST}/request-review.mjs --run`);
		// 進行中の Run があるうちは二重に始めない
		expect((await bun('start-run', ['--task', 'x'])).exitCode).toBe(1);

		await writeFile(
			join(repo, 'calc.js'),
			'export const div = (a, b) => a / b;\n',
		);
		const guardInput = JSON.stringify({ session_id: 'session-e2e', cwd: repo });
		const guard = await bun('stop-guard', [], guardInput);
		expect(guard.exitCode).toBe(0);
		expect(JSON.parse(guard.stdout).decision).toBe('block');
		// 別セッションの Run は縛らない
		const other = await bun(
			'stop-guard',
			[],
			JSON.stringify({ session_id: 'session-other', cwd: repo }),
		);
		expect(other.stdout).toBe('');

		await writeFile(runFile(runId, '1.request.md'), '# レビュー依頼: 割り算\n');
		const review1 = await bun('request-review');
		expect(review1.exitCode).toBe(0);
		expect(review1.output).toContain('#### R1-1 [important] 0 で割る');
		const prompt1 = await readFile(join(fakeCodexDir, 'prompt-0.md'), 'utf8');
		expect(prompt1).toContain('# Perform Code Review');
		expect(prompt1).toContain('`AGENTS.md`');
		// 作業用ファイルはスナップショットに入らない
		expect(prompt1).not.toContain('.tmp/review-loop/.gitignore');
		expect((await git(['status', '--short'])).stdout).not.toContain('.tmp');

		await writeFile(
			runFile(runId, '1.dispositions.json'),
			JSON.stringify({
				round: 1,
				items: [
					{ id: 'R1-1', disposition: 'addressed', note: '' },
					{ id: 'R1-2', disposition: 'out_of_scope', note: 'OOS-1' },
				],
			}),
		);
		// 記録先が無ければ雛形を作り、行を追記するよう求める
		const firstRecord = await bun('record-dispositions');
		expect(firstRecord.exitCode).toBe(1);
		expect(firstRecord.output).toContain('雛形から docs/out-of-scope-todo.md');
		const todoPath = join(repo, 'docs', 'out-of-scope-todo.md');
		await writeFile(
			todoPath,
			`${await readFile(todoPath, 'utf8')}| OOS-1 | 2026-10-20 | review-loop ${runId} R1-2 | README.md:1 | 古い | 変更前から | 未着手 |\n`,
		);
		const recorded = await bun('record-dispositions');
		expect(recorded.exitCode).toBe(0);
		expect(recorded.output).toContain('次の工程: addressed の所見を修正し');

		await writeFile(
			join(repo, 'calc.js'),
			"export const div = (a, b) => {\n\tif (b === 0) throw new Error('0');\n\treturn a / b;\n};\n",
		);
		const review2 = await bun('request-review');
		expect(review2.exitCode).toBe(0);
		const prompt2 = await readFile(join(fakeCodexDir, 'prompt-1.md'), 'utf8');
		expect(prompt2).toContain(
			'- R1-1 [important] 0 で割る（calc.js:1-1 / Codex の所見）→ 対応（修正）',
		);
		expect((await bun('record-dispositions', ['--none'])).exitCode).toBe(0);

		// 状態ファイルの工程に応じて、まだ止めさせない
		expect(JSON.parse((await bun('stop-guard', [], guardInput)).stdout).reason).toContain(
			'commit-message.txt',
		);
		await writeFile(
			runFile(runId, 'commit-message.txt'),
			'feat: 割り算を足す\n\n0 での割り算は例外にする。\n',
		);
		const finished = await bun('finish-run');
		expect(finished.exitCode).toBe(0);
		expect(finished.output).toContain('コミットの確認待ちにしました');
		expect((await bun('stop-guard', [], guardInput)).stdout).toBe('');

		const committed = await bun('finish-run', ['--commit']);
		expect(committed.exitCode).toBe(0);
		expect((await git(['log', '-1', '--format=%s'])).stdout.trim()).toBe(
			'feat: 割り算を足す',
		);
		expect(
			(await git(['show', '--name-only', '--format=', 'HEAD'])).stdout
				.trim()
				.split('\n')
				.sort(),
		).toEqual(['calc.js', 'docs/out-of-scope-todo.md']);
		expect((await git(['status', '--short'])).stdout).toBe('');

		const cleaned = await bun('cleanup-run-files', ['--run', runId]);
		expect(cleaned.exitCode).toBe(0);
		await expect(access(runFile(runId, 'state.json'))).rejects.toThrow();
	}, 30_000);

	test('git リポジトリの外では、stop-guard は何もせず、他のコマンドは理由を出して失敗する', async () => {
		const outside = await mkdtemp(join(tmpdir(), 'review-loop-outside-'));
		try {
			const guard = await runProcess(
				'bun',
				[join(DIST, 'stop-guard.mjs')],
				{ cwd: outside, env, input: JSON.stringify({ cwd: outside }) },
			);
			expect(guard).toMatchObject({ exitCode: 0, stdout: '' });
			const start = await runProcess(
				'bun',
				[join(DIST, 'start-run.mjs'), '--task', 'x'],
				{ cwd: outside, env },
			);
			expect(start.exitCode).toBe(1);
			expect(start.stderr).toContain('git リポジトリの中で実行してください');
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe('dist の doctor（Bun で実行）', () => {
	let base: string;
	let repo: string;
	let env: NodeJS.ProcessEnv;

	const doctor = (
		args: string[] = [],
		cwd = repo,
		extraEnv: Record<string, string> = {},
	) =>
		runProcess('bun', [join(DIST, 'doctor.mjs'), ...args], {
			cwd,
			env: { ...env, ...extraEnv },
		});
	const writeRepoFile = async (path: string, text: string) => {
		await mkdir(join(repo, path, '..'), { recursive: true });
		await writeFile(join(repo, path), text);
	};

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), 'review-loop-doctor-'));
		repo = join(base, 'repo');
		const fakeBin = join(base, 'bin');
		await mkdir(repo);
		await mkdir(fakeBin);
		// doctor が呼ぶのは --version と login status だけ。FAKE_CODEX_BROKEN で --version を失敗させる
		await writeFile(
			join(fakeBin, 'codex'),
			[
				'#!/bin/sh',
				'if [ "$1" = "--version" ]; then',
				'  if [ -n "$FAKE_CODEX_BROKEN" ]; then echo "dyld: broken" >&2; exit 134; fi',
				'  echo "codex-cli 9.9.9"',
				'else echo "Logged in"; fi',
				'',
			].join('\n'),
		);
		await chmod(join(fakeBin, 'codex'), 0o755);
		env = {
			...process.env,
			...TEST_GIT_ENV,
			PATH: `${fakeBin}:${process.env.PATH}`,
			// 開発機の ~/.claude/settings.json の allow に左右されないようにする
			CLAUDE_CONFIG_DIR: join(base, 'claude-config'),
		};
		const git = (args: string[]) => runProcess('git', args, { cwd: repo, env });
		await git(['init', '-q', '-b', 'main']);
		await writeFile(join(repo, 'README.md'), '# doctor\n');
		await git(['add', '-A']);
		await git(['commit', '-q', '-m', 'init']);
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test('allow が無ければ注意、足せば OK になり、どちらも終了コード 0', async () => {
		const before = await doctor();
		expect(before.exitCode).toBe(0);
		expect(before.stdout).toContain('[OK]   Codex CLI: codex-cli 9.9.9');
		expect(before.stdout).toContain('[注意] 権限の allow');

		await writeRepoFile(
			'.claude/settings.local.json',
			JSON.stringify({ permissions: { allow: [`Bash(bun ${DIST}/*)`] } }),
		);
		const after = await doctor();
		expect(after.exitCode).toBe(0);
		expect(after.stdout).toContain(`[OK]   権限の allow: Bash(bun ${DIST}/*)`);
		expect(after.stdout).toContain('結果: NG 0 件 / 注意 0 件');
	});

	test('allow があっても、読めない設定ファイルがあれば注意にして直し方を示す', async () => {
		await writeRepoFile('.claude/settings.json', '{"permissions": {"allow": [],}}');
		const result = await doctor();
		expect(result.stdout).toContain('[注意] 権限の allow: Bash(bun ');
		// git が返すルートは macOS では /private/var/... になるので、末尾だけ比べる
		expect(result.stdout).toMatch(
			/→ JSON の書き間違い（末尾のカンマ・引用符の閉じ忘れなど）を直す: \S*\/repo\/\.claude\/settings\.json\n/,
		);
		await rm(join(repo, '.claude', 'settings.json'));
	});

	test('codex --version が失敗したら NG にし、ログインは確かめない', async () => {
		const result = await doctor([], repo, { FAKE_CODEX_BROKEN: '1' });
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain(
			'[NG]   Codex CLI: codex --version が失敗しました（exit 134）: dyld: broken',
		);
		expect(result.stdout).toContain('→ codex を入れ直すか更新する');
		expect(result.stdout).not.toContain('Codex のログイン');
	});

	test('--run-commands で lint とテストを実行し、失敗したら NG で終了コード 1', async () => {
		await writeRepoFile(
			'.claude/review-loop.json',
			JSON.stringify({ lintCommand: 'echo lint-ng; exit 2', testCommand: 'true' }),
		);
		const listed = await doctor();
		expect(listed.exitCode).toBe(0);
		expect(listed.stdout).toContain('実行はしていません');

		const ran = await doctor(['--run-commands']);
		expect(ran.exitCode).toBe(1);
		expect(ran.stdout).toContain('[NG]   lint: echo lint-ng; exit 2（exit 2）');
		expect(ran.stdout).toContain('    lint-ng');
		expect(ran.stdout).toContain('[OK]   テスト: true（成功）');
	});

	test('設定ファイルが不正なら NG にし、lint とテストは確かめない', async () => {
		await writeRepoFile('.claude/review-loop.json', '{"maxRound": 3}');
		const result = await doctor();
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain('[NG]   設定: .claude/review-loop.json の形式が不正です');
		expect(result.stdout).not.toContain('lint:');
	});

	test('git リポジトリの外では NG にして、リポジトリの項目は飛ばす', async () => {
		const result = await doctor([], base);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain('[NG]   git: git リポジトリの外です');
		expect(result.stdout).not.toContain('残っている Run');
	});
});
