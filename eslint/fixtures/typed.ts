import type { Flow, PauseListener } from 'tinyq-ts';
import { queue } from './helpers';

const options = { canInterrupt: false, isInterruptible: false, isSilent: true };

export const typedFlow: Flow<void> = async () => {
	await queue.start(async () => {}, options);
};

export const typedSave: () => Promise<void> = async () => {
	await queue.start(async () => {}, options);
};

export const typedListener: PauseListener = async () => {
	await queue.start(async () => {}, options);
};
