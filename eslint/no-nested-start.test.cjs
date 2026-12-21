'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const plugin = require('./index.cjs');

// ESLint, typescript-eslint and TypeScript are installed where the tests run from.
const load = (name) => require(require.resolve(name, { paths: [process.cwd()] }));
const { Linter, RuleTester } = load('eslint');
const { parser } = load('typescript-eslint');

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const fixtures = path.join(__dirname, 'fixtures');
const filename = path.join(fixtures, 'file.ts');
const ruleTester = new RuleTester({
	languageOptions: { parser, parserOptions: { project: './tsconfig.json', tsconfigRootDir: fixtures } },
});

// Three lines, so a case's code starts on line 4.
const queue = `import { tinyQ } from 'tinyq-ts';
const q = tinyQ();
const options = { canInterrupt: false, isInterruptible: false, isSilent: true };
`;
const valid = (name, code) => ({ name, filename, code: queue + code });
const invalid = (name, code, errors) => ({ name, filename, code: queue + code, errors });

ruleTester.run('no-nested-start', plugin.rules['no-nested-start'], {
	valid: [
		valid(
			'a start made outside a flow while a turn runs',
			`q.start(async () => {
	await new Promise((resolve) => setTimeout(resolve, 10));
}, options);
document.addEventListener('click', () => void q.start(async () => {}, options));`,
		),
		valid(
			'a start method on another type, also one named TinyQ',
			`interface TinyQ {
	start(flow: () => Promise<void>, options: object): Promise<void>;
}
declare const other: TinyQ;
const timer = { start: () => 1 };
q.start(async () => {
	await other.start(async () => {}, {});
	timer.start();
}, options);`,
		),
		valid(
			'calls that resolve to no code: an interface method, a stored callback',
			`interface Saver {
	save(): Promise<void>;
}
const saver: Saver = { save: () => q.start(async () => {}, options) };
const callbacks: (() => Promise<void>)[] = [() => q.start(async () => {}, options)];
q.start(async () => {
	await saver.save();
	await callbacks[0]();
}, options);`,
		),
		valid(
			'recursion without a start',
			`function ping(count: number): void {
	if (count) pong(count - 1);
}
function pong(count: number): void {
	ping(count);
}
const countdown = (count: number): number => (count ? countdown(count - 1) : 0);
q.start(async () => {
	ping(3);
	countdown(3);
	JSON.stringify({});
}, options);`,
		),
		valid(
			'a function that runs its parameter inside a flow, given a flow that starts nothing',
			`function transition<T>(flow: () => Promise<T>): Promise<T> {
	return q.start(async () => {
		const result = await flow();
		return result;
	}, options);
}
transition(async () => {
	await Promise.resolve();
});`,
		),
		valid(
			"starts an onPause listener doesn't wait for: left running, an interrupt, in a callback, through a helper, in another file",
			`import { restoreLater } from './helpers';
q.onPause(restoreLater);
async function save(): Promise<void> {
	await q.start(async () => {}, options);
}
q.onPause(() => {
	void q.start(async () => {}, options);
});
q.onPause(() => void q.start(async () => {}, { ...options, canInterrupt: true }));
q.onPause(() => {
	setTimeout(() => q.start(async () => {}, options));
});
q.onPause(() => {
	void save();
});`,
		),
		valid(
			'a change method of another type, and a typed const holding no function of the project',
			`import type { Flow } from 'tinyq-ts';
const store = { change: (work: () => unknown, revert: () => unknown) => [work, revert] };
async function save(): Promise<void> {
	await q.start(async () => {}, options);
}
store.change(save, () => {});
const make = (): Flow<void> => async () => {};
const restore: Flow<void> = make();
q.start(restore, options);`,
		),
	],
	invalid: [
		invalid(
			'a start inside a flow, awaited',
			`q.start(async () => {
	await q.start(async () => {}, options);
}, options);`,
			[{ messageId: 'nested', line: 5 }],
		),
		invalid(
			'a start inside a flow after its first await, not awaited',
			`q.start(async () => {
	await Promise.resolve();
	void q.start(async () => {}, options);
}, options);`,
			[{ messageId: 'nested', line: 6 }],
		),
		invalid(
			'a start through a named helper',
			`async function save(): Promise<void> {
	await q.start(async () => {}, options);
}
q.start(async () => {
	await save();
}, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'save → start' }, line: 8 }],
		),
		invalid(
			'a start two levels deep, in another file',
			`import { saveAll } from './helpers';
q.start(async () => {
	await saveAll();
}, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'saveAll → saveOne → start' }, line: 6 }],
		),
		invalid(
			'a start through a method',
			`class Store {
	async save(): Promise<void> {
		await q.start(async () => {}, options);
	}
}
const store = new Store();
q.start(async () => {
	await store.save();
}, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'save → start' }, line: 11 }],
		),
		invalid(
			"a start in a flow's nested closure",
			`q.start(async () => {
	setTimeout(() => q.start(async () => {}, options));
}, options);`,
			[{ messageId: 'nestedInCallback', line: 5 }],
		),
		invalid(
			'a flow passed by name',
			`async function restore(): Promise<void> {
	await q.start(async () => {}, options);
}
q.start(restore, options);`,
			[{ messageId: 'nested', line: 5 }],
		),
		invalid(
			'a flow passed by name from another file',
			`import { restoreFlow } from './helpers';
q.start(restoreFlow, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'restoreFlow → start' }, line: 5 }],
		),
		invalid(
			'a flow given to a function that runs it inside a flow, and a start of that function inside a flow',
			`function transition<T>(flow: () => Promise<T>): Promise<T> {
	return q.start(async () => {
		const result = await flow();
		return result;
	}, options);
}
const startSilent = (flow: () => Promise<void>) => q.start(flow, options);
transition(async () => {
	await q.start(async () => {}, options);
});
startSilent(async () => {
	await transition(async () => {});
});`,
			[
				{ messageId: 'nested', line: 12 },
				{ messageId: 'nestedThrough', data: { calls: 'transition → start' }, line: 15 },
			],
		),
		invalid(
			'a start inside the revert option of a start, as a property and as a method',
			`q.start(async () => {}, {
	...options,
	revert: async () => {
		await q.start(async () => {}, options);
	},
});
q.start(async () => {}, {
	...options,
	async revert() {
		await q.start(async () => {}, options);
	},
});`,
			[
				{ messageId: 'nested', line: 7 },
				{ messageId: 'nested', line: 13 },
			],
		),
		invalid(
			'a revert given to a function that passes it on to the revert option of a start',
			`interface TransitionOptions {
	revert?: () => Promise<void>;
}
function transition<T>(flow: () => Promise<T>, { revert }: TransitionOptions): Promise<T> {
	return q.start(flow, {
		...options,
		async revert() {
			await revert?.();
		},
	});
}
transition(async () => {}, {
	revert: async () => {
		await q.start(async () => {}, options);
	},
});
async function revert(): Promise<void> {
	await q.start(async () => {}, options);
}
transition(async () => {}, { revert });`,
			[
				{ messageId: 'nested', line: 17 },
				{ messageId: 'nested', line: 21 },
			],
		),
		invalid(
			'a revert given to a function that hands it to a start as its revert option',
			`function startWith(flow: () => Promise<void>, revert: () => Promise<void>): Promise<void> {
	return q.start(flow, { ...options, revert });
}
startWith(
	async () => {},
	async () => {
		await q.start(async () => {}, options);
	},
);`,
			[{ messageId: 'nested', line: 10 }],
		),
		invalid(
			'a start in a function called where it is written inside a flow, reported once',
			`q.start(async () => {
	await (async () => {
		await q.start(async () => {}, options);
	})();
}, options);`,
			[{ messageId: 'nested', line: 6 }],
		),
		invalid(
			'a start of a declaration build of tinyQ',
			`import { tinyQ as builtTinyQ } from './dist/tinyq';
const built = builtTinyQ();
built.start(async () => {
	await built.start(async () => {}, options);
}, options);`,
			[{ messageId: 'nested', line: 7 }],
		),
		invalid(
			'a start reached through a cycle across two files',
			`import { ping } from './helpers';
q.start(async () => {
	ping(3);
}, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'ping → pong → start' }, line: 6 }],
		),
		invalid(
			'an optional call of start',
			`const maybe = Math.random() ? q : undefined;
maybe?.start(async () => {
	await maybe?.start(async () => {}, options);
}, options);`,
			[{ messageId: 'nested', line: 6 }],
		),
		invalid(
			'a class field arrow function as a flow',
			`class Store {
	save = async (): Promise<void> => {
		await q.start(async () => {}, options);
	};
}
const store = new Store();
q.start(store.save, options);`,
			[{ messageId: 'nested', line: 6 }],
		),
		invalid(
			'a helper called from the revert of a change',
			`async function leave(): Promise<void> {
	await q.start(async () => {}, options);
}
q.start(async ({ change }) => {
	await change(() => 1, () => leave());
}, options);`,
			[{ messageId: 'nestedThrough', data: { calls: 'leave → start' }, line: 8 }],
		),
		invalid(
			'a revert option given by name in the call',
			`async function undo(): Promise<void> {
	await q.start(async () => {}, options);
}
q.start(async () => {}, { ...options, revert: undo });`,
			[{ messageId: 'nested', line: 5 }],
		),
		invalid(
			'a revert given to a function that renames it while destructuring',
			`function transition(flow: () => Promise<void>, { revert: undo }: { revert: () => Promise<void> }): Promise<void> {
	return q.start(flow, { ...options, revert: undo });
}
transition(async () => {}, {
	revert: async () => {
		await q.start(async () => {}, options);
	},
});`,
			[{ messageId: 'nested', line: 9 }],
		),
		invalid(
			'an onPause listener given by name, from this file and from another',
			`import { restoreFlow } from './helpers';
async function onPaused(): Promise<void> {
	await q.start(async () => {}, options);
}
q.onPause(onPaused);
q.onPause(restoreFlow);`,
			[
				{ messageId: 'listener', line: 6 },
				{ messageId: 'listenerThrough', data: { calls: 'restoreFlow → start' }, line: 9 },
			],
		),
		invalid(
			'a listener given to a function that hands it to onPause',
			`function whenPaused(listener: () => unknown): () => void {
	return q.onPause(listener);
}
whenPaused(async () => {
	await q.start(async () => {}, options);
});`,
			[{ messageId: 'listener', line: 8 }],
		),
		invalid(
			'the work and revert of a change, given by name and inline',
			`async function save(): Promise<void> {
	await q.start(async () => {}, options);
}
async function undo(): Promise<void> {
	await q.start(async () => {}, options);
}
q.start(async ({ change }) => {
	await change(save, undo);
	await change(
		() => q.start(async () => {}, options),
		() => q.start(async () => {}, options),
	);
}, options);`,
			[
				{ messageId: 'nested', line: 5 },
				{ messageId: 'nested', line: 8 },
				{ messageId: 'nested', line: 13 },
				{ messageId: 'nested', line: 14 },
			],
		),
		invalid(
			'the work of a change from another file, given in a function that gets the transaction',
			`import type { Transaction } from 'tinyq-ts';
import { restoreFlow } from './helpers';
function step(transaction: Transaction): Promise<void> {
	return transaction.change(restoreFlow, () => {});
}`,
			[{ messageId: 'nestedThrough', data: { calls: 'restoreFlow → start' }, line: 7 }],
		),
		invalid(
			'type-annotated const and class field functions given as a flow, a revert option and through a wrapper',
			`import type { Flow } from 'tinyq-ts';
const restore: Flow<void> = async () => {
	await q.start(async () => {}, options);
};
const undo: () => Promise<void> = async () => {
	await q.start(async () => {}, options);
};
class Store {
	save: Flow<void> = async () => {
		await q.start(async () => {}, options);
	};
}
const store = new Store();
function run(flow: Flow<void>): Promise<void> {
	return q.start(flow, options);
}
const load: Flow<void> = async () => {
	await q.start(async () => {}, options);
};
q.start(restore, { ...options, revert: undo });
q.start(store.save, options);
run(load);`,
			[
				{ messageId: 'nested', line: 6 },
				{ messageId: 'nested', line: 9 },
				{ messageId: 'nested', line: 13 },
				{ messageId: 'nested', line: 21 },
			],
		),
		invalid(
			'type-annotated const and class field helpers called inside a flow, directly, through a helper and from another file',
			`import { typedSave } from './typed';
const save: () => Promise<void> = async () => {
	await q.start(async () => {}, options);
};
async function saveAll(): Promise<void> {
	await save();
}
class Store {
	save: () => Promise<void> = async () => {
		await q.start(async () => {}, options);
	};
}
const store = new Store();
q.start(async () => {
	await save();
	await saveAll();
	await store.save();
	await typedSave();
}, options);`,
			[
				{ messageId: 'nestedThrough', data: { calls: 'save → start' }, line: 18 },
				{ messageId: 'nestedThrough', data: { calls: 'saveAll → save → start' }, line: 19 },
				{ messageId: 'nestedThrough', data: { calls: 'save → start' }, line: 20 },
				{ messageId: 'nestedThrough', data: { calls: 'typedSave → start' }, line: 21 },
			],
		),
		invalid(
			'type-annotated const functions given by name: a flow and a listener from another file, a listener from this file',
			`import type { PauseListener } from 'tinyq-ts';
import { typedFlow, typedListener } from './typed';
const listener: PauseListener = async () => {
	await q.start(async () => {}, options);
};
q.start(typedFlow, options);
q.onPause(typedListener);
q.onPause(listener);`,
			[
				{ messageId: 'listener', line: 7 },
				{ messageId: 'nestedThrough', data: { calls: 'typedFlow → start' }, line: 9 },
				{ messageId: 'listenerThrough', data: { calls: 'typedListener → start' }, line: 10 },
			],
		),
		invalid(
			'starts an onPause listener waits for: awaited, returned, as its body, chained into what it returns, through a helper',
			`async function save(): Promise<void> {
	await q.start(async () => {}, options);
}
q.onPause(async () => {
	await q.start(async () => {}, options);
});
q.onPause(() => {
	return q.start(async () => {}, options);
});
q.onPause(() => q.start(async () => {}, options));
q.onPause(() => Promise.resolve().then(() => q.start(async () => {}, options)));
q.onPause(() => q.start(async () => {}, options).then(() => 'saved'));
q.onPause(async () => {
	await save();
});`,
			[
				{ messageId: 'listener', line: 8 },
				{ messageId: 'listener', line: 11 },
				{ messageId: 'listener', line: 13 },
				{ messageId: 'listener', line: 14 },
				{ messageId: 'listener', line: 15 },
				{ messageId: 'listenerThrough', data: { calls: 'save → start' }, line: 17 },
			],
		),
	],
});

describe('no-nested-start setup', () => {
	const typescript = load('typescript');
	const typed = { project: './tsconfig.json', tsconfigRootDir: fixtures };
	const lint = (parserOptions, settings = {}) =>
		new Linter().verify(
			`${queue}q.start(async () => {
	await q.start(async () => {}, options);
}, options);`,
			{
				files: ['**/*.ts'],
				languageOptions: { parser, parserOptions },
				plugins: { tinyq: plugin },
				settings,
				rules: { 'tinyq/no-nested-start': 'error' },
			},
			filename,
		);

	it('uses the TypeScript given in the settings', () => {
		let used = false;
		const spy = new Proxy(typescript, {
			get(target, key) {
				used = true;
				return target[key];
			},
		});
		assert.deepEqual(
			lint(typed, { tinyq: { typescript: spy } }).map(({ messageId }) => messageId),
			['nested'],
		);
		assert.ok(used);
	});

	it("refuses a TypeScript that isn't the parser's, naming the setting", () => {
		const other = { ...typescript, version: '0.0.0', SyntaxKind: { ...typescript.SyntaxKind, SourceFile: -1 } };
		assert.throws(() => lint(typed, { tinyq: { typescript: other } }), /TypeScript 0\.0\.0.*settings: \{ tinyq: \{ typescript \} \}/);
	});

	it('refuses to lint without type information', () => {
		assert.throws(() => lint({}), /tinyq\/no-nested-start needs type information/);
	});
});
