// The queue and its transactions, on their own.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	Flow,
	NestedTransactionError,
	PauseListener,
	RollbackFailedError,
	StartOptions,
	tinyQ,
	TinyQ,
	Transaction,
	TransactionAbortedError,
	TransactionEndedError,
} from 'tinyq-ts';

const INTERRUPT: StartOptions = { canInterrupt: true, isInterruptible: true, isSilent: false };
const INTERRUPTIBLE: StartOptions = { canInterrupt: false, isInterruptible: true, isSilent: false };
const UNINTERRUPTIBLE_INTERRUPT: StartOptions = { canInterrupt: true, isInterruptible: false, isSilent: false };
const UNINTERRUPTIBLE: StartOptions = { canInterrupt: false, isInterruptible: false, isSilent: false };
const SILENT: StartOptions = { canInterrupt: false, isInterruptible: false, isSilent: true };

/** Lets every pending promise go on first. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => (open = resolve));
	return { opened, open };
}

const never = () => new Promise<never>(() => {});

/** Rejects with the abort's reason once the signal is aborted. */
const untilAborted = ({ signal }: { signal: AbortSignal }): Promise<never> =>
	new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

const fail =
	(message: string) =>
	(): never => {
		throw new Error(message);
	};

/**
 * Runs the scene and collects the unhandled rejections it leaves, in place of the test runner's handlers, which would fail
 * the test on them.
 */
async function collectUnhandled(scene: () => Promise<void>): Promise<string[]> {
	const reported: string[] = [];
	const runner = process.listeners('unhandledRejection');
	const collect = (reason: unknown) => void reported.push((reason as Error).message);
	process.removeAllListeners('unhandledRejection');
	process.on('unhandledRejection', collect);
	try {
		await scene();
		await sleep(5);
	} finally {
		process.off('unhandledRejection', collect);
		for (const listener of runner) {
			process.on('unhandledRejection', listener);
		}
	}
	return reported;
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	await settle();
	return settled;
}

test('tasks run one at a time, in start order', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const task = (name: string) => async () => {
		log.push(`${name} started`);
		await settle();
		log.push(`${name} ended`);
	};
	await Promise.all([q.start(task('a'), INTERRUPTIBLE), q.start(task('b'), SILENT), q.start(task('c'), UNINTERRUPTIBLE)]);
	assert.deepEqual(log, ['a started', 'a ended', 'b started', 'b ended', 'c started', 'c ended']);
});

test('a failing task does not stall the ones behind it', async () => {
	const q = tinyQ();
	const failing = q.start(async () => fail('no')(), INTERRUPTIBLE);
	const next = q.start(async () => 'ran', INTERRUPTIBLE);
	await assert.rejects(failing, /no/);
	assert.equal(await next, 'ran');
});

test('a failed or interrupted transaction nobody handles is reported as an unhandled rejection; a caught one is not', async () => {
	const reported = await collectUnhandled(async () => {
		const q = tinyQ();
		q.start(fail('caught'), INTERRUPTIBLE).catch(() => {});
		void q.start(fail('not caught'), INTERRUPTIBLE);
		await settle();
		void q.start(untilAborted, INTERRUPTIBLE);
		await settle();
		await q.start(async () => {}, INTERRUPT);
	});
	assert.deepEqual(reported, ['not caught', new TransactionAbortedError().message]);
});

test('the caller of a transaction goes on before the next flow starts, after a commit and after a failure', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const committed = q.start(settle, INTERRUPTIBLE).then(() => log.push('committed'));
	const failed = q.start(async () => {
		log.push('second starts');
		await settle();
		throw new Error('failed');
	}, INTERRUPTIBLE).catch(() => log.push('failed'));
	const last = q.start(async () => void log.push('third starts'), INTERRUPTIBLE);
	await Promise.all([committed, failed, last]);
	assert.deepEqual(log, ['committed', 'second starts', 'failed', 'third starts']);
});

test('a commit resolves with what the flow returned and runs no reverts', async () => {
	const q = tinyQ();
	const result = await q.start(
		async ({ change }) => {
			await change(
				() => 'written',
				() => assert.fail('reverted'),
			);
			return 'committed';
		},
		{ ...INTERRUPTIBLE, revert: () => assert.fail('reverted') },
	);
	assert.equal(result, 'committed');
});

test("the work receives the transaction's abort signal", async () => {
	const q = tinyQ();
	let given: AbortSignal | undefined;
	let own: AbortSignal | undefined;
	await q.start(async ({ signal, change }) => {
		own = signal;
		await change(
			(signal) => void (given = signal),
			() => {},
		);
	}, INTERRUPTIBLE);
	assert.ok(own);
	assert.equal(given, own);
});

test('a failing change among concurrent ones rolls back the others once they settle, before the next transaction starts', async () => {
	const q = tinyQ();
	const events: string[] = [];
	const first = q.start(async ({ change }) => {
		await Promise.all([
			change(async () => {
				await sleep(5);
				throw new Error('A failed');
			}, () => {}),
			change(
				async () => {
					await sleep(30);
					events.push('B written');
				},
				() => void events.push('B reverted'),
			),
		]);
	}, INTERRUPTIBLE);
	const second = q.start(async () => void events.push('second starts'), INTERRUPTIBLE);
	await assert.rejects(first, /A failed/);
	await second;
	assert.deepEqual(events, ['B written', 'B reverted', 'second starts']);
});

test('a change the flow did not await finishes before the commit, and the next transaction starts after it', async () => {
	const q = tinyQ();
	const events: string[] = [];
	const first = q.start(async ({ change }) => {
		void change(
			async () => {
				await sleep(20);
				events.push('floating written');
			},
			() => {},
		);
	}, INTERRUPTIBLE);
	const second = q.start(async () => void events.push('second starts'), INTERRUPTIBLE);
	await first;
	events.push('committed');
	await second;
	assert.deepEqual(events, ['floating written', 'committed', 'second starts']);
});

test('a change started while the turn waits for an earlier one is waited for too', async () => {
	const q = tinyQ();
	const events: string[] = [];
	const first = q.start(async ({ change }) => {
		void change(
			() => sleep(10),
			() => {},
		).then(() =>
			change(
				async () => {
					await sleep(10);
					events.push('started meanwhile, written');
				},
				() => {},
			),
		);
	}, INTERRUPTIBLE);
	const second = q.start(async () => void events.push('second starts'), INTERRUPTIBLE);
	await first;
	await second;
	assert.deepEqual(events, ['started meanwhile, written', 'second starts']);
});

test('a change that fails after the flow returned rolls the transaction back with its error, and is reported', async () => {
	const q = tinyQ();
	const reverted: string[] = [];
	const reported = await collectUnhandled(async () => {
		const running = q.start(async ({ change }) => {
			await change(
				() => 'written',
				(result) => void reverted.push(result),
			);
			void change(async () => {
				await sleep(10);
				throw new Error('late');
			}, () => {});
			return 'returned';
		}, INTERRUPTIBLE);
		await assert.rejects(running, /late/);
	});
	assert.deepEqual(reverted, ['written']);
	assert.deepEqual(reported, ['late']);
});

const failLater = (error: Error, ms: number) => async () => {
	await sleep(ms);
	throw error;
};

test('several changes that fail after the flow returned roll the transaction back with all their errors, in either order', async () => {
	// The second order fails the later change while the turn still waits for the earlier one.
	for (const [firstMs, secondMs] of [
		[10, 20],
		[20, 10],
	]) {
		const q = tinyQ();
		const reported = await collectUnhandled(async () => {
			const running = q.start(async ({ change }) => {
				void change(failLater(new Error('first'), firstMs), () => {});
				void change(failLater(new Error('second'), secondMs), () => {});
				return 'returned';
			}, INTERRUPTIBLE);
			await assert.rejects(running, (error: unknown) => {
				assert.ok(error instanceof AggregateError && !(error instanceof RollbackFailedError));
				assert.deepEqual(
					error.errors.map((each: Error) => each.message),
					['first', 'second'],
				);
				return true;
			});
		});
		assert.deepEqual(reported.sort(), ['first', 'second']);
	}
});

/** A flow that returns while these changes still run, their failures caught. */
const leaving =
	(...works: ((signal: AbortSignal) => Promise<unknown>)[]): Flow<string> =>
	async ({ change }) => {
		for (const work of works) {
			void change(work, () => {}).catch(() => {});
		}
		return 'returned';
	};

/** Work that runs until the transaction is aborted. */
const stopped = (signal: AbortSignal) => untilAborted({ signal });

test('an interrupt that stops several changes still running after the flow returned rejects as aborted, with no cause', async () => {
	const q = tinyQ();
	const running = q.start(leaving(stopped, stopped), INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	const error = await running.catch((error: unknown) => error);
	assert.ok(error instanceof TransactionAbortedError);
	assert.equal(error.cause, undefined);
});

test('an interrupt while changes still run after the flow returned keeps only their own failures as the cause', async () => {
	const first = new Error('first');
	const second = new Error('second');
	const q = tinyQ();
	const one = q.start(leaving(failLater(first, 5), stopped), INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	const error = await one.catch((error: unknown) => error);
	assert.ok(error instanceof TransactionAbortedError);
	assert.equal(error.cause, first);

	const several = q.start(leaving(failLater(first, 5), failLater(second, 6), stopped), INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	const aggregate = await several.catch((error: unknown) => error);
	assert.ok(aggregate instanceof TransactionAbortedError);
	assert.ok(aggregate.cause instanceof AggregateError);
	assert.deepEqual(aggregate.cause.errors, [first, second]);
});

test('a change that fails with undefined after the flow returned still rolls the transaction back', async () => {
	const q = tinyQ();
	let reverted = false;
	const running = q.start(
		async ({ change }) => {
			void change(async () => {
				await settle();
				throw undefined;
			}, () => {}).catch(() => {});
			return 'returned';
		},
		{ ...INTERRUPTIBLE, revert: () => void (reverted = true) },
	);
	await assert.rejects(running, (error) => error === undefined);
	assert.equal(reverted, true);
});

test('an interrupt made as the last running change settles, before the commit, still rolls the transaction back', async () => {
	const q = tinyQ();
	let reverted = false;
	let interrupt: Promise<void> | undefined;
	const running = q.start(async ({ change }) => {
		void change(
			() => sleep(5),
			() => void (reverted = true),
		).then(() => void (interrupt = q.start(async () => {}, INTERRUPT)));
		return 'returned';
	}, INTERRUPTIBLE);
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(reverted, true);
	await interrupt;
});

test('a failing change the flow neither awaits nor catches is reported as an unhandled rejection; a caught one is not', async () => {
	let result: string | undefined;
	const reported = await collectUnhandled(async () => {
		const q = tinyQ();
		result = await q.start(async ({ change }) => {
			void change(fail('ignored'), () => {});
			void change(fail('caught'), () => {}).catch(() => {});
			// Both fail before the flow returns, so the transaction commits.
			await sleep(5);
			return 'committed';
		}, INTERRUPTIBLE);
	});
	assert.equal(result, 'committed');
	assert.deepEqual(reported, ['ignored']);
});

test('a change failure the flow handled itself still lets it commit', async () => {
	const q = tinyQ();
	const result = await q.start(async ({ change }) => {
		await change(fail('handled'), () => {}).catch(() => {});
		return 'committed';
	}, INTERRUPTIBLE);
	assert.equal(result, 'committed');
});

test('a change made after the turn ended rejects with TransactionEndedError and runs no work', async () => {
	const q = tinyQ();
	let kept: { change: (work: () => unknown, revert: () => unknown) => Promise<unknown> } | undefined;
	await q.start(async (transaction) => void (kept = transaction), INTERRUPTIBLE);
	let worked = false;
	assert.ok(kept);
	await assert.rejects(
		kept.change(() => void (worked = true), () => {}),
		TransactionEndedError,
	);
	let duringRollback: Promise<unknown> | undefined;
	const rolledBack = q.start(async (transaction) => {
		await transaction.change(
			() => 'written',
			() => void (duringRollback = transaction.change(() => void (worked = true), () => {})),
		);
		fail('no')();
	}, INTERRUPTIBLE);
	await assert.rejects(rolledBack, /no/);
	assert.ok(duringRollback);
	await assert.rejects(duringRollback, TransactionEndedError);
	assert.equal(worked, false);
});

test('a pause after the turn ended rejects with TransactionEndedError and calls no listener', async () => {
	const q = tinyQ<string>();
	const heard: string[] = [];
	q.onPause((value) => void heard.push(value));
	let kept: { pauseFor: (value: string) => Promise<unknown> } | undefined;
	await q.start(async (transaction) => void (kept = transaction), INTERRUPTIBLE);
	assert.ok(kept);
	await assert.rejects(kept.pauseFor('after the turn'), TransactionEndedError);
	assert.deepEqual(heard, []);
});

/**
 * Makes a change and a pause through the kept transaction while a change of its is still running, then lets that change
 * finish.
 */
async function lateWork(kept: Transaction<string> | undefined, finish: () => void, log: string[]) {
	assert.ok(kept);
	const changed = kept.change(
		() => void log.push('late written'),
		() => void log.push('late reverted'),
	);
	const paused = kept.pauseFor('late pause');
	finish();
	return Promise.all([changed, paused].map((late) => late.then(() => 'went on', (error: unknown) => error)));
}

test('once a flow fails, a change or pause made while a running change finishes is refused with TransactionEndedError, and that change is reverted', async () => {
	const q = tinyQ<string>();
	const log: string[] = [];
	q.onPause(() => void log.push('listener called'));
	const release = gate();
	let kept: Transaction<string> | undefined;
	const running = q.start(async (transaction) => {
		kept = transaction;
		void transaction.change(
			async () => {
				await release.opened;
				log.push('running written');
			},
			() => void log.push('running reverted'),
		);
		fail('no')();
	}, INTERRUPTIBLE);
	await settle();
	const refused = await lateWork(kept, release.open, log);
	await assert.rejects(running, /no/);
	refused.forEach((error) => assert.ok(error instanceof TransactionEndedError, String(error)));
	assert.deepEqual(log, ['running written', 'running reverted']);
});

test('once a change fails after the flow returned, a change or pause made while another still runs is refused with TransactionEndedError, and that change is reverted', async () => {
	const q = tinyQ<string>();
	const log: string[] = [];
	q.onPause(() => void log.push('listener called'));
	const failing = gate();
	const release = gate();
	let kept: Transaction<string> | undefined;
	const running = q.start(async (transaction) => {
		kept = transaction;
		void transaction
			.change(async () => {
				await failing.opened;
				fail('failed')();
			}, () => {})
			.catch(() => {});
		void transaction.change(
			async () => {
				await release.opened;
				log.push('running written');
			},
			() => void log.push('running reverted'),
		);
		return 'returned';
	}, INTERRUPTIBLE);
	await settle();
	failing.open();
	await settle();
	const refused = await lateWork(kept, release.open, log);
	await assert.rejects(running, /failed/);
	refused.forEach((error) => assert.ok(error instanceof TransactionEndedError, String(error)));
	assert.deepEqual(log, ['running written', 'running reverted']);
});

test('an interrupted transaction refuses a change or pause made while a running change finishes with TransactionAbortedError, whether its flow ended or still runs', async () => {
	for (const flowEnds of [true, false]) {
		const q = tinyQ<string>();
		const log: string[] = [];
		q.onPause(() => void log.push('listener called'));
		const release = gate();
		let kept: Transaction<string> | undefined;
		const running = q.start(async (transaction) => {
			kept = transaction;
			void transaction
				.change(
					async () => {
						await release.opened;
						log.push('running written');
					},
					() => void log.push('running reverted'),
				)
				.catch(() => {});
			await (flowEnds ? untilAborted(transaction) : release.opened);
		}, INTERRUPTIBLE);
		await settle();
		void q.start(async () => {}, INTERRUPT);
		await settle();
		const refused = await lateWork(kept, release.open, log);
		await assert.rejects(running, TransactionAbortedError);
		const ended = flowEnds ? 'ended' : 'runs';
		refused.forEach((error) => assert.ok(error instanceof TransactionAbortedError, `flow ${ended}: ${String(error)}`));
		assert.deepEqual(log, ['running written', 'running reverted']);
	}
});

test('change returns what the work returned and passes it to its revert', async () => {
	const q = tinyQ();
	const written = { id: 1 };
	let returned: unknown;
	let reverted: unknown;
	const running = q.start(async ({ change }) => {
		returned = await change(
			async () => written,
			(result) => void (reverted = result),
		);
		fail('no')();
	}, INTERRUPTIBLE);
	await assert.rejects(running, /no/);
	assert.equal(returned, written);
	assert.equal(reverted, written);
});

test('no work starts once the transaction is aborted', async () => {
	const q = tinyQ();
	const interrupted = gate();
	let worked = false;
	const running = q.start(async ({ change }) => {
		await interrupted.opened;
		await assert.rejects(
			change(
				() => void (worked = true),
				() => {},
			),
			TransactionAbortedError,
		);
	}, INTERRUPTIBLE);
	await settle();
	const interrupt = q.start(async () => 'ran', INTERRUPT);
	interrupted.open();
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(worked, false);
	assert.equal(await interrupt, 'ran');
});

test('work that ran while an abort arrived gets its revert, which the rollback runs', async () => {
	const q = tinyQ();
	const working = gate();
	const reverted: string[] = [];
	let wentOn = false;
	const running = q.start(async ({ change }) => {
		await change(
			async () => {
				await working.opened;
				return 'written';
			},
			(result) => void reverted.push(result),
		);
		wentOn = true;
	}, INTERRUPTIBLE);
	await settle();
	const interrupt = q.start(async () => [...reverted], INTERRUPT);
	working.open();
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(wentOn, false);
	assert.deepEqual(await interrupt, ['written']);
});

test('a work that throws registers no revert', async () => {
	const q = tinyQ();
	const reverted: string[] = [];
	const running = q.start(async ({ change }) => {
		await change(
			() => 'kept',
			(result) => void reverted.push(result),
		);
		await change(fail('work failed'), () => void reverted.push('failed work'));
	}, INTERRUPTIBLE);
	await assert.rejects(running, /work failed/);
	assert.deepEqual(reverted, ['kept']);
});

test('a rollback runs the reverts one at a time, newest first, then the revert option', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const slow = (name: string, ms: number) => async () => {
		log.push(`${name} starts`);
		await sleep(ms);
		log.push(`${name} ends`);
	};
	const running = q.start(
		async ({ change }) => {
			await change(() => {}, slow('first', 1));
			await change(() => {}, slow('second', 15));
			fail('no')();
		},
		{ ...INTERRUPTIBLE, revert: slow('option', 1) },
	);
	await assert.rejects(running, /no/);
	assert.deepEqual(log, ['second starts', 'second ends', 'first starts', 'first ends', 'option starts', 'option ends']);
});

test('a rollback ends inside the turn: the next task starts after it', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const running = q.start(
		async ({ change }) => {
			await change(
				() => 'written',
				async () => {
					await settle();
					log.push('reverted');
				},
			);
			fail('no')();
		},
		{
			...INTERRUPTIBLE,
			revert: async () => {
				await settle();
				log.push('option reverted');
			},
		},
	);
	const next = q.start(async () => void log.push('next started'), INTERRUPTIBLE);
	await assert.rejects(running, /no/);
	await next;
	assert.deepEqual(log, ['reverted', 'option reverted', 'next started']);
});

test('a rollback goes on past failing reverts and rejects with RollbackFailedError, the failures newest first and the cause', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const firstFailure = new Error('first revert');
	const thirdFailure = new Error('third revert');
	const optionFailure = new Error('option revert');
	const cause = new Error('no');
	const running = q.start(
		async ({ change }) => {
			await change(
				() => 'first',
				() => {
					log.push('first');
					throw firstFailure;
				},
			);
			await change(
				() => 'second',
				async () => void log.push('second'),
			);
			await change(
				() => 'third',
				async () => {
					log.push('third');
					throw thirdFailure;
				},
			);
			throw cause;
		},
		{
			...INTERRUPTIBLE,
			revert: () => {
				log.push('option');
				throw optionFailure;
			},
		},
	);
	const error = await running.then(
		() => assert.fail('committed'),
		(error: unknown) => error,
	);
	assert.ok(error instanceof RollbackFailedError);
	assert.equal(error.errors.length, 3);
	[thirdFailure, firstFailure, optionFailure].forEach((failure, index) => assert.equal(error.errors[index], failure));
	assert.equal(error.cause, cause);
	assert.deepEqual(log, ['third', 'second', 'first', 'option']);
});

test('a rollback without failures rejects with the original error', async () => {
	const q = tinyQ();
	const cause = new Error('no');
	const running = q.start(async ({ change }) => {
		await change(
			() => 'written',
			() => {},
		);
		throw cause;
	}, INTERRUPTIBLE);
	await assert.rejects(running, (error) => error === cause);
});

test('a flow that throws before returning a promise still rolls back', async () => {
	const q = tinyQ();
	let reverted = false;
	await assert.rejects(q.start(fail('thrown'), { ...INTERRUPTIBLE, revert: () => void (reverted = true) }), /thrown/);
	assert.equal(reverted, true);
});

test('an interrupted transaction whose revert fails rejects with RollbackFailedError, the abort as its cause', async () => {
	const q = tinyQ();
	const failure = new Error('revert');
	const running = q.start(async (transaction) => {
		await transaction.change(
			() => 'written',
			() => {
				throw failure;
			},
		);
		await untilAborted(transaction);
	}, INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	const error = await running.then(
		() => assert.fail('committed'),
		(error: unknown) => error,
	);
	assert.ok(error instanceof RollbackFailedError);
	assert.equal(error.errors[0], failure);
	assert.ok(error.cause instanceof TransactionAbortedError);
});

/** Interrupts a failed transaction while its revert runs, and lets the revert end, with this failure if one is given. */
async function interruptRollback(revertFailure?: Error) {
	const q = tinyQ();
	const reverting = gate();
	const release = gate();
	const log: string[] = [];
	const running = q.start(async ({ change }) => {
		await change(
			() => 'written',
			async () => {
				reverting.open();
				await release.opened;
				log.push('reverted');
				if (revertFailure) {
					throw revertFailure;
				}
			},
		);
		fail('no')();
	}, INTERRUPTIBLE);
	await reverting.opened;
	const interrupt = q.start(async () => void log.push('interrupt ran'), INTERRUPT);
	const waited = !(await isSettled(interrupt));
	release.open();
	const error = await running.then(
		() => assert.fail('committed'),
		(error: unknown) => error,
	);
	await interrupt;
	return { error, waited, log };
}

test('an interrupt during a rollback makes it reject as aborted, and waits for it to end', async () => {
	const { error, waited, log } = await interruptRollback();
	assert.ok(error instanceof TransactionAbortedError);
	assert.equal(waited, true);
	assert.deepEqual(log, ['reverted', 'interrupt ran']);
});

test('an interrupt during a rollback whose revert fails rejects with RollbackFailedError, the abort as its cause', async () => {
	const failure = new Error('revert');
	const { error, waited, log } = await interruptRollback(failure);
	assert.ok(error instanceof RollbackFailedError);
	assert.deepEqual(error.errors, [failure]);
	assert.ok(error.cause instanceof TransactionAbortedError);
	assert.equal(waited, true);
	assert.deepEqual(log, ['reverted', 'interrupt ran']);
});

test('an interrupt during a rollback does not stop the reverts still to run', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const reverting = gate();
	const release = gate();
	const running = q.start(
		async ({ change }) => {
			await change(
				() => {},
				() => void log.push('first reverted'),
			);
			await change(
				() => {},
				() => void log.push('second reverted'),
			);
			await change(
				() => {},
				async () => {
					reverting.open();
					await release.opened;
					log.push('third reverted');
				},
			);
			fail('no')();
		},
		{ ...INTERRUPTIBLE, revert: () => void log.push('option reverted') },
	);
	await reverting.opened;
	const interrupt = q.start(async () => void log.push('interrupt ran'), INTERRUPT);
	release.open();
	await assert.rejects(running, TransactionAbortedError);
	await interrupt;
	assert.deepEqual(log, ['third reverted', 'second reverted', 'first reverted', 'option reverted', 'interrupt ran']);
});

test('an interrupted transaction runs its revert option after the reverts of its changes', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const running = q.start(
		async (transaction) => {
			await transaction.change(
				() => {},
				() => void log.push('change reverted'),
			);
			await untilAborted(transaction);
		},
		{ ...INTERRUPTIBLE, revert: () => void log.push('option reverted') },
	);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	assert.deepEqual(log, ['change reverted', 'option reverted']);
});

test('an interrupt aborts every interruptible transaction running or waiting, with TransactionAbortedError, and not itself', async () => {
	const q = tinyQ();
	let runningSignal: AbortSignal | undefined;
	const running = q.start(async (transaction) => {
		runningSignal = transaction.signal;
		await untilAborted(transaction);
	}, INTERRUPTIBLE);
	await settle();
	let waitingRan = false;
	const waiting = q.start(async () => void (waitingRan = true), INTERRUPTIBLE);
	const interrupt = q.start(async ({ signal }) => signal.aborted, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	await assert.rejects(waiting, TransactionAbortedError);
	assert.ok(runningSignal?.reason instanceof TransactionAbortedError);
	assert.equal(waitingRan, false);
	assert.equal(await interrupt, false);
});

test('an interrupt does not abort a non-interruptible transaction, running or waiting', async () => {
	const q = tinyQ();
	const release = gate();
	const running = q.start(async ({ signal }) => {
		await release.opened;
		return signal.aborted;
	}, UNINTERRUPTIBLE_INTERRUPT);
	await settle();
	const waiting = q.start(async ({ signal }) => signal.aborted, SILENT);
	const interrupt = q.start(async ({ signal }) => signal.aborted, INTERRUPT);
	release.open();
	assert.deepEqual(await Promise.all([running, waiting, interrupt]), [false, false, false]);
});

test('interrupts started in a row abort each other: the running one rolls back, the waiting ones never run, the last commits', async () => {
	const q = tinyQ();
	const log: string[] = [];
	const running = q.start(async (transaction) => {
		await transaction.change(
			() => {},
			() => void log.push('running reverted'),
		);
		await untilAborted(transaction);
	}, INTERRUPT);
	await settle();
	const first = q.start(async () => void log.push('first ran'), INTERRUPT);
	const second = q.start(async () => void log.push('second ran'), INTERRUPT);
	const last = q.start(async () => void log.push('last ran'), INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	await assert.rejects(first, TransactionAbortedError);
	await assert.rejects(second, TransactionAbortedError);
	await last;
	assert.deepEqual(log, ['running reverted', 'last ran']);
	assert.equal(q.abortWhenQueueBusy().aborted, false);
});

test('an uninterruptible transaction can still interrupt', async () => {
	const q = tinyQ();
	const running = q.start(untilAborted, INTERRUPTIBLE);
	await settle();
	const interrupt = q.start(async () => 'ran', UNINTERRUPTIBLE_INTERRUPT);
	await assert.rejects(Promise.race([running, sleep(500)]), TransactionAbortedError);
	assert.equal(await interrupt, 'ran');
});

test("a transaction started from an aborted transaction's abort listener is not aborted by that interrupt, and runs after it", async () => {
	for (const followUp of [INTERRUPTIBLE, UNINTERRUPTIBLE]) {
		const q = tinyQ();
		const log: string[] = [];
		let follow: Promise<void> | undefined;
		const running = q.start(async (transaction) => {
			transaction.signal.addEventListener('abort', () => {
				follow = q.start(async () => void log.push('follow-up ran'), followUp);
			});
			await untilAborted(transaction);
		}, INTERRUPTIBLE);
		await settle();
		const interrupt = q.start(async () => void log.push('interrupt ran'), INTERRUPT);
		await assert.rejects(running, TransactionAbortedError);
		await interrupt;
		assert.ok(follow);
		await follow;
		assert.deepEqual(log, ['interrupt ran', 'follow-up ran']);
	}
});

test('silent transactions interrupt and are interrupted like any other, without marking the queue busy', async () => {
	const q = tinyQ();
	const silentInterruptible: StartOptions = { ...SILENT, isInterruptible: true };
	const interrupted = q.start(untilAborted, silentInterruptible);
	await settle();
	await q.start(async () => {}, INTERRUPT);
	await assert.rejects(interrupted, TransactionAbortedError);

	const running = q.start(untilAborted, silentInterruptible);
	await settle();
	const idle = q.abortWhenQueueBusy();
	const silentInterrupt = q.start(async () => 'ran', { ...SILENT, canInterrupt: true });
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(await silentInterrupt, 'ran');
	assert.equal(idle.aborted, false);
});

test('a transaction aborted while waiting ends at its turn without running its flow or its revert option', async () => {
	const q = tinyQ();
	const release = gate();
	const log: string[] = [];
	const running = q.start(async () => {
		await release.opened;
		log.push('running ended');
	}, UNINTERRUPTIBLE);
	await settle();
	const waiting = q.start(async () => void log.push('waiting ran'), {
		...INTERRUPTIBLE,
		revert: () => void log.push('waiting reverted'),
	});
	const interrupt = q.start(async () => void log.push('interrupt ran'), INTERRUPT);
	assert.equal(await isSettled(waiting), false);
	release.open();
	await assert.rejects(waiting, TransactionAbortedError);
	await Promise.all([running, interrupt]);
	assert.deepEqual(log, ['running ended', 'interrupt ran']);
});

test('an aborted flow that swallows the abort still rejects as aborted and writes nothing more', async () => {
	const q = tinyQ();
	let worked = false;
	const running = q.start(async (transaction) => {
		await untilAborted(transaction).catch(() => {});
		await transaction
			.change(
				() => void (worked = true),
				() => {},
			)
			.catch(() => {});
		return 'committed';
	}, INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(worked, false);
});

test('an aborted flow that throws something else still rejects as aborted', async () => {
	const q = tinyQ();
	const running = q.start(async (transaction) => {
		await untilAborted(transaction).catch(() => {});
		fail('other')();
	}, INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
});

test('an aborted flow that failed with its own error keeps it as the cause; one that failed with the abort rejects with it, and no cause', async () => {
	const q = tinyQ();
	const own = new Error('own');
	const interrupt = async (flow: Flow<never>) => {
		let signal: AbortSignal | undefined;
		const running = q.start((transaction) => {
			signal = transaction.signal;
			return flow(transaction);
		}, INTERRUPTIBLE);
		await settle();
		void q.start(async () => {}, INTERRUPT);
		return { error: await running.catch((error: unknown) => error), signal };
	};
	const failed = await interrupt(async (transaction) => {
		await untilAborted(transaction).catch(() => {});
		throw own;
	});
	assert.ok(failed.error instanceof TransactionAbortedError);
	assert.equal(failed.error.cause, own);
	const aborted = await interrupt(untilAborted);
	assert.ok(aborted.error instanceof TransactionAbortedError);
	assert.equal(aborted.error, aborted.signal?.reason);
	assert.equal(aborted.error.cause, undefined);
});

test('a failed rollback of a flow that failed with its own error while aborted keeps both causes', async () => {
	const q = tinyQ();
	const own = new Error('own');
	const running = q.start(async (transaction) => {
		await transaction.change(() => 'written', fail('revert'));
		await untilAborted(transaction).catch(() => {});
		throw own;
	}, INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	const error = await running.catch((error: unknown) => error);
	assert.ok(error instanceof RollbackFailedError);
	assert.ok(error.cause instanceof TransactionAbortedError);
	assert.equal(error.cause.cause, own);
});

test('a pause that ends leaves no abort listener on the signal', async () => {
	const q = tinyQ<number>();
	q.onPause(() => undefined);
	const left = await q.start(async ({ signal, pauseFor }) => {
		for (let pause = 0; pause < 100; pause++) {
			await pauseFor(pause);
		}
		return getEventListeners(signal, 'abort').length;
	}, INTERRUPTIBLE);
	assert.equal(left, 0);
});

test('a pause resolves with the failures that escaped its listeners, in their order', async () => {
	const q = tinyQ<string>();
	assert.deepEqual(await q.start(({ pauseFor }) => pauseFor('pause'), INTERRUPTIBLE), []);
	q.onPause(fail('thrown'));
	q.onPause(() => Promise.reject(new Error('rejected')));
	q.onPause(() => Promise.resolve('fine'));
	const failures = await q.start(({ pauseFor }) => pauseFor('pause'), INTERRUPTIBLE);
	assert.deepEqual(failures.map(String), ['Error: thrown', 'Error: rejected']);
});

test('a pause with no listener, or listeners that return nothing, does not wait', async () => {
	const q = tinyQ<string>();
	const pauseOnce = () =>
		q.start(
			async ({ pauseFor }) =>
				Promise.race([pauseFor('pause').then(() => 'went on'), settle().then(() => 'waited')]),
			INTERRUPTIBLE,
		);
	assert.equal(await pauseOnce(), 'went on');
	q.onPause(() => {});
	assert.equal(await pauseOnce(), 'went on');
});

test("a pause waits for every listener's promise", async () => {
	const q = tinyQ<string>();
	const first = gate();
	const second = gate();
	q.onPause(() => first.opened);
	q.onPause(() => second.opened);
	let wentOn = false;
	const running = q.start(async ({ pauseFor }) => {
		await pauseFor('pause');
		wentOn = true;
	}, INTERRUPTIBLE);
	await settle();
	assert.equal(wentOn, false);
	first.open();
	await settle();
	assert.equal(wentOn, false);
	second.open();
	await running;
	assert.equal(wentOn, true);
});

test('a listener that throws or rejects counts as settled and does not roll back', async () => {
	const q = tinyQ<string>();
	q.onPause(fail('listener threw'));
	q.onPause(async () => fail('listener rejected')());
	let reverted = false;
	const result = await q.start(async ({ change, pauseFor }) => {
		await change(
			() => 'written',
			() => void (reverted = true),
		);
		await pauseFor('pause');
		return 'committed';
	}, INTERRUPTIBLE);
	assert.equal(result, 'committed');
	assert.equal(reverted, false);
});

test('a listener added after the pause arrived does not keep it waiting', async () => {
	const q = tinyQ<string>();
	const first = gate();
	q.onPause(() => first.opened);
	const running = q.start(async ({ pauseFor }) => {
		await pauseFor('pause');
		return 'went on';
	}, INTERRUPTIBLE);
	await settle();
	q.onPause(never);
	first.open();
	assert.equal(await running, 'went on');
});

test('an unsubscribed listener is not asked; the others still are', async () => {
	const q = tinyQ<string>();
	const asked: string[] = [];
	q.onPause(() => void asked.push('first'));
	const unsubscribe = q.onPause(() => {
		asked.push('unsubscribed');
		return never();
	});
	q.onPause(() => void asked.push('third'));
	unsubscribe();
	await q.start(async ({ pauseFor }) => pauseFor('pause'), INTERRUPTIBLE);
	assert.deepEqual(asked, ['first', 'third']);
});

test('a listener registered by another listener during a pause is first called on the next pause', async () => {
	const q = tinyQ<string>();
	const heard: string[] = [];
	let registered = false;
	q.onPause(() => {
		if (!registered) {
			registered = true;
			q.onPause((value) => void heard.push(value));
		}
	});
	await q.start(({ pauseFor }) => pauseFor('first pause'), SILENT);
	assert.deepEqual(heard, []);
	await q.start(({ pauseFor }) => pauseFor('second pause'), SILENT);
	assert.deepEqual(heard, ['second pause']);
});

test('a pause calls every listener before it waits for any of them', async () => {
	const q = tinyQ<string>();
	const first = gate();
	let secondCalled = false;
	q.onPause(() => first.opened);
	q.onPause(() => void (secondCalled = true));
	const running = q.start(({ pauseFor }) => pauseFor('pause'), SILENT);
	await settle();
	assert.equal(secondCalled, true);
	first.open();
	await running;
});

test('a listener that fails beside a slower one, or after an interrupt ended the pause, is not reported as unhandled', async () => {
	const reported = await collectUnhandled(async () => {
		const q = tinyQ<string>();
		const slow = gate();
		const stopSlow = q.onPause(() => slow.opened);
		const stopFailing = q.onPause(async () => fail('failed beside a slow listener')());
		const paused = q.start(({ pauseFor }) => pauseFor('pause'), INTERRUPTIBLE);
		await sleep(5);
		slow.open();
		assert.equal((await paused).length, 1);
		stopSlow();
		stopFailing();

		const late = gate();
		q.onPause(never);
		q.onPause(async () => {
			await late.opened;
			fail('failed after the interrupt')();
		});
		const interrupted = q.start(({ pauseFor }) => pauseFor('pause'), INTERRUPTIBLE);
		await settle();
		void q.start(async () => {}, INTERRUPT);
		await assert.rejects(interrupted, TransactionAbortedError);
		late.open();
	});
	assert.deepEqual(reported, []);
});

test('the paused value reaches the listener untouched, whatever its type', async () => {
	const q = tinyQ<unknown>();
	const values: unknown[] = [{ kind: 'saving', item: { id: 1 } }, undefined, null, 0, 'text', [1, 2], () => {}];
	const received: unknown[] = [];
	q.onPause((value) => void received.push(value));
	await q.start(async ({ pauseFor }) => {
		for (const value of values) {
			await pauseFor(value);
		}
	}, INTERRUPTIBLE);
	assert.equal(received.length, values.length);
	values.forEach((value, index) => assert.equal(received[index], value));
});

test('an abort ends the pause and the transaction rolls back', async () => {
	const q = tinyQ<string>();
	q.onPause(never);
	const reverted: string[] = [];
	let paused: Promise<unknown[]> | undefined;
	const running = q.start(async ({ change, pauseFor }) => {
		await change(
			() => 'written',
			(result) => void reverted.push(result),
		);
		paused = pauseFor('pause');
		await paused;
	}, INTERRUPTIBLE);
	await settle();
	const interrupt = q.start(async () => [...reverted], INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	assert.ok(paused);
	await assert.rejects(paused, TransactionAbortedError);
	assert.deepEqual(await interrupt, ['written']);
});

test("a listener receives the paused transaction's abort signal, which an interrupt aborts", async () => {
	const q = tinyQ<string>();
	let given: AbortSignal | undefined;
	q.onPause((_, signal) => {
		given = signal;
		return never();
	});
	let own: AbortSignal | undefined;
	const running = q.start(async ({ signal, pauseFor }) => {
		own = signal;
		await pauseFor('pause');
	}, INTERRUPTIBLE);
	await settle();
	assert.ok(own);
	assert.equal(given, own);
	assert.equal(given.aborted, false);
	void q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	assert.equal(given.aborted, true);
});

test('an interrupt started while a listener is being called ends the pause, whether the flow paused before or after its first await', async () => {
	for (const early of [true, false]) {
		const q = tinyQ<string>();
		let interrupt: Promise<void> | undefined;
		q.onPause(() => void (interrupt ??= q.start(async () => {}, INTERRUPT)));
		q.onPause(never);
		const running = q.start(async ({ pauseFor }) => {
			if (!early) {
				await settle();
			}
			await pauseFor('pause');
		}, INTERRUPTIBLE);
		const outcome = await Promise.race([
			running.then(
				() => 'went on',
				(error) => error,
			),
			sleep(500, 'still waiting'),
		]);
		assert.ok(outcome instanceof TransactionAbortedError, `paused ${early ? 'before' : 'after'}: ${String(outcome)}`);
		await interrupt;
	}
});

test('a transaction a listener starts without waiting for it runs after the paused one, whether the flow paused before or after its first await', async () => {
	for (const early of [true, false]) {
		const q = tinyQ<string>();
		const log: string[] = [];
		let started: Promise<void> | undefined;
		q.onPause(() => void (started = q.start(async () => void log.push('started ran'), INTERRUPTIBLE)));
		await q.start(async ({ pauseFor }) => {
			if (!early) {
				await settle();
			}
			await pauseFor('pause');
			log.push('paused ended');
		}, INTERRUPTIBLE);
		assert.ok(started);
		await assert.doesNotReject(started, `paused ${early ? 'before' : 'after'}`);
		assert.deepEqual(log, ['paused ended', 'started ran']);
	}
});

test('a pause after an abort the flow swallowed rejects at once as aborted', async () => {
	const q = tinyQ<string>();
	q.onPause(never);
	let paused: unknown;
	const running = q.start(async (transaction) => {
		await untilAborted(transaction).catch(() => {});
		paused = await Promise.race([
			transaction.pauseFor('pause').then(
				() => 'went on',
				(error: unknown) => error,
			),
			sleep(500, 'waited'),
		]);
	}, INTERRUPTIBLE);
	await settle();
	void q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	assert.ok(paused instanceof TransactionAbortedError, String(paused));
});

test('abortWhenQueueBusy is aborted at once while a non-silent transaction runs or waits', async () => {
	const q = tinyQ();
	const releaseSilent = gate();
	const silent = q.start(() => releaseSilent.opened, SILENT);
	await settle();
	const waiting = q.start(async () => {}, UNINTERRUPTIBLE);
	assert.equal(q.abortWhenQueueBusy().aborted, true, 'while one waits');
	releaseSilent.open();
	await Promise.all([silent, waiting]);
	assert.equal(q.abortWhenQueueBusy().aborted, false);
	const release = gate();
	const running = q.start(() => release.opened, UNINTERRUPTIBLE);
	await settle();
	assert.equal(q.abortWhenQueueBusy().aborted, true, 'while one runs');
	release.open();
	await running;
	assert.equal(q.abortWhenQueueBusy().aborted, false);
});

test('abortWhenQueueBusy taken while idle is aborted when a non-silent transaction starts', async () => {
	const q = tinyQ();
	const busy = q.abortWhenQueueBusy();
	assert.equal(busy.aborted, false);
	const running = q.start(async () => {}, UNINTERRUPTIBLE);
	assert.equal(busy.aborted, true);
	await running;
});

test('a transaction started when abortWhenQueueBusy aborts runs after the one that made the queue busy', async () => {
	const q = tinyQ();
	const log: string[] = [];
	let second: Promise<void> | undefined;
	q.abortWhenQueueBusy().addEventListener('abort', () => {
		second = q.start(async () => void log.push('second'), UNINTERRUPTIBLE);
	});
	await q.start(async () => void log.push('first'), UNINTERRUPTIBLE);
	assert.ok(second);
	await second;
	assert.deepEqual(log, ['first', 'second']);
});

test('silent transactions never abort abortWhenQueueBusy', async () => {
	const q = tinyQ();
	const busy = q.abortWhenQueueBusy();
	const release = gate();
	const running = q.start(() => release.opened, SILENT);
	const waiting = q.start(async () => {}, SILENT);
	await settle();
	assert.equal(busy.aborted, false);
	assert.equal(q.abortWhenQueueBusy().aborted, false);
	release.open();
	await Promise.all([running, waiting]);
	assert.equal(busy.aborted, false);
});

test('abortWhenQueueBusy stays aborted until the last of two queued non-silent transactions ends', async () => {
	const q = tinyQ();
	const release = gate();
	const first = q.start(async () => {}, UNINTERRUPTIBLE);
	const second = q.start(() => release.opened, UNINTERRUPTIBLE);
	await first;
	assert.equal(q.abortWhenQueueBusy().aborted, true);
	release.open();
	await second;
	assert.equal(q.abortWhenQueueBusy().aborted, false);
});

test('the queue is free again after a non-silent transaction failed, was interrupted, or was aborted while waiting', async () => {
	const q = tinyQ();
	await assert.rejects(q.start(async () => fail('no')(), INTERRUPTIBLE), /no/);
	assert.equal(q.abortWhenQueueBusy().aborted, false, 'after a failure');
	const running = q.start(untilAborted, INTERRUPTIBLE);
	await settle();
	const waiting = q.start(async () => {}, INTERRUPTIBLE);
	const interrupt = q.start(async () => {}, INTERRUPT);
	await assert.rejects(running, TransactionAbortedError);
	await assert.rejects(waiting, TransactionAbortedError);
	await interrupt;
	assert.equal(q.abortWhenQueueBusy().aborted, false, 'after an interrupt');
});

test('an interrupt does not abort the signal of a transaction that already committed or rolled back', async () => {
	const q = tinyQ();
	const kept: AbortSignal[] = [];
	await q.start(async ({ signal }) => void kept.push(signal), INTERRUPTIBLE);
	await assert.rejects(
		q.start(async ({ signal }) => {
			kept.push(signal);
			fail('no')();
		}, INTERRUPTIBLE),
		/no/,
	);
	await q.start(async () => {}, INTERRUPT);
	assert.deepEqual(
		kept.map((signal) => signal.aborted),
		[false, false],
	);
});

test('two queues do not share turns, interrupts, busy state, listeners or the nested-start guard', async () => {
	const a = tinyQ<string>();
	const b = tinyQ<string>();
	const heard: string[] = [];
	b.onPause((value) => void heard.push(value));
	const release = gate();
	const idleB = b.abortWhenQueueBusy();
	const heldOnB = b.start(() => release.opened, { ...SILENT, isInterruptible: true });
	await settle();
	let fromFlow: Promise<string> | undefined;
	const onA = await a.start(async ({ pauseFor }) => {
		fromFlow = b.start(async () => 'ran on b', SILENT);
		await pauseFor('from a');
		return 'ran on a';
	}, INTERRUPT);
	assert.equal(onA, 'ran on a');
	assert.equal(idleB.aborted, false);
	assert.deepEqual(heard, []);
	release.open();
	await heldOnB;
	assert.ok(fromFlow);
	assert.equal(await Promise.race([fromFlow, sleep(500, 'timed out')]), 'ran on b');
});

test("a start from a flow's synchronous part rejects with NestedTransactionError and changes nothing", async () => {
	const q = tinyQ();
	const idle = q.abortWhenQueueBusy();
	let nestedRan = false;
	let nested: Promise<void> | undefined;
	const result = await q.start(
		async () => {
			nested = q.start(async () => void (nestedRan = true), INTERRUPT);
			return 'committed';
		},
		{ ...SILENT, isInterruptible: true },
	);
	assert.equal(result, 'committed');
	assert.ok(nested);
	await assert.rejects(Promise.race([nested, sleep(500)]), NestedTransactionError);
	assert.equal(nestedRan, false);
	assert.equal(idle.aborted, false);
	assert.equal(q.abortWhenQueueBusy().aborted, false);
});

test("a start from a change's work, a revert or the revert option rejects with NestedTransactionError", async () => {
	const q = tinyQ();
	const nested: Promise<unknown>[] = [];
	const startNested = () => void nested.push(q.start(async () => {}, INTERRUPT));
	const rolledBack = q.start(
		async ({ change }) => {
			await settle();
			await change(startNested, startNested);
			fail('no')();
		},
		{ ...INTERRUPTIBLE, revert: startNested },
	);
	await assert.rejects(rolledBack, /no/);
	assert.equal(nested.length, 3);
	for (const start of nested) {
		await assert.rejects(Promise.race([start, sleep(500)]), NestedTransactionError);
	}
});

test("a start later in a flow's synchronous part is still refused after a change was made in it", async () => {
	const q = tinyQ();
	let nested: Promise<void> | undefined;
	await q.start(async ({ change }) => {
		void change(
			() => 'written',
			() => {},
		);
		nested = q.start(async () => {}, INTERRUPT);
	}, INTERRUPTIBLE);
	assert.ok(nested);
	await assert.rejects(Promise.race([nested, sleep(500)]), NestedTransactionError);
});

test("a start made in a flow after its first await is not refused: it waits behind the flow's turn", async () => {
	const q = tinyQ();
	const log: string[] = [];
	let nested: Promise<string> | undefined;
	await q.start(async () => {
		await settle();
		nested = q.start(async () => {
			log.push('nested ran');
			return 'nested';
		}, INTERRUPTIBLE);
		log.push('flow ended');
	}, INTERRUPTIBLE);
	assert.ok(nested);
	assert.equal(await Promise.race([nested, sleep(500, 'timed out')]), 'nested');
	assert.deepEqual(log, ['flow ended', 'nested ran']);
});

test('each error is named after its class, none extends another, and RollbackFailedError is an AggregateError', () => {
	const errors = [
		new TransactionAbortedError(),
		new RollbackFailedError([], undefined),
		new TransactionEndedError(),
		new NestedTransactionError(),
	];
	for (const error of errors) {
		assert.equal(error.name, error.constructor.name);
		assert.equal(errors.filter((other) => other instanceof error.constructor).length, 1);
	}
	assert.ok(errors[1] instanceof AggregateError);
});

/** Checked by the type check, never called: the options and their flags are required, and a flow returns a promise. */
export function typeChecks(q: TinyQ<string>): void {
	// @ts-expect-error canInterrupt is required
	void q.start(async () => {}, { isInterruptible: true, isSilent: false });
	// @ts-expect-error isInterruptible is required
	void q.start(async () => {}, { canInterrupt: true, isSilent: false });
	// @ts-expect-error isSilent is required
	void q.start(async () => {}, { canInterrupt: true, isInterruptible: true });
	// @ts-expect-error the options are required
	void q.start(async () => {});
	// @ts-expect-error a flow returns a promise
	void q.start(() => 5, SILENT);
	const flow: Flow<number, string> = async (transaction: Transaction<string>) => (await transaction.pauseFor('pause')).length;
	const listener: PauseListener<string> = (value, signal) => value.length + Number(signal.aborted);
	void q.start(flow, SILENT);
	q.onPause(listener);
}
