import obsidianmd from 'eslint-plugin-obsidianmd';
import tseslint from 'typescript-eslint';

const TESTS = ['tests/**/*.ts'];

export default [
	{
		ignores: [
			'main.js',
			'main.js.map',
			'node_modules/**',
			'.test-out/**',
			'esbuild.js',
			'esbuild.test.js',
			'eslint.config.mjs',
		],
	},
	// The Obsidian rules are about the shipped plugin. Tests run under Node, against stubs.
	...obsidianmd.configs.recommended.map((c) => ({ ...c, ignores: [...(c.ignores ?? []), ...TESTS] })),
	...tseslint.configs.recommendedTypeChecked.map((c) => ({ ...c, files: TESTS })),
	{
		files: TESTS,
		languageOptions: {
			parserOptions: {
				project: './tsconfig.test.json',
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			// Fakes match async interfaces without having anything to await.
			'@typescript-eslint/require-await': 'off',
			// node:test's test() returns a promise that the runner itself waits for.
			'@typescript-eslint/no-floating-promises': 'off',
			// Tests put a real method aside and restore it, always calling it with its own `this`.
			'@typescript-eslint/unbound-method': 'off',
			// Stubs name the parameters they accept and ignore with a leading underscore.
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
		},
	},
	{
		files: ['src/**/*.ts'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			// Sentence-case UI text, but preserve our proper nouns and the exact-cased UI
			// labels we reference ("New", "Save audio"), and skip strings that aren't prose:
			// URL / API-key placeholders and the language-code example list.
			'obsidianmd/ui/sentence-case': [
				'warn',
				{
					brands: [
						'Scuttlebutt',
						'English',
						'Markdown',
						'Whisper',
						'WhisperX',
						'vLLM',
						'Obsidian',
						'BlackHole',
						'New',
						'Save audio',
					],
					ignoreRegex: ['^https?://', '^sk-', '\\(e\\.g\\.'],
				},
			],
		},
	},
];
