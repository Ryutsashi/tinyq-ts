# tinyq/no-nested-start

A flow that starts a transaction on its own queue and awaits it never finishes. The new transaction waits for the flow's
turn to end, and the flow waits for the new transaction. tinyQ refuses such a start at run time, but only during the
flow's synchronous part (`NestedTransactionError`). After the first `await`, browsers offer no way to tell where a start
came from, so this rule finds them in the source instead.

It needs type information (`parserOptions.project` or `projectService`).

## Setup

It ships with tinyQ, as `tinyq-ts/eslint`. In `eslint.config.js`:

```js
import tseslint from 'typescript-eslint';
import tinyq from 'tinyq-ts/eslint';

export default [
	{
		files: ['**/*.ts'],
		languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true } },
		plugins: { tinyq },
		rules: { 'tinyq/no-nested-start': 'error' },
	},
];
```

The rule uses the TypeScript installed where ESLint runs, which has to be the one the parser uses. In a monorepo, or with
pnpm or Yarn PnP, it might not be. The rule then throws an error naming the setting below, or `Cannot find module
'typescript'` if there's none. Pass it the parser's TypeScript in the config object:

```js
import typescript from 'typescript';

// next to plugins and rules:
settings: { tinyq: { typescript } },
```

## What it finds

A tinyQ start is a call the type checker resolves to the `start` method of the `TinyQ` interface in `tinyq.ts` or
`tinyq.d.ts`. A `start` anywhere else isn't one, even on another interface named `TinyQ`. The rule checks all code that
runs inside a turn:

- the function given to `start`, and the `revert` option written in the call;
- the work and the revert given to `change`;
- the listener given to `onPause`, which runs when a flow calls `pauseFor` (see below);
- a function given to a wrapper that starts it, such as `run(flow, options)`: a project function that hands that
  parameter to `start` (as the flow or `revert`), `change` or `onPause`, or calls it inside such code. Destructured
  parameters count too, so the `revert` in `run(flow, { revert })` is checked.

Each can be inline, or a function, const, class field or method given by name, with or without a type annotation
(`const save: Flow<void> = async () => { ... }`).

It reports:

- A start inside a turn, awaited or not, also inside a function called on the spot (`(async () => { ... })()`).
- A start in a callback made inside a turn (`setTimeout`, `forEach`, ...), since it may run during the turn.
- A call inside a turn to a project function that can reach a start, at the call, with the calls that lead there:
  `save → write → start`. Calling a wrapper that starts its flow counts.
- A flow declared in another file and given by name, at the name, with the calls.

Starts on a different queue are reported too, though they don't deadlock. Where that's intended, disable the line.

## Pause listeners

A pause listener may start an interrupt, or a transaction it doesn't wait for. Waiting for a transaction on its own queue
can't end: the pause waits for the listener, the listener for the transaction, and the transaction for the paused one.

Inside a listener, the rule reports only starts the listener may wait for: awaited, returned (also as an arrow's body),
or chained into what it awaits or returns (`.then(...)`, `Promise.all([...])`), directly or through a project function
it waits for. Unawaited starts, like `void q.start(...)` or one in a callback, aren't reported. Waiting for an interrupt
is fine, and the rule can't tell an interrupt from other starts, so the message says the pause _may_ never end.

## What it can't see

- Calls it can't resolve to a function's code: methods of an interface or type (`api.save()` where `api` is typed by an
  interface, as factories like `createApi()` return), parameters other than the flow parameters above, stored
  callbacks, `.call` and `.apply`, constructors, overloads, getters. `.bind` is followed only under
  `strictBindCallApply`, which `strict` turns on.
- A flow passed through more than one function before it reaches a start, the second branch of `cond ? f1 : f2`, an
  options object not written in the call, and a function passed by name instead of called (`list.forEach(save)`).
- A start a listener stores before waiting for it (`const saving = q.start(...); await saving;`).
- Functions in `node_modules` or `.d.ts` files.
- A start reached another way during a turn, such as an event or message handler that runs while the flow waits.

It can also report a start that never runs inside the turn: one in a callback kept for later, in a function a helper
declares but never calls, or in a function a listener waits for that doesn't wait for the start itself. Where that's
intended, disable the line with `// eslint-disable-next-line tinyq/no-nested-start`.
