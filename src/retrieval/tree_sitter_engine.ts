import * as path from "node:path";
import * as fs from "node:fs";
import { type SymbolDef, type FileTags } from "./tag_extractor";
import { kernelDebug } from "../safety/kernel_debug";

type WtsParser = any;
type WtsLanguage = any;

interface LanguageGrammarSpec {
	wasmFile: string;
	langKey: string;
}

const EXTENSION_TO_GRAMMAR: Record<string, LanguageGrammarSpec> = {
	// TypeScript / TSX
	".ts": { wasmFile: "tree-sitter-typescript.wasm", langKey: "typescript" },
	".tsx": { wasmFile: "tree-sitter-tsx.wasm", langKey: "tsx" },
	// JavaScript / JSX
	".js": { wasmFile: "tree-sitter-javascript.wasm", langKey: "javascript" },
	".jsx": { wasmFile: "tree-sitter-javascript.wasm", langKey: "javascript" },
	".mjs": { wasmFile: "tree-sitter-javascript.wasm", langKey: "javascript" },
	".cjs": { wasmFile: "tree-sitter-javascript.wasm", langKey: "javascript" },
	// Python
	".py": { wasmFile: "tree-sitter-python.wasm", langKey: "python" },
	// Rust
	".rs": { wasmFile: "tree-sitter-rust.wasm", langKey: "rust" },
	// Go
	".go": { wasmFile: "tree-sitter-go.wasm", langKey: "go" },
	// C / C++
	".c": { wasmFile: "tree-sitter-c.wasm", langKey: "c" },
	".h": { wasmFile: "tree-sitter-c.wasm", langKey: "c" },
	".cpp": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	".hpp": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	".cc": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	".cxx": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	".hh": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	".hxx": { wasmFile: "tree-sitter-cpp.wasm", langKey: "cpp" },
	// Java
	".java": { wasmFile: "tree-sitter-java.wasm", langKey: "java" },
	// C#
	".cs": { wasmFile: "tree-sitter-c_sharp.wasm", langKey: "c_sharp" },
	// Bash / Shell
	".sh": { wasmFile: "tree-sitter-bash.wasm", langKey: "bash" },
	".bash": { wasmFile: "tree-sitter-bash.wasm", langKey: "bash" },
	// Ruby
	".rb": { wasmFile: "tree-sitter-ruby.wasm", langKey: "ruby" },
	// PHP
	".php": { wasmFile: "tree-sitter-php.wasm", langKey: "php" },
	// HTML
	".html": { wasmFile: "tree-sitter-html.wasm", langKey: "html" },
	".htm": { wasmFile: "tree-sitter-html.wasm", langKey: "html" },
};

// `.h` is shared by C and C++. A header is parsed as C++ only when it has a C++ marker and the C parse has errors
// that the C++ parse reduces (measured on jq/libuv/ninja/fmt headers: switches no C header, nearly every C++ one).
const CPP_HEADER_MARKER = /^\s*namespace\s+[\w:]*\s*\{|^\s*template\s*<|^\s*class\s+\w+|^\s*(public|private|protected)\s*:|\w::\w|\bconstexpr\b|\btypename\b/m;

// Rust keeps unit tests inside source files. Items under these attributes are test code: #[test], #[cfg(test)],
// #[cfg(all(test, …))], #[rstest], #[<path>::test] (e.g. tokio::test). #[cfg(not(test))] is not.
const RUST_TEST_ATTRIBUTE = /^#\[(?:test\]|cfg\((?:all\()?test\b|rstest\b|[\w:]+::test\b)/;

/** Marks Rust definitions inside an item that carries a test attribute as kind "test" (for source/test separation). */
function markRustTests(root: any, definitions: SymbolDef[]): void {
	const ranges: Array<[number, number]> = [];
	const walk = (node: any) => {
		if (node.type === "attribute_item" && RUST_TEST_ATTRIBUTE.test(node.text.replace(/\s+/g, ""))) {
			let item = node.nextNamedSibling;
			while (item && (item.type === "attribute_item" || item.type === "line_comment" || item.type === "block_comment")) item = item.nextNamedSibling;
			if (item) ranges.push([item.startPosition.row + 1, item.endPosition.row + 1]);
		}
		for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i));
	};
	walk(root);
	for (const def of definitions) {
		if (ranges.some(([start, end]) => def.line >= start && def.line <= end)) def.kind = "test";
	}
}

function countErrorNodes(node: any): number {
	let count = node.type === "ERROR" || (typeof node.isMissing === "function" ? node.isMissing() : node.isMissing) ? 1 : 0;
	for (let i = 0; i < node.childCount; i++) count += countErrorNodes(node.child(i));
	return count;
}

function getGrammarsDir(): string {
	// Root of agent-kernel extension: ../../grammars relative to src/retrieval or dist/retrieval
	const candidate1 = path.join(__dirname, "..", "..", "grammars");
	if (fs.existsSync(candidate1)) return candidate1;
	const candidate2 = path.join(process.cwd(), "grammars");
	if (fs.existsSync(candidate2)) return candidate2;
	return candidate1;
}

function resolveWasmPath(wasmFileName: string): string | null {
	const grammarsDir = getGrammarsDir();
	const target = path.join(grammarsDir, wasmFileName);
	if (fs.existsSync(target)) return target;
	return null;
}

export class TreeSitterEngine {
	private static instance: TreeSitterEngine | null = null;
	private initialized = false;
	private initPromise: Promise<boolean> | null = null;
	private parsers = new Map<string, WtsParser>();
	private languages = new Map<string, WtsLanguage>();
	private ParserClass: any = null;
	private LanguageClass: any = null;
	// Why a grammar could not be used, by language ("*" = the engine itself), so the fallback is reported, not hidden.
	private loadIssues = new Map<string, string>();

	public static getInstance(): TreeSitterEngine {
		if (!TreeSitterEngine.instance) {
			TreeSitterEngine.instance = new TreeSitterEngine();
		}
		return TreeSitterEngine.instance;
	}

	public isSupported(filePath: string): boolean {
		const ext = path.extname(filePath).toLowerCase();
		return ext in EXTENSION_TO_GRAMMAR;
	}

	public getSupportedExtensions(): string[] {
		return Object.keys(EXTENSION_TO_GRAMMAR);
	}

	/** Languages whose grammar could not be used: file not found, failed to load, or the engine failed to start. */
	public getLoadIssues(): Array<{ language: string; extensions: string[]; reason: string }> {
		return [...this.loadIssues].map(([language, reason]) => ({
			language,
			extensions: Object.keys(EXTENSION_TO_GRAMMAR).filter((ext) => language === "*" || EXTENSION_TO_GRAMMAR[ext].langKey === language),
			reason,
		}));
	}

	public async init(): Promise<boolean> {
		if (this.initialized) return true;
		if (this.initPromise) return this.initPromise;

		this.initPromise = (async () => {
			try {
				interface WtsModule {
					Parser?: any;
					Language?: any;
					default?: {
						Parser?: any;
						Language?: any;
					};
				}
				// SAFETY: web-tree-sitter exports its Parser and Language classes either directly
				// or on the default export depending on whether it is imported via CJS or ESM loader.
				const wts = (await import("web-tree-sitter")) as unknown as WtsModule;
				this.ParserClass = wts.Parser || wts.default?.Parser || wts;
				this.LanguageClass = wts.Language || wts.default?.Language;

				let wtsDir = getGrammarsDir();
				const localWtsWasm = path.join(wtsDir, "web-tree-sitter.wasm");
				if (!fs.existsSync(localWtsWasm)) {
					try {
						const pkgPath = require.resolve("web-tree-sitter");
						wtsDir = path.dirname(pkgPath);
					} catch {
						wtsDir = path.join(process.cwd(), "node_modules", "web-tree-sitter");
					}
				}

				await this.ParserClass.init({
					locateFile: (name: string) => path.join(wtsDir, name),
				});

				this.initialized = true;
				return true;
			} catch (e) {
				kernelDebug(`TreeSitterEngine init failed: ${e}`);
				this.loadIssues.set("*", `tree-sitter failed to start: ${String(e).split("\n")[0]}`);
				this.initialized = false;
				return false;
			}
		})();

		return this.initPromise;
	}

	/**
	 * Preload grammars for specific file extensions or common workspace languages.
	 */
	public async loadLanguages(extensions: string[]): Promise<void> {
		await this.init();
		if (!this.initialized || !this.ParserClass || !this.LanguageClass) return;

		const pending: Promise<void>[] = [];
		// C++ headers named .h need the C++ grammar too (see CPP_HEADER_MARKER).
		if (extensions.includes(".h") && !extensions.includes(".hpp")) extensions = [...extensions, ".hpp"];
		for (const ext of extensions) {
			const spec = EXTENSION_TO_GRAMMAR[ext];
			if (!spec) continue;

			if (!this.languages.has(spec.langKey)) {
				const wasmPath = resolveWasmPath(spec.wasmFile);
				if (wasmPath && fs.existsSync(wasmPath)) {
					pending.push(
						this.LanguageClass.load(wasmPath)
							.then((lang: any) => {
								this.languages.set(spec.langKey, lang);
								this.loadIssues.delete(spec.langKey);
							})
							.catch((e: any) => {
								kernelDebug(`Failed to load grammar for ${spec.langKey}: ${e}`);
								this.loadIssues.set(spec.langKey, `grammar failed to load: ${String(e).split("\n")[0]}`);
							}),
					);
				} else {
					this.loadIssues.set(spec.langKey, `grammar file ${spec.wasmFile} not found`);
				}
			}
		}

		if (pending.length > 0) {
			await Promise.all(pending);
		}

		for (const ext of extensions) {
			const spec = EXTENSION_TO_GRAMMAR[ext];
			if (!spec) continue;
			const loadedLang = this.languages.get(spec.langKey);
			if (loadedLang && !this.parsers.has(ext)) {
				const parser = new this.ParserClass();
				parser.setLanguage(loadedLang);
				this.parsers.set(ext, parser);
			}
		}
	}

	/**
	 * Synchronously get an initialized parser if language is already loaded,
	 * or initialize parser if the Language object exists.
	 */
	public getParser(ext: string): WtsParser | null {
		const existing = this.parsers.get(ext);
		if (existing) return existing;

		const spec = EXTENSION_TO_GRAMMAR[ext];
		if (!spec || !this.ParserClass) return null;

		const loadedLang = this.languages.get(spec.langKey);
		if (loadedLang) {
			const parser = new this.ParserClass();
			parser.setLanguage(loadedLang);
			this.parsers.set(ext, parser);
			return parser;
		}
		return null;
	}

	/**
	 * Syntax errors in `content`: ERROR and MISSING nodes (outermost only), with 1-based positions. Both kinds are
	 * needed: a missing `)` can recover with a MISSING node and no ERROR node. Null when no grammar is loaded.
	 */
	public findSyntaxErrors(ext: string, content: string): Array<{ line: number; column: number; endLine: number; missing?: string; text?: string }> | null {
		const parser = this.getParser(ext);
		if (!parser) return null;
		let tree: any = null;
		try {
			tree = parser.parse(content);
			const errors: Array<{ line: number; column: number; endLine: number; missing?: string; text?: string }> = [];
			const visit = (node: any) => {
				const at = { line: node.startPosition.row + 1, column: node.startPosition.column + 1, endLine: node.endPosition.row + 1 };
				if (typeof node.isMissing === "function" ? node.isMissing() : node.isMissing) errors.push({ ...at, missing: node.type });
				else if (node.type === "ERROR") errors.push({ ...at, text: node.text.trim().split("\n")[0].slice(0, 40) });
				else if (node.hasError) for (let i = 0; i < node.childCount; i++) visit(node.child(i));
			};
			visit(tree.rootNode);
			return errors;
		} catch (e) {
			kernelDebug(`TreeSitterEngine findSyntaxErrors error (${ext}): ${e}`);
			return null;
		} finally {
			tree?.delete();
		}
	}

	public extractTags(
		filePath: string,
		content: string,
		options: { includeJsTestBlocks?: boolean; collectReferences?: boolean } = {},
	): FileTags | null {
		const ext = path.extname(filePath).toLowerCase();
		let parser = this.getParser(ext);
		if (!parser) {
			return null;
		}

		let tree: any = null;
		try {
			tree = parser.parse(content);
			if (ext === ".h" && tree.rootNode.hasError && CPP_HEADER_MARKER.test(content)) {
				const cppParser = this.getParser(".hpp");
				const cppTree = cppParser ? cppParser.parse(content) : null;
				if (cppTree && countErrorNodes(cppTree.rootNode) < countErrorNodes(tree.rootNode)) {
					tree.delete();
					tree = cppTree;
				} else {
					cppTree?.delete();
				}
			}
			const root = tree.rootNode;
			const hasSyntaxError = root.hasError;
			const definitions: SymbolDef[] = [];
			const references = new Set<string>();

			function getCleanSignature(node: any): string {
				const body = node.childForFieldName("body");
				let headerText = "";
				if (body) {
					headerText = content.slice(node.startIndex, body.startIndex).trim();
				} else {
					headerText = node.text.split("\n")[0].trim();
				}
				return headerText.replace(/\s*\{$/, "").replace(/\s+/g, " ").trim();
			}

			function visit(node: any, inFunctionScope = false) {
				const type = node.type;

				// --- Python import_from_statement (Aliases) ---
				if (type === "import_from_statement") {
					const modNode = node.childForFieldName("module_name") || node.namedChildren.find((c: any) => c.type === "dotted_name" || c.type === "relative_import");
					let modName = modNode ? modNode.text.replace(/^\.+/, "") : undefined;
					function findAliases(n: any) {
						if (n.type === "aliased_import") {
							const orig = n.childForFieldName("name")?.text;
							const alias = n.childForFieldName("alias")?.text;
							if (orig && alias) {
								definitions.push({
									name: alias,
									kind: "alias",
									signature: `${alias} = ${orig}`,
									line: n.startPosition.row + 1,
									endLine: n.endPosition.row + 1,
									aliasedFrom: {
										module: modName,
										originalName: orig,
									},
								});
							}
							return;
						}
						for (const c of n.namedChildren) findAliases(c);
					}
					findAliases(node);
					return;
				}

				// Reject declarations inside function/method bodies (prevents local variables and closures from leaking into repo symbols)
				if (inFunctionScope) {
					return;
				}

				// --- TypeScript / JavaScript / TSX ---
				if (type === "function_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "function",
							signature: getCleanSignature(node).replace(/^export\s+/, ""),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					// Stop traversal into function body
					return;
				}
				if (type === "class_declaration" || type === "abstract_class_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "class",
							signature: getCleanSignature(node).replace(/^export\s+/, ""),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					// Traverse class members, but NOT function scope yet
					const body = node.childForFieldName("body");
					if (body) {
						for (const member of body.namedChildren) {
							visit(member, false);
						}
					}
					return;
				}
				if (type === "ambient_declaration") {
					// Unwrap ambient_declaration (e.g. declare function foo(), declare const X)
					for (const child of node.namedChildren) {
						visit(child, inFunctionScope);
					}
					return;
				}
				if (type === "function_signature") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "function",
							signature: getCleanSignature(node).replace(/^export\s+/, "").replace(/^declare\s+/, ""),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "interface_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "interface",
							signature: getCleanSignature(node).replace(/^export\s+/, ""),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					const body = node.childForFieldName("body");
					if (body) {
						for (const member of body.namedChildren) {
							visit(member, false);
						}
					}
					return;
				}
				if (type === "method_signature" || type === "abstract_method_signature") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "method",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "type_alias_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "type",
							signature: `type ${nameNode.text}`,
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "enum_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "enum",
							signature: `enum ${nameNode.text}`,
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "method_definition") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "method",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					// Method definition has been recorded; do not traverse inside method body
					return;
				}
				if ((type === "lexical_declaration" || type === "variable_declaration") && (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs")) {
					// Only top-level variable declarations (in program or export statement)
					const isTopLevel = node.parent?.type === "program" || node.parent?.type === "export_statement";
					if (isTopLevel) {
						for (const child of node.namedChildren) {
							if (child.type === "variable_declarator") {
								const nameNode = child.childForFieldName("name");
								const valueNode = child.childForFieldName("value");
								if (nameNode) {
									const isFn = valueNode && (valueNode.type === "arrow_function" || valueNode.type === "function");
									const isAllUpper = /^[A-Z0-9_]{2,}$/.test(nameNode.text);
									let kind: "function" | "constant" | "variable" = "variable";
									if (isFn) {
										kind = "function";
									} else if (isAllUpper) {
										kind = "constant";
									}
									definitions.push({
										name: nameNode.text,
										kind,
										signature: getCleanSignature(node).replace(/^export\s+/, ""),
										line: node.startPosition.row + 1,
										endLine: node.endPosition.row + 1,
									});
								}
							}
						}
					}
					return;
				}

				// --- Python ---
				if (type === "function_definition" && (ext === ".py")) {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						let isMethod = false;
						let p = node.parent;
						while (p) {
							if (p.type === "class_definition") {
								isMethod = true;
								break;
							}
							p = p.parent;
						}
						definitions.push({
							name: nameNode.text,
							kind: isMethod ? "method" : "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "decorated_definition" && (ext === ".py")) {
					// Unwrap python decorator to find inner function or class definition
					const defNode = node.childForFieldName("definition") || node.namedChildren.find((c: any) => c.type === "function_definition" || c.type === "class_definition");
					if (defNode) {
						visit(defNode, inFunctionScope);
					}
					return;
				}
				if (type === "class_definition" && (ext === ".py")) {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "class",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					const body = node.childForFieldName("body");
					if (body) {
						for (const member of body.namedChildren) {
							visit(member, false);
						}
					}
					return;
				}
				if (type === "expression_statement" && (ext === ".py")) {
					// Expression statements in Python do not define repository symbols
					return;
				}

				// --- Rust ---
				if (type === "function_item") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						const isMethod = node.parent && node.parent.type === "declaration_list" && node.parent.parent && node.parent.parent.type === "impl_item";
						definitions.push({
							name: nameNode.text,
							kind: isMethod ? "method" : "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "struct_item" || type === "enum_item" || type === "trait_item") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: type === "enum_item" ? "enum" : "class",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					const body = node.childForFieldName("body") || node.namedChildren.find((c: any) => c.type === "declaration_list");
					if (body) {
						for (const member of body.namedChildren) {
							if (member.type === "function_signature_item" || member.type === "function_item") {
								const mName = member.childForFieldName("name");
								if (mName) {
									definitions.push({
										name: mName.text,
										kind: "method",
										signature: getCleanSignature(member),
										line: member.startPosition.row + 1,
										endLine: member.endPosition.row + 1,
									});
								}
							}
						}
					}
					return;
				}
				if (type === "type_item") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "type",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "const_item" || type === "static_item") {
					const isTopLevel = node.parent?.type === "source_file" || node.parent?.type === "declaration_list";
					if (isTopLevel) {
						const nameNode = node.childForFieldName("name");
						if (nameNode) {
							definitions.push({
								name: nameNode.text,
								kind: type === "const_item" ? "constant" : "variable",
								signature: getCleanSignature(node),
								line: node.startPosition.row + 1,
								endLine: node.endPosition.row + 1,
							});
						}
					}
					return;
				}

				// --- Go ---
				if (type === "function_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "method_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "method",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "type_declaration") {
					for (const child of node.namedChildren) {
						if (child.type === "type_spec") {
							const nameNode = child.childForFieldName("name");
							const typeNode = child.childForFieldName("type") || child.namedChildren.find((c: any) => c.type === "interface_type" || c.type === "struct_type");
							const isInterface = typeNode && typeNode.type === "interface_type";
							if (nameNode) {
								definitions.push({
									name: nameNode.text,
									kind: isInterface ? "interface" : "class",
									signature: getCleanSignature(child),
									line: child.startPosition.row + 1,
									endLine: child.endPosition.row + 1,
								});
							}
							if (isInterface && typeNode) {
								for (const elem of typeNode.namedChildren) {
									if (elem.type === "method_elem") {
										const mName = elem.childForFieldName("name");
										if (mName) {
											definitions.push({
												name: mName.text,
												kind: "method",
												signature: getCleanSignature(elem),
												line: elem.startPosition.row + 1,
												endLine: elem.endPosition.row + 1,
											});
										}
									}
								}
							}
						}
					}
					return;
				}

				// --- C / C++ ---
				if (type === "function_definition" && (ext === ".c" || ext === ".cpp" || ext === ".h" || ext === ".hpp" || ext === ".cc" || ext === ".cxx" || ext === ".hh" || ext === ".hxx")) {
					let isMethod = false;
					let p = node.parent;
					while (p) {
						if (p.type === "class_specifier" || p.type === "struct_specifier") {
							isMethod = true;
							break;
						}
						p = p.parent;
					}
					const declarator = node.childForFieldName("declarator");
					let name = "";
					if (declarator) {
						if (declarator.type === "identifier" || declarator.type === "field_identifier") {
							name = declarator.text;
						} else {
							const idNode = declarator.childForFieldName("declarator") || declarator.namedChildren.find((c: any) => c.type === "identifier" || c.type === "field_identifier");
							if (idNode) {
								name = idNode.text;
							} else {
								name = declarator.text.split("(")[0].trim();
							}
						}
					}
					if (name) {
						definitions.push({
							name: name.replace(/^[*&]+/, "").trim(),
							kind: isMethod ? "method" : "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "class_specifier" || type === "struct_specifier") {
					const nameNode = node.childForFieldName("name");
					const body = node.childForFieldName("body");
					// Without a body this is a type reference (`struct foo *p`) or forward declaration, not a definition.
					if (nameNode && body) {
						definitions.push({
							name: nameNode.text,
							kind: "class",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					if (body) {
						for (const member of body.namedChildren) {
							visit(member, false);
						}
					}
					return;
				}

				// --- Java / C# ---
				if (type === "constructor_declaration" || type === "method_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "method",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if (type === "enum_declaration" && (ext === ".cs" || ext === ".java")) {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "enum",
							signature: `enum ${nameNode.text}`,
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}

				// --- Ruby ---
				if (type === "method" || type === "singleton_method") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						let isMethod = false;
						let p = node.parent;
						while (p) {
							if (p.type === "class" || p.type === "module") {
								isMethod = true;
								break;
							}
							p = p.parent;
						}
						definitions.push({
							name: nameNode.text,
							kind: isMethod ? "method" : "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}
				if ((type === "class" || type === "module") && ext === ".rb") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "class",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					const body = node.childForFieldName("body");
					if (body) {
						for (const member of body.namedChildren) {
							visit(member, false);
						}
					}
					return;
				}

				// --- PHP ---
				if (type === "method_declaration") {
					const nameNode = node.childForFieldName("name");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "method",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}

				// --- Bash ---
				if (type === "function_definition" && (ext === ".sh" || ext === ".bash")) {
					const nameNode = node.childForFieldName("name") || node.namedChildren.find((c: any) => c.type === "word");
					if (nameNode) {
						definitions.push({
							name: nameNode.text,
							kind: "function",
							signature: getCleanSignature(node),
							line: node.startPosition.row + 1,
							endLine: node.endPosition.row + 1,
						});
					}
					return;
				}

				// --- Imports / Exports Aliases (TS/JS) ---
				// An export with a declaration or default value (`export function f() {…}`) spans the whole
				// body, where any "x as y" text is not an alias; only clause-style statements carry aliases.
				const isAliasStatement =
					type === "import_statement" ||
					(type === "export_statement" && !node.childForFieldName("declaration") && !node.childForFieldName("value"));
				if (isAliasStatement) {
					const text = node.text;
					if (text.includes(" as ")) {
						const asMatch = text.match(/\b([a-zA-Z0-9_]+)\s+as\s+([a-zA-Z0-9_]+)\b/);
						if (asMatch) {
							const modMatch = text.match(/from\s*['"]([^'"]+)['"]/);
							definitions.push({
								name: asMatch[2],
								kind: "alias",
								signature: text.split("\n")[0].trim(),
								line: node.startPosition.row + 1,
								endLine: node.endPosition.row + 1,
								aliasedFrom: {
									module: modMatch ? modMatch[1] : undefined,
									originalName: asMatch[1],
								},
							});
						}
					}
				}

				for (const child of node.namedChildren) {
					visit(child, false);
				}
			}

			visit(root, false);

			// For JS/TS test files, extract top-level describe/it/test/suite blocks from the same AST
			// instead of re-parsing the file in search_chunker.
			if (options.includeJsTestBlocks && (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx")) {
				for (let i = 0; i < root.childCount; i++) {
					const child = root.child(i);
					if (child.type !== "expression_statement") continue;
					let expr = child.firstNamedChild;
					let callee: any = null;
					let argsNode: any = null;
					while (expr && expr.type === "call_expression") {
						const fn = expr.childForFieldName("function");
						const args = expr.childForFieldName("arguments");
						if (args && !argsNode) argsNode = args;
						if (fn) {
							callee = fn;
							if (fn.type === "call_expression") {
								expr = fn;
							} else {
								break;
							}
						} else {
							break;
						}
					}
					if (!callee) continue;
					const calleeText = callee.text;
					const match = calleeText.match(/^(?:(?:suite|describe|context|it|test)(?:\.(?:only|skip|each|todo|concurrent|serial))?)/);
					if (!match) continue;
					let title = "";
					if (argsNode) {
						for (const arg of argsNode.namedChildren) {
							if (arg.type === "string" || arg.type === "template_string") {
								title = arg.text.replace(/^['"`]|['"`]$/g, "");
								break;
							}
						}
					}
					const testName = title ? `${match[0]}('${title}')` : match[0];
					const newlineIdx = content.indexOf("\n", child.startIndex);
					const firstLine = (newlineIdx === -1 ? content.slice(child.startIndex) : content.slice(child.startIndex, newlineIdx)).trim();
					definitions.push({
						name: testName,
						kind: "test",
						signature: firstLine.length < 120 ? firstLine : testName,
						line: child.startPosition.row + 1,
						endLine: child.endPosition.row + 1,
					});
				}
			}

			// Extract clean AST identifiers for PageRank graph (skips comments, docstrings, and strings)
			if (options.collectReferences !== false) {
				function collectAstReferences(n: any) {
					const t = n.type;
					if (t === "identifier" || t === "property_identifier" || t === "type_identifier" || t === "field_identifier" || t === "word") {
						const text = n.text;
						if (text && text.length >= 3 && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(text)) {
							references.add(text);
						}
					}
					for (const child of n.namedChildren) {
						collectAstReferences(child);
					}
				}
				collectAstReferences(root);
			}
			if (ext === ".rs") markRustTests(root, definitions);

			return {
				filePath,
				definitions,
				references,
				hasSyntaxError: hasSyntaxError || undefined,
			};
		} catch (e) {
			kernelDebug(`TreeSitterEngine extractTags error on ${filePath}: ${e}`);
			return null;
		} finally {
			if (tree) {
				try {
					tree.delete();
				} catch {
					// ignore deletion error
				}
			}
		}
	}
}
