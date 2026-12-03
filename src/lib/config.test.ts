import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	applyConfigOverrides,
	DEFAULT_CONFIG,
	describeConfig,
	loadConfig,
	migrateStoredConfig,
	resolveConventionFiles,
} from './config';

describe('applyConfigOverrides', () => {
	test('既定値に設定ファイルの値を重ね、undefined の上書きは無視する', () => {
		expect(
			applyConfigOverrides(
				{ maxRounds: 3, testCommand: 'yarn test' },
				{ codex: { model: undefined }, autoCommit: true },
			),
		).toEqual({
			...DEFAULT_CONFIG,
			maxRounds: 3,
			testCommand: 'yarn test',
			autoCommit: true,
		});
		expect(applyConfigOverrides({ $schema: './x.json' }, {})).toEqual(
			DEFAULT_CONFIG,
		);
	});

	test('知らない項目・列挙に無い値・リポジトリの外を指すパスは拒否する', () => {
		expect(() => applyConfigOverrides({ maxRound: 3 }, {})).toThrow(
			'.claude/review-loop.json の形式が不正です',
		);
		expect(() =>
			applyConfigOverrides({ reasoningEffort: 'ultra' }, {}),
		).toThrow('.claude/review-loop.json の形式が不正です');
		for (const outOfScopeFile of ['/etc/todo.md', '../todo.md', 'a/../../b.md'])
			expect(() => applyConfigOverrides({ outOfScopeFile }, {})).toThrow(
				'.. を含まない',
			);
		expect(() => applyConfigOverrides([], {})).toThrow('形式が不正です');
		expect(() => applyConfigOverrides({}, { maxRounds: 0 })).toThrow(
			'review-loop の設定が不正です',
		);
	});
});

describe('レビュアーの設定', () => {
	test('既定は Codex だけで、reviewers で agy を足し、レビュアーごとのモデルと effort を重ねる', () => {
		expect(DEFAULT_CONFIG.reviewers).toEqual(['codex']);
		const config = applyConfigOverrides(
			{
				reviewers: ['codex', 'agy'],
				codex: { reasoningEffort: 'high' },
				agy: { model: 'gemini-4-neon-high' },
			},
			{ agy: { effort: 'max', model: undefined } },
		);
		expect(config.reviewers).toEqual(['codex', 'agy']);
		expect(config.codex).toEqual({ model: null, reasoningEffort: 'high' });
		expect(config.agy).toEqual({
			model: 'gemini-4-neon-high',
			effort: 'max',
			readPaths: [],
			linkPaths: [],
		});
		expect(describeConfig(config)[0]).toBe(
			'- レビュアー: Codex（モデル 既定 / effort high）、agy（モデル gemini-4-neon-high / effort max）',
		);
		expect(applyConfigOverrides({ reviewers: ['agy'] }, {}).reviewers).toEqual([
			'agy',
		]);
		// 引数の reviewers は設定ファイルの値を置き換える
		expect(
			applyConfigOverrides({ reviewers: ['codex'] }, { reviewers: ['agy'] })
				.reviewers,
		).toEqual(['agy']);
	});

	test('トップレベルの model / reasoningEffort は codex.* の別名として受け付け、両方の書き方は拒否する', () => {
		expect(
			applyConfigOverrides({ model: 'gpt-5.5', reasoningEffort: 'low' }, {})
				.codex,
		).toEqual({ model: 'gpt-5.5', reasoningEffort: 'low' });
		expect(() =>
			applyConfigOverrides({ model: 'a', codex: { model: 'b' } }, {}),
		).toThrow('古い書き方');
		// 引数の上書きは古い書き方より強い
		expect(
			applyConfigOverrides({ model: 'a' }, { codex: { model: 'b' } }).codex
				.model,
		).toBe('b');
	});

	test('空・重複・知らないレビュアー、レビュアーに合わない effort は拒否する', () => {
		expect(() => applyConfigOverrides({ reviewers: [] }, {})).toThrow(
			'1 つ以上',
		);
		expect(() =>
			applyConfigOverrides({ reviewers: ['codex', 'codex'] }, {}),
		).toThrow('重複');
		expect(() => applyConfigOverrides({ reviewers: ['gemini'] }, {})).toThrow(
			'形式が不正です',
		);
		expect(() => applyConfigOverrides({ agy: { effort: 'none' } }, {})).toThrow(
			'形式が不正です',
		);
		expect(() =>
			applyConfigOverrides({ codex: { effort: 'high' } }, {}),
		).toThrow('形式が不正です');
	});

	test('古い Run の状態ファイルの設定は、Codex だけのレビュアーの形に読み替える', () => {
		const { reviewers, codex, agy, ...rest } = DEFAULT_CONFIG;
		expect(
			migrateStoredConfig({ ...rest, model: 'gpt-5.5', reasoningEffort: 'high' }),
		).toEqual({
			...DEFAULT_CONFIG,
			codex: { model: 'gpt-5.5', reasoningEffort: 'high' },
		});
		expect(migrateStoredConfig(DEFAULT_CONFIG)).toEqual(DEFAULT_CONFIG);
		// readPaths・linkPaths が無かった頃（0.4.0）の Run
		expect(
			migrateStoredConfig({
				...DEFAULT_CONFIG,
				agy: { model: 'm', effort: null },
			}),
		).toEqual({ ...DEFAULT_CONFIG, agy: { ...DEFAULT_CONFIG.agy, model: 'm' } });
		void reviewers;
		void codex;
		void agy;
	});
});

describe('agy のサンドボックスに見せる場所', () => {
	test('readPaths は絶対パスか ~/ 始まり、linkPaths はリポジトリ内の相対パス（.git は不可）だけを受け付ける', () => {
		const config = applyConfigOverrides(
			{
				agy: {
					readPaths: ['~/.local/share/mise', '/opt/homebrew'],
					linkPaths: ['node_modules', 'packages/a/node_modules'],
				},
			},
			{},
		);
		expect(config.agy.readPaths).toEqual(['~/.local/share/mise', '/opt/homebrew']);
		expect(config.agy.linkPaths).toEqual(['node_modules', 'packages/a/node_modules']);
		for (const readPath of ['relative/bin', '~other', '*', '/a(b)', ''])
			expect(() =>
				applyConfigOverrides({ agy: { readPaths: [readPath] } }, {}),
			).toThrow('.claude/review-loop.json の形式が不正です');
		for (const linkPath of ['/abs', '../x', '.git', '.git/hooks'])
			expect(() =>
				applyConfigOverrides({ agy: { linkPaths: [linkPath] } }, {}),
			).toThrow('.claude/review-loop.json の形式が不正です');
	});

	test('agy が有効で指定があるときだけ、設定の要約に載せる', () => {
		const line = '- agy のサンドボックスに見せる場所: 読み取り ~/.local/bin / リンク なし';
		expect(
			describeConfig(
				applyConfigOverrides(
					{ reviewers: ['agy'], agy: { readPaths: ['~/.local/bin'] } },
					{},
				),
			),
		).toContain(line);
		expect(
			describeConfig(applyConfigOverrides({ agy: { readPaths: ['~/.local/bin'] } }, {})),
		).not.toContain(line);
	});
});

describe('loadConfig', () => {
	test('設定ファイルが無ければ既定値、あれば重ね、壊れていれば失敗する', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'review-loop-config-'));
		try {
			expect(await loadConfig(dir)).toEqual(DEFAULT_CONFIG);
			await mkdir(join(dir, '.claude'));
			await writeFile(
				join(dir, '.claude', 'review-loop.json'),
				JSON.stringify({ lintCommand: 'yarn lint' }),
			);
			expect(await loadConfig(dir, { maxRounds: 2 })).toEqual({
				...DEFAULT_CONFIG,
				lintCommand: 'yarn lint',
				maxRounds: 2,
			});
			await writeFile(join(dir, '.claude', 'review-loop.json'), '{');
			await expect(loadConfig(dir)).rejects.toThrow('JSON として読めません');
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe('resolveConventionFiles', () => {
	test('明示されていればそのまま、null ならあるものだけを既定の順で返す', async () => {
		const exists = async (path: string) => path === 'CLAUDE.md';
		expect(
			await resolveConventionFiles({ conventionFiles: null }, exists),
		).toEqual(['CLAUDE.md']);
		expect(
			await resolveConventionFiles(
				{ conventionFiles: ['docs/rules.md'] },
				exists,
			),
		).toEqual(['docs/rules.md']);
	});
});
