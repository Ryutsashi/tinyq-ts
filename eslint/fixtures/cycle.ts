import { ping, queue } from './helpers';

export function pong(count: number): void {
	ping(count);
	void queue.start(async () => {}, { canInterrupt: false, isInterruptible: false, isSilent: true });
}
