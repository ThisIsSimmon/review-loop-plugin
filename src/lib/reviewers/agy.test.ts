import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessResult } from '../process';
import type { ReviewerOutput } from '../review-result';
import {
	buildAgyArgs,
	buildAgySettings,
	expandHome,
	judgeAgyRun,
	parseAgyStream,
	prepareSandboxAccess,
} from './agy';

const output: ReviewerOutput = {
	verdict: 'approve',
	summary: '問題なし',
	findings: [],
	tests_run: [],
	unverified: [],
};

const event = (value: unknown) => JSON.stringify(value);
const commandStep = (command: string) =>
	event({
		event: 'step_update',
		step_update: {
			state: 'DONE',
			tool_name: 'run_command',
			tool_info: { parameters: { CommandLine: command } },
		},
	});
const resultEvent = (result: Record<string, unknown>) =>
	event({ event: 'result', result });

const processResult = (
	stdout: string,
	overrides: Partial<ProcessResult> = {},
): ProcessResult => ({
	exitCode: 0,
	timedOut: false,
	stdout,
	stderr: '',
	...overrides,
});

describe('buildAgyArgs', () => {
	test('サンドボックス・stream-json・スキーマ・打ち切りを固定し、モデルと effort は指定時だけ付け、最後を -p にする', () => {
		expect(
			buildAgyArgs({
				model: null,
				effort: null,
				schemaPath: '/s.json',
				timeoutMinutes: 30,
				settingsPath: null,
			}),
		).toEqual([
			'--sandbox',
			'--disable-slash-commands',
			'--output-format',
			'stream-json',
			'--json-schema',
			'/s.json',
			'--print-timeout',
			'30m',
			'-p',
		]);
		expect(
			buildAgyArgs({
				model: 'gemini-4-neon-high',
				effort: 'max',
				schemaPath: '/s.json',
				timeoutMinutes: 5,
				settingsPath: '/run/1.agy.agy-settings.json',
			}).slice(-7),
		).toEqual([
			'--model',
			'gemini-4-neon-high',
			'--effort',
			'max',
			'--settings',
			'/run/1.agy.agy-settings.json',
			'-p',
		]);
	});
});

describe('expandHome', () => {
	test('~ と ~/ だけをホームに置き換える', () => {
		expect(expandHome('~', '/h')).toBe('/h');
		expect(expandHome('~/.local/bin', '/h')).toBe('/h/.local/bin');
		expect(expandHome('/opt/x', '/h')).toBe('/opt/x');
		expect(expandHome('~other/x', '/h')).toBe('~other/x');
	});
});

describe('prepareSandboxAccess', () => {
	let base: string;
	beforeEach(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'agy-access-')));
	});
	afterEach(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test('readPaths は元の書き方と実体の両方を許可し、linkPaths はコピーに置いて実体を許可する。無い場所と、スナップショットにある場所は飛ばす', async () => {
		const home = join(base, 'home');
		const repo = join(base, 'repo');
		const copy = join(base, 'copy');
		await mkdir(join(home, 'tools'), { recursive: true });
		await symlink(join(home, 'tools'), join(home, 'tools-link'));
		await mkdir(join(repo, 'node_modules', 'pkg'), { recursive: true });
		await mkdir(join(repo, 'node_modules', '.cache', 'tsc'), { recursive: true });
		await mkdir(join(repo, 'packages', 'a', 'node_modules'), { recursive: true });
		await mkdir(join(repo, 'vendor'), { recursive: true });
		await writeFile(join(repo, '.env.test'), 'X=1\n');
		await mkdir(join(copy, 'vendor'), { recursive: true });

		const access = await prepareSandboxAccess({
			copyDir: copy,
			repoRoot: repo,
			readPaths: ['~/tools-link', '~/missing'],
			linkPaths: [
				'node_modules',
				'packages/a/node_modules',
				'.env.test',
				'vendor',
				'nothing',
			],
			home,
		});

		expect(access.rules).toEqual([
			`read_file(${home}/tools-link)`,
			`read_file(${home}/tools)`,
			`read_file(${repo}/node_modules)`,
			`read_file(${repo}/packages/a/node_modules)`,
			`read_file(${repo}/.env.test)`,
		]);
		expect(access.notes).toEqual([
			'agy.readPaths の ~/missing が無いので、許可していません',
			'agy.linkPaths の vendor はレビュー対象のスナップショットにあるので、リンクを置いていません',
			'agy.linkPaths の nothing がリポジトリに無いので、リンクを置いていません',
		]);
		// ディレクトリは本物のディレクトリにして中身をリンクし、.cache はリンクしない（コピーの中で書ける）
		expect((await lstat(join(copy, 'node_modules'))).isDirectory()).toBe(true);
		expect(await readlink(join(copy, 'node_modules', 'pkg'))).toBe(
			join(repo, 'node_modules', 'pkg'),
		);
		expect(await readdir(join(copy, 'node_modules'))).toEqual(['pkg']);
		await mkdir(join(copy, 'node_modules', '.cache', 'tsc'), { recursive: true });
		await expect(readdir(join(repo, 'node_modules', '.cache', 'tsc'))).resolves.toEqual([]);
		expect(await readdir(join(copy, 'packages', 'a', 'node_modules'))).toEqual([]);
		expect(await readlink(join(copy, '.env.test'))).toBe(join(repo, '.env.test'));
	});

	test('コピーが alternates で読むオブジェクトの置き場所（入れ子も）は、設定に関わらず許可する', async () => {
		const copy = join(base, 'copy');
		const upstream = join(base, 'upstream', 'objects');
		const origin = join(base, 'origin', '.git', 'objects');
		await mkdir(join(upstream, 'info'), { recursive: true });
		await mkdir(join(origin, 'info'), { recursive: true });
		await mkdir(join(copy, '.git', 'objects', 'info'), { recursive: true });
		await writeFile(join(copy, '.git', 'objects', 'info', 'alternates'), `${origin}\n`);
		// 相対パスは objects ディレクトリからの相対
		await writeFile(join(origin, 'info', 'alternates'), '# comment\n../../../upstream/objects\n');

		const access = await prepareSandboxAccess({
			copyDir: copy,
			repoRoot: join(base, 'origin'),
			readPaths: [],
			linkPaths: [],
			home: base,
		});
		expect(access.rules).toEqual([`read_file(${origin})`, `read_file(${upstream})`]);
		expect(access.notes).toEqual([]);
	});
});

describe('buildAgySettings', () => {
	test('利用者の permissions（deny・ask を含む）を引き継ぎ、allow にルールを足す', () => {
		expect(
			buildAgySettings(
				{
					model: 'x',
					permissions: {
						allow: ['command(bun lint)'],
						deny: ['read_file(/secret)'],
					},
				},
				['read_file(/tools)'],
			),
		).toEqual({
			permissions: {
				allow: ['command(bun lint)', 'read_file(/tools)'],
				deny: ['read_file(/secret)'],
			},
		});
		expect(buildAgySettings(null, ['read_file(/tools)'])).toEqual({
			permissions: { allow: ['read_file(/tools)'] },
		});
	});
});

describe('parseAgyStream', () => {
	test('最後の result と、実行したコマンドを取り出す。JSON でない行は飛ばす', () => {
		const stream = [
			event({ event: 'init' }),
			'not json',
			commandStep('git diff HEAD abc'),
			resultEvent({ status: 'SUCCESS', structured_output: output }),
			'',
		].join('\n');
		expect(parseAgyStream(stream)).toEqual({
			result: { status: 'SUCCESS', structured_output: output },
			commands: ['git diff HEAD abc'],
		});
		expect(parseAgyStream('').result).toBeNull();
	});
});

describe('judgeAgyRun', () => {
	test('構造化された最終応答があれば成功にし、実行したコマンドをログに残す', () => {
		const judged = judgeAgyRun(
			processResult(
				[
					commandStep('git diff --stat HEAD abc'),
					resultEvent({ status: 'SUCCESS', structured_output: output }),
				].join('\n'),
			),
			30,
		);
		expect(judged.outcome).toEqual({ ok: true, output });
		expect(judged.notes).toEqual([
			'実行したコマンド: git diff --stat HEAD abc',
		]);
	});

	test('操作が拒否されて途中で終わると、exit 0・SUCCESS でも失敗にする', () => {
		const judged = judgeAgyRun(
			processResult(
				resultEvent({
					status: 'SUCCESS',
					response: '',
					denied_actions: [{ action: 'command', display_name: 'Bash' }],
				}),
			),
			30,
		);
		expect(judged.outcome).toEqual({
			ok: false,
			message: expect.stringContaining('許可されていない操作（Bash）'),
		});
		expect(judged.notes).toContain('拒否された操作: Bash');
		// 最終応答があっても、途中で打ち切られた不完全なレビューかもしれないので失敗にする
		expect(
			judgeAgyRun(
				processResult(
					resultEvent({
						status: 'SUCCESS',
						structured_output: output,
						denied_actions: [{ action: 'write_file', display_name: 'Edit' }],
					}),
				),
				30,
			).outcome,
		).toEqual({ ok: false, message: expect.stringContaining('（Edit）') });
	});

	test.each([
		['打ち切り（agy の print-timeout）', processResult('', { exitCode: 3 }), '30 分で打ち切りました'],
		['打ち切り（script の猶予切れ）', processResult('', { exitCode: null, timedOut: true }), '30 分で打ち切りました'],
		['終了コード', processResult('', { exitCode: 1 }), 'agy が失敗しました（exit 1）'],
		['結果なし', processResult(event({ event: 'init' })), 'result イベント'],
		[
			'status が SUCCESS 以外',
			processResult(resultEvent({ status: 'ERROR', error: 'authentication required' })),
			'status ERROR: authentication required',
		],
		[
			'途中で終わった',
			processResult(
				resultEvent({ status: 'SUCCESS', finished_reason: 'interrupted', structured_output: output }),
			),
			'interrupted',
		],
		['構造化された応答なし', processResult(resultEvent({ status: 'SUCCESS', response: 'x' })), 'structured_output'],
		[
			'形式の不正',
			processResult(resultEvent({ status: 'SUCCESS', structured_output: { verdict: 'ok' } })),
			'最終応答の形式が不正です',
		],
	] as const)('%s は失敗にする', (_, run, message) => {
		expect(judgeAgyRun(run, 30).outcome).toEqual({
			ok: false,
			message: expect.stringContaining(message),
		});
	});
});
