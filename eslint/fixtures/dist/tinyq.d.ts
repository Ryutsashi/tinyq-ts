// A declaration build of tinyQ, cut to what the rule's tests use.
export interface TinyQ {
	start<T>(flow: () => Promise<T>, options: object): Promise<T>;
}
export declare function tinyQ(): TinyQ;
