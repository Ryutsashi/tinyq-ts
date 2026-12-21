# tinyQ

A minimal transaction engine for async apps, in TypeScript, with zero dependencies.

Each instance of tinyQ maintains its own FIFO queue of saga-style transactions. Each transaction and change can be assigned a revert function. If a transaction fails or gets interrupted, its reverts run in reverse order before the next one starts.

Found a bug or have an idea? See [How to contribute](#how-to-contribute).

## Install

```sh
npm install tinyq-ts
```

Runs in Node 18+ and modern browsers, but to run the full test suite you'll need Node 20+.

## Usage

Switching rooms in a chat app:

```ts
import { tinyQ } from 'tinyq-ts';

const q = tinyQ();

function openRoom(room: string) {
	return q.start(
		async ({ signal, change, pauseFor }) => {
			// Whatever the work returns gets passed to its revert.
			// Here, it's the room we came from.
			await change(() => showRoom(room), (previous) => showRoom(previous));
			// An aborted join may still have reached the server, so its revert goes first.
			await change(() => {}, () => leaveRoom(room));
			await joinRoom(room, { signal });
			const messages = await loadMessages(room, { signal });
			// Waits for every onPause listener, so the messages don't show up mid-transition.
			await pauseFor('room-transition');
			return messages;
		},
		{ canInterrupt: true, isInterruptible: true, isSilent: false },
	);
}

function onRoomClicked(room: string) {
	// Safe to interrupt with other openRoom requests while still running.
	openRoom(room).then(showMessages).catch(handleError);
}
```

If `loadMessages` fails, the user leaves the new room and ends up back in the old one. If they click another room while this one is loading, the same thing happens first, and only then does the next room start opening.

## API

### `tinyQ()`
```ts
tinyQ<Pause = unknown>(): TinyQ<Pause>
// returned object
interface TinyQ<Pause = unknown> { start, onPause, abortWhenQueueBusy }
```

Creates a queue. Each holds its own context, independent of others. `Pause` is the type of the values you pass to `pauseFor`.

### `q.start(flow, options)`
```ts
start<T>(flow: Flow<T, Pause>, options: StartOptions): Promise<T>
```

Queues a flow, passes it the transaction object, and returns a promise of its result. Takes a mandatory `StartOptions` object.

```ts
interface StartOptions { canInterrupt: boolean, isInterruptible: boolean, isSilent: boolean, revert?: () => unknown }
```

- `canInterrupt`: aborts every interruptible transaction in the queue before running the flow.
- `isInterruptible`: Set it to `false` to disallow interrupts from aborting this flow.
- `isSilent`: hides the transaction from `abortWhenQueueBusy`, allowing outside work to run undisturbed.
- `revert`: an optional revert function that runs last in a rollback.

The three flags have no defaults, so you decide how a transaction behaves. Use helpers for repeat functionality specific to your app:

```ts
const PING_TRANSACTION_OPTIONS = {
	canInterrupt: false,
	isInterruptible: false,
	isSilent: true
}

function cancelTransactions() {
	return q.start(async () => {}, {
		canInterrupt: true,
		isInterruptible: true,
		isSilent: false
	});
}
```

### `transaction.change(work, revert)`
```ts
change<T>(work: (signal: AbortSignal) => T | Promise<T>, revert: (result: T) => unknown): Promise<T>
```

Runs the work, then registers its revert. Returns what the work returned. A rollback runs the reverts in reverse order, and keeps going if one of them fails.

If the work throws, its revert is never registered, so a good rule of thumb is to keep each change to a single step. If a failed step can still leave something behind, register its revert first by passing an empty work function.

### `transaction.signal`
```ts
readonly signal: AbortSignal
```

An `AbortSignal` that aborts when the transaction is interrupted. Pass it to every `fetch`. tinyQ can't stop your code from the outside, so a flow that ignores the signal keeps running until its next `change` or `pauseFor`.

### `transaction.pauseFor(value)` and `q.onPause(listener)`
```ts
pauseFor(value: Pause): Promise<unknown[]>
onPause(listener: (value: Pause, signal: AbortSignal) => unknown): () => void
```

`pauseFor` calls every listener with the value and the transaction's signal, and waits for the promises they return. Use it when a flow needs to wait for something outside it:

```ts
// Inside a flow:
await pauseFor('room-transition');

// Wherever needed:
const stopListening = q.onPause((value) => {
	if (value === 'room-transition') return playTransition();
});
```

An interrupt ends the pause early. A listener that fails keeps the flow intact, `pauseFor` returns those errors in an array instead.

A listener cancels a pause by resolving or stopping it with an interrupt.

### `q.abortWhenQueueBusy()`
```ts
abortWhenQueueBusy(): AbortSignal;
```

For work outside of the queue. Returns an `AbortSignal`. If the queue is or becomes non-empty at any point, the signal aborts. If it aborted while you were working, your result may be stale:

```ts
const busy = q.abortWhenQueueBusy();
const count = await fetchUnreadCount();
if (!busy.aborted) showUnreadCount(count);
```

## Errors

In addition to your own errors coming through as they are, tinyQ adds four:

- `TransactionAbortedError` (`extends Error`): the transaction was interrupted. Usually safe to ignore. If the flow or a change also failed with its own error, that's the `cause`. Several are grouped under an `AggregateError`.
- `RollbackFailedError` (`extends AggregateError`): one or more reverts failed. They're in `errors`, and `cause` is the reason for the rollback.
- `TransactionEndedError` (`extends Error`): `change` or `pauseFor` was called after the transaction ended, or during its rollback. You're probably missing an `await`.
- `NestedTransactionError` (`extends Error`): `start` was called inside a flow, a change's work or a revert.

## Good to know

- **Catch every `start`.** An interrupted transaction rejects too, and Node exits on unhandled rejections.
- **Await every change.** Otherwise, if one fails before the flow returns, the transaction commits without it, and an interrupted one becomes an unhandled rejection.
- **Don't start a transaction inside another one on the same queue.** If you await it, they wait for each other forever. tinyQ can only catch this before the first `await`, so there's an ESLint rule in [`tinyq-ts/eslint`](eslint/README.md) that finds many of the others. Pass the `transaction` to your helper functions instead.
- **There are no timeouts.** A flow that never finishes blocks the queue.
- **Everything lives in memory.** If the page reloads or the process dies, the queue and its reverts are gone.

## How to contribute

tinyQ is young and deserves to be battle-tested. If you break it, open an issue with the smallest example that shows the problem. If you want to add or change something, open an issue before you write the code, so neither of us ends up wasting time on something that doesn't get merged.

### Features feel good to developers, stability feels good to users

Features are the fastest way to bloat and mutate tinyQ into something it's not. Its shape is closer to reactive signals than it is to TanStack Query, and should probably stay as such.

- **Strive to remain unopinionated**: no configurable defaults, no infectious workflows.
  - `StartOptions` flags remain required, flow functions passed to `start` remain simple async functions.
- **Strive for observability**: no hidden mechanisms, no hidden information.
  - `pauseFor` shares data, `change` returns work result (and passes it to reverts), errors are kept around and handed to the user.
- **Strive for simplicity**: onboarding cost grows with the API. Every addition should strive to give more than it asks for.
  - Keep the API minimal, avoid adding something that can already be done by writing a small helper or a wrapper.
- **Strive to keep existing promises**: keep auto-rollbacks, support multiple instances, keep everything a promise.
  - The queue runs one flow at a time, errors trigger rollbacks which automate running reverts, instance encapsulation with no global app-wide state.
- **Strive to keep it small**: don't introduce dependencies, keep the code minimal.
  - As of 21st Dec, 2026, the library compiles into just over 2,500 characters of minified JS, up from around 1,600 in its first version.

### What a pull request needs

- Focus and clarity: it solves one clearly described problem.
- Testing coverage: include tests for the new code, make sure old tests pass. If you need to modify old tests, explain which ones and why.
- Documentation coverage: the JSDoc and this README need to match the new code.

Your pull request might still get rejected, but this gives it the best possible chance.

## License

MIT © Ryutsashi
