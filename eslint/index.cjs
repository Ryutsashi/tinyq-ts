'use strict';

const TINYQ_FILE = /(^|\/)tinyq(\.d)?\.ts$/;

/** @type {import('eslint').Rule.RuleModule} */
const noNestedStart = {
	meta: {
		type: 'problem',
		docs: { description: 'Disallow starting a tinyQ transaction inside a turn, where it waits for that turn to end forever' },
		schema: [],
		messages: {
			nested: 'A transaction started inside a turn on its own queue waits for that turn to end, so awaiting it would never finish.',
			nestedInCallback:
				'This callback may run during the turn; a transaction started then on its own queue waits for that turn to end, so awaiting it would never finish.',
			nestedThrough:
				'A transaction started inside a turn ({{calls}}) on its own queue waits for that turn to end, so awaiting it would never finish.',
			listener:
				'This pause listener may wait for a transaction on its own queue, which waits for the paused one, so the pause may never end.',
			listenerThrough:
				'This pause listener may wait for a transaction on its own queue ({{calls}}), which waits for the paused one, so the pause may never end.',
		},
	},
	create(context) {
		const services = context.sourceCode.parserServices;
		if (!services?.program) {
			throw new Error('tinyq/no-nested-start needs type information: set parserOptions.project or projectService');
		}
		// The TypeScript typescript-eslint built the program with: from the settings, else the one installed where ESLint runs.
		const ts = context.settings.tinyq?.typescript ?? require(require.resolve('typescript', { paths: [context.cwd] }));
		// A different TypeScript numbers node kinds differently, and the rule would silently find nothing.
		if (services.esTreeNodeToTSNodeMap.get(context.sourceCode.ast).kind !== ts.SyntaxKind.SourceFile) {
			throw new Error(
				`tinyq/no-nested-start loaded TypeScript ${ts.version}, which isn't the one the parser uses: pass the parser's as settings: { tinyq: { typescript } }`,
			);
		}
		const checker = services.program.getTypeChecker();
		const flows = new Set();
		const listeners = new Set();
		const reached = new Map();
		const flowParams = new Map();

		const declarationOf = (call) => checker.getResolvedSignature(call)?.declaration;

		/** The name of the method when it's one of the TinyQ or Transaction interfaces declared in tinyQ's own file. */
		function tinyQMethod(declaration) {
			return declaration &&
				ts.isMethodSignature(declaration) &&
				ts.isInterfaceDeclaration(declaration.parent) &&
				['TinyQ', 'Transaction'].includes(declaration.parent.name.text) &&
				TINYQ_FILE.test(declaration.getSourceFile().fileName)
				? declaration.name.getText()
				: undefined;
		}

		const isStart = (declaration) => tinyQMethod(declaration) === 'start';
		const isOnPause = (declaration) => tinyQMethod(declaration) === 'onPause';

		/** The code of the object literal's property: its value, or the method itself. */
		function propertyOf(object, key) {
			const property =
				object && ts.isObjectLiteralExpression(object)
					? object.properties.findLast(({ name }) => name?.getText() === key)
					: undefined;
			if (!property) {
				return undefined;
			}
			if (ts.isPropertyAssignment(property)) {
				return property.initializer;
			}
			if (ts.isShorthandPropertyAssignment(property)) {
				return property.name;
			}
			return ts.isMethodDeclaration(property) ? property : undefined;
		}

		/**
		 * The code the tinyQ call runs inside a turn: a start's flow and revert option, a change's work and revert, an onPause
		 * listener.
		 */
		function turnCode(call, declaration) {
			const [first, second] = call.arguments;
			switch (tinyQMethod(declaration)) {
				case 'start':
					return [first, propertyOf(second, 'revert')].filter(Boolean);
				case 'change':
					return [first, second].filter(Boolean);
				case 'onPause':
					return [first];
				default:
					return [];
			}
		}

		/** The declaration when it's a function of the project, with its code. */
		function ownFunction(declaration) {
			if (!declaration || !ts.isFunctionLike(declaration) || !declaration.body) {
				return undefined;
			}
			const file = declaration.getSourceFile();
			return file.isDeclarationFile || file.fileName.includes('/node_modules/') ? undefined : declaration;
		}

		/** The function a const or class field given by name holds, also through an import, when its declared type hides it. */
		function boundFunction(node) {
			const name = ts.isPropertyAccessExpression(node) ? node.name : node;
			let symbol = ts.isIdentifier(name) ? symbolOf(name) : undefined;
			if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
				symbol = checker.getAliasedSymbol(symbol);
			}
			const initializer = symbol?.valueDeclaration?.initializer;
			return initializer && ts.isFunctionLike(initializer) ? initializer : undefined;
		}

		/** The function of the project the call runs. */
		const calledFunction = (call, declaration) => ownFunction(declaration) ?? ownFunction(boundFunction(call.expression));

		/** Visits the calls under the node until one returns a value, and returns that value. */
		function searchCalls(node, visit) {
			return ts.forEachChild(node, function next(child) {
				return (ts.isCallExpression(child) && visit(child)) || ts.forEachChild(child, next);
			});
		}

		function nameOf(fn) {
			const { parent } = fn;
			const bound = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent);
			const name = fn.name ?? (bound ? parent.name : undefined);
			return name ? name.getText() : '(anonymous)';
		}

		/** Whether the listener waits for the node: awaits it, returns it, or chains it into what it awaits or returns. */
		function waitsFor(listener, node) {
			let outer = node.parent;
			while (outer !== listener) {
				if (ts.isAwaitExpression(outer) || ts.isReturnStatement(outer)) {
					outer = ts.findAncestor(outer, ts.isFunctionLike);
				} else if (ts.isExpression(outer) && !ts.isVoidExpression(outer)) {
					outer = outer.parent;
				} else {
					return false;
				}
			}
			return true;
		}

		/** The names from the function to a tinyQ start it reaches, or, from a listener, one it waits for; else undefined. */
		function reach(fn, visited, listener = false) {
			visited.add(fn);
			const rest = searchCalls(fn, (call) => {
				if (listener && !waitsFor(fn, call)) {
					return undefined;
				}
				const declaration = declarationOf(call);
				if (isStart(declaration)) {
					return ['start'];
				}
				const next = calledFunction(call, declaration);
				return next && !visited.has(next) ? reach(next, visited) : undefined;
			});
			return rest && [nameOf(fn), ...rest];
		}

		function callsToStart(fn) {
			if (!reached.has(fn)) {
				reached.set(fn, reach(fn, new Set()));
			}
			return reached.get(fn);
		}

		/**
		 * Where the function's parameters hold code it runs inside a turn: the parameters, or properties of a destructured one,
		 * it gives to a tinyQ call as such code or calls inside it; each with whether that code is a pause listener.
		 */
		function flowParamsOf(fn) {
			if (!flowParams.has(fn)) {
				const paths = new Map();
				fn.parameters.forEach(({ name }, index) => {
					if (ts.isIdentifier(name)) {
						paths.set(checker.getSymbolAtLocation(name), { index });
						return;
					}
					for (const element of ts.isObjectBindingPattern(name) ? name.elements : []) {
						if (ts.isIdentifier(element.name)) {
							const key = (element.propertyName ?? element.name).getText();
							paths.set(checker.getSymbolAtLocation(element.name), { index, key });
						}
					}
				});
				const found = new Map();
				searchCalls(fn, (call) => {
					const declaration = declarationOf(call);
					const add = (node) => {
						const path = ts.isIdentifier(node) && paths.get(symbolOf(node));
						if (path) {
							found.set(path, isOnPause(declaration));
						}
					};
					for (const code of turnCode(call, declaration)) {
						add(code);
						if (ts.isFunctionLike(code)) {
							searchCalls(code, (inner) => void add(inner.expression));
						}
					}
					return undefined;
				});
				flowParams.set(fn, found);
			}
			return flowParams.get(fn);
		}

		function symbolOf(identifier) {
			const { parent } = identifier;
			return ts.isShorthandPropertyAssignment(parent)
				? checker.getShorthandAssignmentValueSymbol(parent)
				: checker.getSymbolAtLocation(identifier);
		}

		/** Marks the flow or pause listener when it's in this file; else follows it, as its code isn't linted here. */
		function addFlow(node, file, listener) {
			if (!node) {
				return;
			}
			const declaration = ts.isFunctionLike(node) ? node : checker.getTypeAtLocation(node).getCallSignatures()[0]?.declaration;
			const fn = ownFunction(declaration) ?? ownFunction(boundFunction(node));
			if (!fn) {
				return;
			}
			if (fn.getSourceFile() === file) {
				(listener ? listeners : flows).add(fn);
				return;
			}
			const calls = listener ? reach(fn, new Set(), true) : callsToStart(fn);
			if (calls) {
				context.report({
					node: services.tsNodeToESTreeNodeMap.get(node),
					messageId: listener ? 'listenerThrough' : 'nestedThrough',
					data: { calls: calls.join(' → ') },
				});
			}
		}

		/** Whether the function is called where it's written, as in `(async () => { ... })()`. */
		function isCalledNow(fn) {
			let node = fn;
			while (ts.isParenthesizedExpression(node.parent)) {
				node = node.parent;
			}
			return ts.isCallExpression(node.parent) && node.parent.expression === node;
		}

		/**
		 * Whether the node runs inside a flow of this file, directly or from a callback made there, or is waited for by a pause
		 * listener of this file.
		 */
		function placeOf(node) {
			let messageId = 'nested';
			for (let outer = node.parent; outer; outer = outer.parent) {
				if (flows.has(outer)) {
					return messageId;
				}
				if (listeners.has(outer)) {
					return waitsFor(outer, node) ? 'listener' : undefined;
				}
				if (ts.isFunctionLike(outer) && !isCalledNow(outer)) {
					messageId = 'nestedInCallback';
				}
			}
			return undefined;
		}

		return {
			Program(program) {
				const file = services.esTreeNodeToTSNodeMap.get(program);
				searchCalls(file, (call) => {
					const declaration = declarationOf(call);
					for (const code of turnCode(call, declaration)) {
						addFlow(code, file, isOnPause(declaration));
					}
					const fn = calledFunction(call, declaration);
					for (const [{ index, key }, listener] of fn ? flowParamsOf(fn) : []) {
						const argument = call.arguments[index];
						addFlow(key ? propertyOf(argument, key) : argument, file, listener);
					}
					return undefined;
				});
			},
			CallExpression(node) {
				const call = services.esTreeNodeToTSNodeMap.get(node);
				const messageId = placeOf(call);
				if (!messageId) {
					return;
				}
				const declaration = declarationOf(call);
				if (isStart(declaration)) {
					context.report({ node: node.callee, messageId });
					return;
				}
				const fn = calledFunction(call, declaration);
				// A function that is or sits in a flow of this file has its starts reported where they are.
				const calls = fn && !flows.has(fn) && !placeOf(fn) && callsToStart(fn);
				if (calls) {
					context.report({
						node: node.callee,
						messageId: messageId === 'listener' ? 'listenerThrough' : 'nestedThrough',
						data: { calls: calls.join(' → ') },
					});
				}
			},
		};
	},
};

const { name, version } = require('../package.json');

// Without the version, ESLint's cache keeps results from before a rule change.
module.exports = { meta: { name, version }, rules: { 'no-nested-start': noNestedStart } };
