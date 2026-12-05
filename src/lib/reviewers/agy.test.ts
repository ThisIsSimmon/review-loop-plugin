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
	mcpRulesOverlap,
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
// 2026-12-05 に agy 1.5.24 が返した、許可の無い MCP のツールを呼んだときのイベントの形
const mcpDeniedStep = (server: string, tool: string) =>
	event({
		event: 'step_update',
		step_update: {
			step_index: 19,
			state: 'ERROR',
			step_type: 'tool',
			tool_name: 'call_mcp_tool',
			tool_info: {
				name: 'call_mcp_tool',
				parameters: { Arguments: { query: 'SELECT 1' }, ServerName: server, ToolName: tool },
				error: {
					type: 'TOOL_ERROR',
					message: `permission check failed for mcp "${server}/${tool}": user denied permission for mcp(${server}/${tool})\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.`,
				},
			},
		},
	});
const mcpDeniedResult = resultEvent({
	status: 'SUCCESS',
	response: '',
	denied_actions: [{ action: 'mcp', display_name: 'McpTool' }],
});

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

	test('MCP の許可ルールだけでも設定を作り、足すルールが無ければ null（--settings を付けない）', () => {
		expect(
			buildAgySettings(
				{ permissions: { ask: ['mcp(supabase/apply_migration)'], deny: ['mcp(fmp/*)'] } },
				['mcp(supabase/*)'],
			),
		).toEqual({
			permissions: {
				allow: ['mcp(supabase/*)'],
				ask: ['mcp(supabase/apply_migration)'],
				deny: ['mcp(fmp/*)'],
			},
		});
		expect(
			buildAgySettings({ permissions: { allow: ['command(bun lint)'] } }, []),
		).toBeNull();
	});
});

describe('mcpRulesOverlap', () => {
	test('同じサーバーの同じツールか、どちらかが * のときに重なる', () => {
		expect(mcpRulesOverlap('mcp(supabase/*)', 'mcp(supabase/execute_sql)')).toBe(true);
		expect(mcpRulesOverlap('mcp(supabase/execute_sql)', 'mcp(supabase/*)')).toBe(true);
		expect(mcpRulesOverlap('mcp(supabase/execute_sql)', 'mcp(supabase/execute_sql)')).toBe(true);
		expect(mcpRulesOverlap('mcp(*)', 'mcp(supabase/execute_sql)')).toBe(true);
		expect(mcpRulesOverlap('mcp(supabase/list_tables)', 'mcp(supabase/execute_sql)')).toBe(false);
		expect(mcpRulesOverlap('mcp(fmp/*)', 'mcp(supabase/execute_sql)')).toBe(false);
		expect(mcpRulesOverlap('command(*)', 'mcp(supabase/execute_sql)')).toBe(false);
		expect(mcpRulesOverlap('mcp(supabase)', 'mcp(supabase/execute_sql)')).toBe(false);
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
			deniedRules: [],
		});
		expect(parseAgyStream('').result).toBeNull();
	});

	test('権限で拒否されたツールのエラー文から、拒否された対象をルールの形で取り出す（重複は 1 つ）', () => {
		const stream = [
			// 権限と関係のないツールのエラーは拾わない
			event({
				event: 'step_update',
				step_update: {
					state: 'ERROR',
					tool_info: { error: { type: 'TOOL_ERROR', message: 'file does not exist' } },
				},
			}),
			mcpDeniedStep('supabase', 'execute_sql'),
			mcpDeniedStep('supabase', 'execute_sql'),
			mcpDeniedStep('j-quants-doc-mcp', 'search'),
			mcpDeniedResult,
		].join('\n');
		expect(parseAgyStream(stream).deniedRules).toEqual([
			'mcp(supabase/execute_sql)',
			'mcp(j-quants-doc-mcp/search)',
		]);
	});
});

describe('judgeAgyRun', () => {
	test('利用者の deny に当たったツールはエラーになるだけで打ち切られないので、成功のままにして対象をログに残す', () => {
		// 2026-12-05 に agy 1.5.24 で実測した形（denied_actions は付かず、最終応答まで進む）
		const denyStep = event({
			event: 'step_update',
			step_update: {
				state: 'ERROR',
				tool_name: 'call_mcp_tool',
				tool_info: {
					parameters: { ServerName: 'supabase', ToolName: 'list_migrations' },
					error: {
						type: 'TOOL_ERROR',
						message:
							'permission check failed for mcp "supabase/list_migrations": Permission denied for mcp(supabase/list_migrations). Matches user-configured deny rule.',
					},
				},
			},
		});
		const judged = judgeAgyRun(
			processResult(
				[denyStep, resultEvent({ status: 'SUCCESS', structured_output: output })].join('\n'),
			),
			30,
			['mcp(supabase/*)'],
		);
		expect(judged.outcome).toEqual({ ok: true, output });
		expect(judged.notes).toContain('拒否された対象: mcp(supabase/list_migrations)');
	});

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

	test('MCP の拒否は、拒否された対象と、この Run・次の Run への足し方を案内する（再実行は勧めない）', () => {
		const judged = judgeAgyRun(
			processResult(
				[
					mcpDeniedStep('supabase', 'execute_sql'),
					mcpDeniedStep('fmp', 'quote'),
					mcpDeniedResult,
				].join('\n'),
			),
			30,
			// 関係のないルールを渡していても、足りない対象として案内する
			['mcp(j-quants-doc-mcp/*)'],
		);
		if (judged.outcome.ok) throw new Error('失敗のはず');
		const { message } = judged.outcome;
		expect(message).toContain('許可していない MCP のツール（mcp(supabase/execute_sql)、mcp(fmp/quote)）');
		expect(message).toContain('再実行しても同じ所で止まります');
		expect(message).toContain("--agy-allow-rule 'mcp(supabase/execute_sql),mcp(fmp/quote)'");
		expect(message).toContain('.claude/review-loop.json の agy.allowRules');
		expect(message).toContain('--skip-reviewer agy');
		expect(message).not.toContain('同じコマンドで再実行するか');
		expect(judged.notes).toContain('拒否された操作: McpTool');
		expect(judged.notes).toContain('拒否された対象: mcp(supabase/execute_sql)、mcp(fmp/quote)');
	});

	test('渡した許可ルールに入っている対象が拒否されたら、利用者の agy の設定を確かめるよう案内する', () => {
		const judged = judgeAgyRun(
			processResult([mcpDeniedStep('supabase', 'apply_migration'), mcpDeniedResult].join('\n')),
			30,
			['mcp(supabase/*)'],
		);
		if (judged.outcome.ok) throw new Error('失敗のはず');
		expect(judged.outcome.message).toContain('許可ルール（mcp(supabase/*)）は渡しています');
		expect(judged.outcome.message).toContain('permissions の ask');
		expect(judged.outcome.message).not.toContain('--agy-allow-rule');
	});

	test('MCP の拒否で対象が読み取れないか、名前にシェルで意味を持つ文字があれば、対象を載せずにログの見方を案内する', () => {
		for (const stream of [
			mcpDeniedResult,
			// agy の出力の文字列を、そのままコマンドの例に入れない（空白のあるもの・無いもの）
			[mcpDeniedStep("x'; rm -rf ~; '", 'tool name'), mcpDeniedResult].join('\n'),
			[mcpDeniedStep('srv', "q';id;'"), mcpDeniedResult].join('\n'),
			[mcpDeniedStep('srv$(id)', 'q'), mcpDeniedResult].join('\n'),
			[mcpDeniedStep('srv', 'q`id`'), mcpDeniedResult].join('\n'),
		]) {
			const judged = judgeAgyRun(processResult(stream), 30);
			if (judged.outcome.ok) throw new Error('失敗のはず');
			expect(judged.outcome.message).toContain('許可していない MCP のツールを呼ぼうとして');
			expect(judged.outcome.message).toContain("--agy-allow-rule 'mcp(<サーバー>/<ツール>)'");
			expect(judged.outcome.message).toContain('permission check failed for mcp');
			expect(judged.outcome.message).not.toMatch(/rm -rf|id;|\$\(id\)|`id`/);
		}
		// 載せてよい対象と混ざっていれば、載せてよい対象だけを案内する
		const mixed = judgeAgyRun(
			processResult(
				[
					mcpDeniedStep('srv', "q';id;'"),
					mcpDeniedStep('j-quants-doc-mcp', 'docs/search.v2'),
					mcpDeniedResult,
				].join('\n'),
			),
			30,
		);
		if (mixed.outcome.ok) throw new Error('失敗のはず');
		expect(mixed.outcome.message).toContain(
			"--agy-allow-rule 'mcp(j-quants-doc-mcp/docs/search.v2)' を付けて",
		);
		expect(mixed.outcome.message).not.toContain('id;');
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
