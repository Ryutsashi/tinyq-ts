import { tinyQ } from 'tinyq-ts';
import { pong } from './cycle';

export const queue = tinyQ();
const options = { canInterrupt: false, isInterruptible: false, isSilent: true };

export async function saveAll(): Promise<void> {
	await saveOne();
}

const saveOne = async (): Promise<void> => {
	await queue.start(async () => {}, options);
};

export async function restoreFlow(): Promise<void> {
	await queue.start(async () => {}, options);
}

export function ping(count: number): void {
	if (count) pong(count - 1);
}

export function restoreLater(): void {
	void queue.start(async () => {}, options);
}
