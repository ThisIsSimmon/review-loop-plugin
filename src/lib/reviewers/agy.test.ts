import { describe, expect, test } from 'bun:test';
import type { ProcessResult } from '../process';
import type { ReviewerOutput } from '../review-result';
import { buildAgyArgs, judgeAgyRun, parseAgyStream } from './agy';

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
			}).slice(-5),
		).toEqual(['--model', 'gemini-4-neon-high', '--effort', 'max', '-p']);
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
