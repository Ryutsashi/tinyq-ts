/** An interrupt aborted a transaction. */
export class TransactionAbortedError extends Error {
	override name = 'TransactionAbortedError';
	/**
	 * @param options Its cause is the flow's own error, when the flow failed with another one while aborted.
	 * A change's own error counts too, and several are grouped under an AggregateError.
	 */
	constructor(options?: ErrorOptions) {
		super('The transaction was interrupted', options);
	}
}

/** Revert failed during a rollback. */
export class RollbackFailedError extends AggregateError {
	override name = 'RollbackFailedError';
	/**
	 * @param errors The failed reverts, newest first.
	 * @param cause The abort signal reason or error, from inside flow or rollback.
	 */
	constructor(errors: unknown[], cause: unknown) {
		super(errors, 'The rollback failed', { cause });
	}
}

/** A change or a pause was made after its transaction's turn had ended, or during its rollback. */
export class TransactionEndedError extends Error {
	override name = 'TransactionEndedError';
	constructor() {
		super("A change or a pause was made after its transaction's turn had ended, or during its rollback");
	}
}

/** Transaction started from inside a flow, a change's work or a revert waits for its turn forever. */
export class NestedTransactionError extends Error {
	override name = 'NestedTransactionError';
	constructor() {
		super("A transaction was started from inside a flow, a change's work or a revert");
	}
}

/** Passed to a flow, owns its abort signal, changes and pauses. */
export interface Transaction<Pause = unknown> {
	/** Aborted when an interrupt aborts this transaction. */
	readonly signal: AbortSignal;
	/**
	 * Runs the work, then registers its revert. Throws if aborted, or once the transaction's turn has ended or its
	 * rollback has started.
	 * @param work Change to make. Receives the transaction's abort signal.
	 * @param revert Reverts the work on rollback. Receives the work's result.
	 * @returns The work's result. A failure nobody awaits or catches is reported by the runtime as an unhandled rejection.
	 */
	change<T>(work: (signal: AbortSignal) => T | Promise<T>, revert: (result: T) => unknown): Promise<T>;
	/**
	 * Calls the pause listeners, waits for their promises to settle. An abort ends it early.
	 * @param value Passed to listeners.
	 * @returns The failures that escaped the listeners. Rejects if aborted, or once the transaction's turn has ended or
	 * its rollback has started.
	 */
	pauseFor(value: Pause): Promise<unknown[]>;
}

/**
 * Function passed to a transaction.
 * @param transaction Its signal, changes and pauses.
 * @returns Value the transaction resolves with on commit.
 */
export type Flow<T, Pause = unknown> = (transaction: Transaction<Pause>) => Promise<T>;

/** Transaction flags, and its revert function. */
export interface StartOptions {
	/** An interrupt starts by aborting queued transactions. */
	canInterrupt: boolean;
	/** Whether interrupts can abort it. */
	isInterruptible: boolean;
	/** Doesn't flag the queue as busy - doesn't bother outside work. */
	isSilent: boolean;
	/** Runs last on rollback, after the reverts of its changes. */
	revert?: () => unknown;
}

/**
 * Called when a flow pauses.
 * @param value Passed to pauseFor.
 * @param signal The paused transaction's abort signal.
 * @returns A promise the flow waits for, or nothing.
 */
export type PauseListener<Pause = unknown> = (value: Pause, signal: AbortSignal) => unknown;

/** The main tinyQ API and queue object: transactions run in it one at a time, without overlap. */
export interface TinyQ<Pause = unknown> {
	/**
	 * Queues the flow as a transaction. Waiting transactions don't run anything when aborted, including reverts.
	 * @param flow Transaction's function.
	 * @param options Interrupt behaviour, silence and revert function.
	 * @returns Resolves with the flow's result on commit. Rejects after rollback with the raised error. An unawaited,
	 * uncaught failure is reported as an unhandled rejection.
	 */
	start<T>(flow: Flow<T, Pause>, options: StartOptions): Promise<T>;
	/**
	 * Registers a pause listener. A pause waits only for listeners registered before its start.
	 * @param listener Called on every later pause.
	 * @returns Unsubscribe function.
	 */
	onPause(listener: PauseListener<Pause>): () => void;
	/**
	 * Checks the queue started and remained free of non-silent transactions for the duration of outside work, so the work
	 * can tell when its result may be stale.
	 * @returns The abort signal, pre-aborted if the queue is busy.
	 */
	abortWhenQueueBusy(): AbortSignal;
}

/**
 * Call to initialize a new queue.
 * @template Pause Type for the values passed to pauseFor.
 */
export function tinyQ<Pause = unknown>(): TinyQ<Pause> {
	/** The last queued task. The next one runs once it settles. */
	let lane: Promise<unknown> = Promise.resolve();
	/** Abort controllers of queued interruptible transactions. */
	const interruptible = new Set<AbortController>();
	/** Registered pause listeners. */
	const listeners = new Set<PauseListener<Pause>>();
	/** Number of queued non-silent transactions. */
	let busy = 0;
	/** The abort signal's source for outside work. Aborted and replaced when a non-silent transaction is queued. */
	let idle = new AbortController();
	/** Whether the synchronous part of a flow, a change's work or a revert is running. Detects some nested starts. */
	let inFlow = false;

	/**
	 * Calls the callback with starts refused during its synchronous part. Restores the flag after, since a change's work
	 * runs inside its flow's synchronous part.
	 * @param inside False for pause listeners: they may start transactions.
	 */
	function guarded<T>(callback: () => T, inside = true): T {
		const outer = inFlow;
		inFlow = inside;
		try {
			return callback();
		} finally {
			inFlow = outer;
		}
	}

	/**
	 * Waits for the promises of the listeners registered before the pause to settle. Throwing listeners count as settled.
	 * @param signal The transaction's abort signal. An abort ends the wait early.
	 * @param value Passed to listeners.
	 * @returns The failures that escaped the listeners. Rejects if aborted.
	 */
	async function pauseFor(signal: AbortSignal, value: Pause): Promise<unknown[]> {
		signal.throwIfAborted();
		// Listened to first: a listener may cause the abort while it's being called.
		const stopListening = new AbortController();
		const aborted = new Promise((resolve) =>
			signal.addEventListener('abort', resolve, { once: true, signal: stopListening.signal }),
		);
		const waits = guarded(() => [...listeners].map(async (listener) => listener(value, signal)), false);
		const settled = Promise.allSettled(waits);
		await Promise.race([settled, aborted]);
		stopListening.abort();
		signal.throwIfAborted();
		return (await settled).flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
	}

	/**
	 * Runs the flow, waits until none of its changes is still running, then commits, or rolls back by running every revert,
	 * newest first, past failures. Runs nothing if aborted while waiting.
	 * @param flow Work passed to the transaction.
	 * @param signal The transaction's abort signal.
	 * @param revert The transaction's revert function. Runs last on rollback.
	 * @returns Resolves with the flow's result on commit. Rejects after rollback with the abort signal's reason, the
	 * flow's error, or the failures of changes still running after the flow returned (an AggregateError when several
	 * failed), wrapped in RollbackFailedError if reverts failed.
	 */
	async function turn<T>(flow: Flow<T, Pause>, signal: AbortSignal, revert?: () => unknown): Promise<T> {
		signal.throwIfAborted();
		const reverts: (() => unknown)[] = revert ? [revert] : [];
		// The turn ends only once none of its changes is still running.
		const running = new Set<Promise<unknown>>();
		let ended = false;
		let returned = false;
		const transaction: Transaction<Pause> = {
			signal,
			async change(work, revertWork) {
				signal.throwIfAborted();
				if (ended) {
					throw new TransactionEndedError();
				}
				const changing = (async () => {
					const result = await guarded(() => work(signal));
					reverts.push(() => revertWork(result));
					signal.throwIfAborted();
					return result;
				})();
				running.add(changing);
				const forget = () => void running.delete(changing);
				changing.then(forget, () => {
					forget();
					// After the flow returned, a failed change means a rollback, so new changes and pauses are refused.
					ended ||= returned;
				});
				// async gives the flow its own promise, so an unhandled failure is still reported.
				return changing;
			},
			pauseFor: (value) =>
				ended && !signal.aborted ? Promise.reject(new TransactionEndedError()) : pauseFor(signal, value),
		};

		/**
		 * Waits for running changes to settle, including ones started meanwhile. Waits for all of them at once, so a change
		 * that settles while another is awaited still has its failure collected.
		 * @returns Their failures, in the order the changes were made.
		 */
		async function waitForChanges(): Promise<unknown[]> {
			const failures: unknown[] = [];
			while (running.size) {
				const results = await Promise.allSettled([...running]);
				failures.push(...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])));
			}
			return failures;
		}

		try {
			const result = await guarded(() => flow(transaction));
			returned = true;
			// A change still running when the flow returned can still fail it. Several failures are thrown as one AggregateError.
			// The abort's own reason isn't one of them.
			const late = (await waitForChanges()).filter((failure) => !signal.aborted || failure !== signal.reason);
			if (late.length) {
				throw late.length === 1 ? late[0] : new AggregateError(late, 'Changes failed after the flow returned');
			}
			signal.throwIfAborted();
			ended = true;
			return result;
		} catch (error) {
			// Changes still running register their reverts first. No new work may start during a rollback.
			ended = true;
			await waitForChanges();
			const failures: unknown[] = [];
			for (const revertOne of reverts.reverse()) {
				try {
					await guarded(revertOne);
				} catch (failure) {
					failures.push(failure);
				}
			}
			// Read after the rollback: an interrupt that arrives during it still counts.
			const cause = signal.aborted && error !== signal.reason ? new TransactionAbortedError({ cause: error }) : error;
			throw failures.length ? new RollbackFailedError(failures, cause) : cause;
		}
	}

	return {
		start(flow, { canInterrupt, isInterruptible, isSilent, revert }) {
			if (inFlow) {
				return Promise.reject(new NestedTransactionError());
			}
			// Aborted last: abort listeners may start transactions, which must queue behind this one.
			const interrupted = canInterrupt ? [...interruptible] : [];
			const wasIdle = idle;
			const controller = new AbortController();
			if (isInterruptible) {
				interruptible.add(controller);
			}
			if (!isSilent) {
				busy++;
				idle = new AbortController();
			}
			const result = lane
				.then(() => turn(flow, controller.signal, revert))
				.finally(() => {
					interruptible.delete(controller);
					if (!isSilent) {
						busy--;
					}
				});
			// The caller gets its own promise, so an unhandled failure is still reported. Must come before `lane` is
			// reassigned, so the caller receives the result before the next flow starts.
			const own = result.then();
			// A failed transaction must not stall the ones behind it.
			lane = result.catch(() => {});
			for (const queued of interrupted) {
				queued.abort(new TransactionAbortedError());
			}
			if (!isSilent) {
				wasIdle.abort();
			}
			return own;
		},
		onPause(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		abortWhenQueueBusy: () => (busy ? AbortSignal.abort() : idle.signal),
	};
}
