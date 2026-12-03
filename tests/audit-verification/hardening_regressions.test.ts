import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	EpistemicGuard,
	extractInspectedFilesFromCommand,
	globalEpistemicGuard,
	parsePagingAndDiffOutput,
} from "../../src/safety/epistemic_guard";
import { registerEditTool } from "../../src/tools/edit_tool";
import { registerReadTool } from "../../src/tools/read_tool";
import { registerCodeSearchTool } from "../../src/tools/code_search_tool";
import { AUTO_OUTPUT_BUDGET, FULL_OUTPUT_BUDGET, formatCodeSearchResults } from "../../src/tools/code_search_output";
import { chunkFile } from "../../src/retrieval/search_chunker";
import { TreeSitterEngine } from "../../src/retrieval/tree_sitter_engine";
import { preflightSurgicalPatchBlock } from "../../src/editing/patch";
import { HybridSearchIndex, getSearchCacheDir } from "../../src/retrieval/search_index";
import { LocalEmbedder } from "../../src/retrieval/search_embedder";
import { getSearchConfig } from "../../src/retrieval/search_config";
import { renderFooter } from "../../src/ui/footer";
import {
	formatConfigDashboard,
	loadKernelConfig,
	registerAgentKernelCommand,
	validateConfigDocument,
} from "../../src/config";
import { parseToml } from "../../src/config/toml";
import { SearchControlModal } from "../../src/retrieval/search_modal";
import unifiedHybridExtension from "../../src/index";

const realFs = require("node:fs");

export async function run(): Promise<void> {
	console.log("=== Running Kernel Hardening & Correctness Regression Suite ===");
	const previousPiDir = process.env.PI_DIR;
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hardening-reg-"));
	const piDir = path.join(tmpRoot, "pi-home");
	const ws = path.join(tmpRoot, "workspace");
	fs.mkdirSync(ws, { recursive: true });
	process.env.PI_DIR = piDir;

	const origOpenSync = realFs.openSync;
	const origStatSync = realFs.statSync;
	const origRenameSync = realFs.renameSync;
	const origReadFileSync = realFs.readFileSync;

	try {
		// 1. Epistemic Guard: kind === "search" must NOT authorize substantive Tier-2 edits
		console.log("1. Verifying search-only evidence cannot bypass Epistemic Guard via Tier-2 blocks...");
		{
			const guard = new EpistemicGuard();
			const fileA = path.join(ws, "search_only.ts");
			const contentA = [
				"export function computeTotal(items: number[]): number {",
				"  const subtotal = items.reduce((acc, value) => acc + value, 0);",
				"  return subtotal;",
				"}",
				"",
				"export function otherHelper(): string {",
				"  const label = 'unchanged helper implementation';",
				"  return label;",
				"}",
			].join("\n");
			fs.writeFileSync(fileA, contentA, "utf8");

			const session = "reg-search-tier2";
			guard.recordFileSearched(fileA, session, ws, { provenance: "code_search", query: "computeTotal" });
			const substantiveBlock = [
				"export function computeTotal(items: number[]): number {",
				"  const subtotal = items.reduce((acc, value) => acc + value, 0);",
			].join("\n");
			const blocked = guard.checkReadPrecondition(
				fileA,
				"edit",
				session,
				ws,
				true,
				[{ startLine: 1, endLine: 2 }],
				[substantiveBlock],
			);
			assert.equal(blocked.allowed, false, "search-only evidence must block even substantive multi-line blocks");
			assert.ok(
				blocked.reason?.includes("Search metadata does not authorize edits"),
				`expected search metadata rejection, got: ${blocked.reason}`,
			);

			// Once actual read evidence exists on lines 6-9, Tier-2 substantive block on lines 1-2 remains allowed.
			guard.recordFileRead(fileA, session, ws, contentA, {
				coverage: { complete: false, ranges: [{ startLine: 6, endLine: 9 }], totalLines: 9 },
				provenance: "read",
			});
			const allowedAfterRead = guard.checkReadPrecondition(
				fileA,
				"edit",
				session,
				ws,
				true,
				[{ startLine: 1, endLine: 2 }],
				[substantiveBlock],
			);
			assert.equal(allowedAfterRead.allowed, true, "Tier-2 substantive block should still work after partial read");
			assert.equal(allowedAfterRead.tier, 2);
		}

		// 2. Content-verified shell paging & flag parsing + anti-spoofing
		console.log("2. Verifying shell flag parsing, POSIX head/tail, compound sed, and redirection rejection...");
		{
			const fileA = path.join(ws, "alpha.ts");
			const fileB = path.join(ws, "beta.ts");
			const linesA = ["const a1 = 10;", "const a2 = 20;", "const a3 = 30;", "const a4 = 40;"];
			const linesB = ["const b1 = 100;", "const b2 = 200;", "const b3 = 300;", "const b4 = 400;"];
			fs.writeFileSync(fileA, linesA.join("\n") + "\n", "utf8");
			fs.writeFileSync(fileB, linesB.join("\n") + "\n", "utf8");

			// Value-taking flags on rg (-C 2, -e pattern) must not drop or corrupt file path extraction
			const rgContextFiles = extractInspectedFilesFromCommand(`rg -n -C 2 "a2" "${fileA}"`, ws);
			assert.deepEqual(rgContextFiles, [path.resolve(fileA)], "rg -C <num> must extract target file");

			const rgExplicitPatternFiles = extractInspectedFilesFromCommand(`rg -n -e "a2" "${fileA}"`, ws);
			assert.deepEqual(rgExplicitPatternFiles, [path.resolve(fileA)], "rg -e <pat> must extract target file");

			// Redirect target must not be treated as an inspected input file
			const redirectedFiles = extractInspectedFilesFromCommand(`head -n 2 "${fileA}" > "${fileB}"`, ws);
			assert.deepEqual(redirectedFiles, [path.resolve(fileA)], "output redirect target must not be treated as read file");
			const redirectedPaging = parsePagingAndDiffOutput(`head -n 2 "${fileA}" > "${fileB}"`, linesA.slice(0, 2).join("\n"), [fileA], ws);
			assert.equal(redirectedPaging.size, 0, "redirected head command must not credit read lines");

			// POSIX head -2 and tail -2
			const guard = new EpistemicGuard();
			guard.recordCommandExecution(`head -2 "${fileA}"`, ws, "posix-head", true, linesA.slice(0, 2).join("\n"));
			assert.deepEqual(guard.getEvidence(fileA, "posix-head", ws)?.coverage.ranges, [{ startLine: 1, endLine: 2 }]);

			guard.recordCommandExecution(`tail -2 "${fileA}"`, ws, "posix-tail", true, linesA.slice(2, 4).join("\n"));
			assert.deepEqual(guard.getEvidence(fileA, "posix-tail", ws)?.coverage.ranges, [{ startLine: 3, endLine: 4 }]);

			// Compound sed across two files
			const compoundOut = [...linesA.slice(0, 2), ...linesB.slice(1, 3)].join("\n");
			guard.recordCommandExecution(
				`sed -n '1,2p' "${fileA}" && sed -n '2,3p' "${fileB}"`,
				ws,
				"compound-sed",
				true,
				compoundOut,
			);
			assert.deepEqual(guard.getEvidence(fileA, "compound-sed", ws)?.coverage.ranges, [{ startLine: 1, endLine: 2 }]);
			assert.deepEqual(guard.getEvidence(fileB, "compound-sed", ws)?.coverage.ranges, [{ startLine: 2, endLine: 3 }]);

			// Spoofed compound output must NOT grant read coverage
			guard.recordCommandExecution(
				`echo "forged" && head -2 "${fileA}"`,
				ws,
				"spoof-compound",
				true,
				"forged\nnot real content",
			);
			const spoofEv = guard.getEvidence(fileA, "spoof-compound", ws);
			assert.ok(!spoofEv || spoofEv.kind !== "read", "non-matching compound output must not grant read evidence");
		}

		// 3. Batch persistence coalesces multiple files into one atomic disk write per tool call
		console.log("3. Verifying withBatchPersist performs one atomic flush per multi-file tool call...");
		{
			const fileA = path.join(ws, "alpha.ts");
			const fileB = path.join(ws, "beta.ts");
			const linesA = fs.readFileSync(fileA, "utf8").trim().split("\n");
			const linesB = fs.readFileSync(fileB, "utf8").trim().split("\n");
			let inspectionRenames = 0;
			realFs.renameSync = (src: any, dst: any) => {
				if (String(dst).endsWith("inspection-state.json")) inspectionRenames++;
				return origRenameSync(src, dst);
			};
			try {
				const guard = new EpistemicGuard();
				guard.recordCommandExecution(
					`sed -n '1,2p' "${fileA}" && sed -n '1,2p' "${fileB}"`,
					ws,
					"batch-cmd-session",
					true,
					[...linesA.slice(0, 2), ...linesB.slice(0, 2)].join("\n"),
				);
				assert.equal(inspectionRenames, 1, `expected 1 atomic write for compound bash command, saw ${inspectionRenames}`);

				inspectionRenames = 0;
				let searchTool: any;
				registerCodeSearchTool({ registerTool(t: any) { searchTool = t; } } as any, {
					getSessionId: () => "batch-search-session",
					getConfig: () => loadKernelConfig(ws),
					getSearchIndex: () => ({
						search: async () => [
							{
								chunk: {
									id: "alpha.ts:1-2#a1",
									filePath: "alpha.ts",
									absolutePath: fileA,
									startLine: 1,
									endLine: 2,
									symbolName: "a1",
									kind: "constant",
									signature: "const a1 = 10;",
									breadcrumb: "// [File: alpha.ts]",
									content: linesA.slice(0, 2).join("\n"),
									textForEmbedding: "",
									hash: "0123456789abcdef",
								},
								rrfScore: 1,
								bm25Score: 1,
								vectorScore: 0,
								signal: "lexical",
								matches: ["a1"],
							},
							{
								chunk: {
									id: "beta.ts:1-2#b1",
									filePath: "beta.ts",
									absolutePath: fileB,
									startLine: 1,
									endLine: 2,
									symbolName: "b1",
									kind: "constant",
									signature: "const b1 = 100;",
									breadcrumb: "// [File: beta.ts]",
									content: linesB.slice(0, 2).join("\n"),
									textForEmbedding: "",
									hash: "fedcba9876543210",
								},
								rrfScore: 0.9,
								bm25Score: 0.9,
								vectorScore: 0,
								signal: "lexical",
								matches: ["b1"],
							},
						],
						getStatus: () => ({ effectiveProfile: "lean", vectorCount: 0, chunkCount: 2 }),
					}) as any,
				});
				await searchTool.execute("cs-batch", { query: "const" }, null, () => {}, { cwd: ws });
				assert.equal(inspectionRenames, 1, `expected 1 atomic write for multi-hit code_search, saw ${inspectionRenames}`);
				globalEpistemicGuard.resetSession("batch-search-session");
			} finally {
				realFs.renameSync = origRenameSync;
			}
		}

		// 4. Cached trusted config in renderFooter & piDocsEnabled
		console.log("4. Verifying renderFooter uses passed config without disk I/O and pi_docs respects trusted project config...");
		{
			const trustedWs = path.join(tmpRoot, "trusted-ws");
			fs.mkdirSync(path.join(trustedWs, ".pi"), { recursive: true });
			fs.writeFileSync(
				path.join(trustedWs, ".pi", "config.toml"),
				"[ui]\nenable_pastel_footer = false\n\n[instructions]\npi_docs = false\n",
				"utf8",
			);

			const trustedCfg = loadKernelConfig(trustedWs, { projectTrusted: true });
			assert.equal(trustedCfg.ui.enable_pastel_footer, false);
			assert.equal(trustedCfg.instructions.pi_docs, false);

			let configReads = 0;
			realFs.readFileSync = (p: any, ...rest: any[]) => {
				if (String(p).endsWith("config.toml")) configReads++;
				return origReadFileSync(p, ...rest);
			};
			try {
				const lines = renderFooter(
					{ cwd: trustedWs, sessionManager: { getCwd: () => trustedWs, getEntries: () => [] } },
					{ fg: (_c, s) => s, bold: (s) => s },
					{
						getGitBranch: () => "main",
						getExtensionStatuses: () => new Map(),
						getAvailableProviderCount: () => 1,
						onBranchChange: () => () => {},
					},
					100,
					undefined,
					trustedCfg,
				);
				assert.equal(configReads, 0, "renderFooter with passed config must not read config.toml from disk");
				assert.equal(lines.length, 1, "disabled pastel footer should render compact single-line path");
			} finally {
				realFs.readFileSync = origReadFileSync;
			}

			// Extension before_agent_start honors trusted project pi_docs = false
			const handlers = new Map<string, Function>();
			const mockPi: any = {
				on: (event: string, fn: Function) => handlers.set(event, fn),
				registerCommand: () => {},
				registerTool: () => {},
				getAllTools: () => [],
				getActiveTools: () => ["read", "edit", "code_search", "bash"],
			};
			await unifiedHybridExtension(mockPi);
			const sessionCtx = {
				cwd: trustedWs,
				hasUI: false,
				isProjectTrusted: () => true,
				sessionManager: { getCwd: () => trustedWs, getSessionId: () => "trusted-docs-session" },
			};
			await handlers.get("session_start")?.({}, sessionCtx);
			const beforeStartRes = await handlers.get("before_agent_start")?.(
				{
					systemPrompt: "Base prompt\n<docs>\nPi documentation (read only when the user asks about pi itself):\n- doc\n</docs>\nTail",
				},
				sessionCtx,
			);
			assert.equal(
				beforeStartRes.systemPrompt.includes("Pi documentation"),
				false,
				"trusted project pi_docs = false must strip Pi documentation block",
			);
			await handlers.get("session_shutdown")?.({}, sessionCtx);
		}

		// 5. Search index warm-start snapshot reuse, compact cache JSON, and O(1) fileBytes in updateFile
		console.log("5. Verifying warm-start snapshot reuse, compact index.json, and incremental fileBytes in updateFile...");
		{
			const idxWs = path.join(tmpRoot, "idx-ws");
			fs.mkdirSync(path.join(idxWs, "src"), { recursive: true });
			const oldMtime = Math.floor(Date.now() / 1000) - 3600;
			for (const [name, body] of [
				["one.ts", "export function alphaSprocket(): number {\n  return 1;\n}\n"],
				["two.ts", "export function betaSprocket(): number {\n  return 2;\n}\n"],
				["three.ts", "export function gammaSprocket(): number {\n  return 3;\n}\n"],
			]) {
				const fp = path.join(idxWs, "src", name);
				fs.writeFileSync(fp, body, "utf8");
				fs.utimesSync(fp, oldMtime, oldMtime);
			}

			const first = new HybridSearchIndex(idxWs, "lean", { projectTrusted: true });
			await first.syncWorkspace(true);
			await first.flushPendingSave(true);

			// Verify compact JSON cache (no 2-space pretty indentation)
			const indexJsonPath = path.join(getSearchCacheDir(idxWs), "index.json");
			const rawJson = fs.readFileSync(indexJsonPath, "utf8");
			assert.equal(rawJson.includes("\n  "), false, "persisted index.json should be compact JSON");

			// Warm start: loadFromDisk validates files once; subsequent syncWorkspace(false) should open 0 workspace files.
			const warm = new HybridSearchIndex(idxWs, "lean", { projectTrusted: true });
			let syncOpens = 0;
			realFs.openSync = (p: any, ...rest: any[]) => {
				if (String(p).startsWith(idxWs)) syncOpens++;
				return origOpenSync(p, ...rest);
			};
			try {
				await warm.syncWorkspace(false);
			} finally {
				realFs.openSync = origOpenSync;
			}
			assert.equal(syncOpens, 0, `expected 0 workspace file re-opens on warm sync after loadFromDisk, saw ${syncOpens}`);
			const warmHits = await warm.search("betaSprocket", { limit: 5 });
			assert.equal(warmHits[0]?.chunk.filePath, "src/two.ts");

			// updateFile on one.ts must NOT statSync untouched two.ts / three.ts
			const onePath = path.join(idxWs, "src", "one.ts");
			const twoPath = path.join(idxWs, "src", "two.ts");
			const threePath = path.join(idxWs, "src", "three.ts");
			fs.writeFileSync(onePath, "export function alphaSprocketUpdated(): number {\n  return 42;\n}\n", "utf8");
			const stattedPeers: string[] = [];
			realFs.statSync = (p: any, ...rest: any[]) => {
				const resolved = path.resolve(String(p));
				if (resolved === path.resolve(twoPath) || resolved === path.resolve(threePath)) {
					stattedPeers.push(resolved);
				}
				return origStatSync(p, ...rest);
			};
			try {
				await warm.updateFile(onePath);
			} finally {
				realFs.statSync = origStatSync;
			}
			assert.equal(stattedPeers.length, 0, `updateFile should not stat untouched sibling files, statted: ${stattedPeers.join(", ")}`);
			await warm.flushPendingSave(true);
		}

		// 6. LocalEmbedder recovers after transient init failure with retry cooldown
		console.log("6. Verifying LocalEmbedder init failure resets initPromise with retry cooldown...");
		{
			let attempts = 0;
			let shouldFail = true;
			const embedder = new LocalEmbedder(getSearchConfig("full", ws, true), {
				retryCooldownMs: 5000,
				pipelineLoader: async () => {
					attempts++;
					if (shouldFail) throw new Error("simulated offline error");
					return { tokenizer: { config: {} } };
				},
			});

			assert.equal(await embedder.initialize(), false, "first failing init returns false");
			assert.equal(attempts, 1);

			// Immediate retry within cooldown does not hammer loader
			assert.equal(await embedder.initialize(), false, "retry within cooldown short-circuits");
			assert.equal(attempts, 1, "cooldown should prevent immediate repeat failure calls");

			// Resetting backoff (e.g. explicit reindex / profile switch) allows recovery
			shouldFail = false;
			embedder.resetFailureBackoff();
			assert.equal(await embedder.initialize(), true, "embedder recovers once backoff resets");
			assert.equal(attempts, 2);
			assert.equal(embedder.isLoaded(), true);
			await embedder.dispose();
		}

		// 7. Edit ambiguity diagnostics list matching line numbers + line_hint; read prepareArguments coerces types
		console.log("7. Verifying edit ambiguity line numbers and read prepareArguments coercion...");
		{
			const dupFile = path.join(ws, "dup.ts");
			fs.writeFileSync(
				dupFile,
				[
					"function first() {",
					"  return value;",
					"}",
					"",
					"function second() {",
					"  return value;",
					"}",
				].join("\n"),
				"utf8",
			);

			const exactAmb = preflightSurgicalPatchBlock(dupFile, "  return value;");
			assert.equal(exactAmb.success, false);
			assert.equal(exactAmb.isAmbiguous, true);
			assert.ok(exactAmb.error?.includes("lines 2, 6"), `expected line numbers in error: ${exactAmb.error}`);
			assert.ok(exactAmb.error?.includes("line_hint"), `expected line_hint guidance in error: ${exactAmb.error}`);

			const wsAmb = preflightSurgicalPatchBlock(dupFile, "return value;");
			assert.equal(wsAmb.success, false);
			assert.equal(wsAmb.isAmbiguous, true);
			assert.ok(wsAmb.error?.includes("lines 2, 6"), `expected line numbers in ws error: ${wsAmb.error}`);

			let readTool: any;
			registerReadTool({ registerTool(t: any) { readTool = t; } } as any, {
				getSessionId: () => "reg-read-prep",
				getConfig: () => loadKernelConfig(ws),
			});
			assert.deepEqual(readTool.prepareArguments({ paths: "dup.ts" }), { paths: ["dup.ts"] });
			assert.deepEqual(readTool.prepareArguments({ path: ["alpha.ts", "beta.ts"] }), { paths: ["alpha.ts", "beta.ts"] });
			// Tool-confusion command payload remains intact so execute() handles it
			assert.deepEqual(readTool.prepareArguments({ command: "ls" }), { command: "ls" });
		}

		// 8. Config consistency: config.example.toml matches defaults, syntax_gate surfaced in CLI + TUI
		console.log("8. Verifying config.example.toml defaults and syntax_gate CLI/TUI support...");
		{
			const examplePath = path.resolve(process.cwd(), "config.example.toml");
			const exampleRaw = parseToml(fs.readFileSync(examplePath, "utf8"));
			const validatedExample = validateConfigDocument(exampleRaw);
			const canonicalDefaults = loadKernelConfig(ws, { projectTrusted: false });
			assert.deepEqual(validatedExample, canonicalDefaults, "config.example.toml must match DEFAULT_CONFIG");

			const dashboard = formatConfigDashboard(ws, canonicalDefaults);
			assert.ok(dashboard.includes("Syntax Gate"), "formatConfigDashboard must display Syntax Gate");

			let cmdDef: any;
			registerAgentKernelCommand(
				{ registerCommand(name: string, def: any) { if (name === "agent-kernel") cmdDef = def; } } as any,
				{
					getConfig: () => loadKernelConfig(ws),
					invalidateConfig: () => {},
				},
			);
			const completions = cmdDef.getArgumentCompletions("set syntax");
			assert.ok(completions?.some((c: any) => c.value === "set syntax_gate"), "completions must include set syntax_gate");

			await cmdDef.handler("set syntax_gate block", { cwd: ws, hasUI: false, ui: { notify: () => {} } });
			assert.equal(loadKernelConfig(ws).editing.syntax_gate, "block", "CLI set syntax_gate block must persist");

			const modal = new SearchControlModal(
				{ requestRender: () => {} },
				undefined,
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s, dim: (s: string) => s },
				() => {},
				{ initialTab: 0, cwd: ws },
			);
			const modalItems: any[] = (modal as any).settingsItems;
			assert.ok(modalItems.some((item) => item.id === "syntax_gate"), "TUI settings modal must expose syntax_gate");
		}

		// 9. code_search mode: "full" enforces FULL_OUTPUT_BUDGET and summarizes bonus test hits
		console.log("9. Verifying code_search mode='full' cap and bonus test hit summarization...");
		{
			const makeSearchHit = (filePath: string, symbolName: string, body: string, kind = "function"): any => ({
				chunk: {
					id: `${filePath}:1-20#${symbolName}`,
					filePath,
					absolutePath: path.join(ws, filePath),
					startLine: 1,
					endLine: 20,
					symbolName,
					kind,
					signature: `function ${symbolName}()`,
					breadcrumb: `// [File: ${filePath}] > [FUNCTION: ${symbolName}]`,
					content: body,
					textForEmbedding: body,
					hash: "0123456789abcdef",
				},
				rrfScore: 1,
				bm25Score: 1,
				vectorScore: 0,
				signal: "lexical",
				matches: ["route"],
			});

			const srcHit = makeSearchHit("src/client/client.ts", "buildUrl", "export function buildUrl() {\n  return '/api';\n}");
			const bonusTestHit = makeSearchHit("src/client/client.test.ts", "describe('client')", "describe('client', () => {\n  const hugeTestBody = 'TEST_ONLY_SECRET';\n});", "test");

			// Source query: bonus test hit is summarized (no code fence, no visibleRange)
			const sourceOnlyFull = formatCodeSearchResults([srcHit, bonusTestHit], "client URL route", "full", { separateTests: true });
			assert.equal(sourceOnlyFull.mode, "full");
			assert.ok(sourceOnlyFull.text.includes("return '/api';"), "source hit must keep full body");
			assert.ok(sourceOnlyFull.text.includes("src/client/client.test.ts:1-20"), "bonus test hit header must remain visible");
			assert.equal(sourceOnlyFull.text.includes("TEST_ONLY_SECRET"), false, "bonus test body must be summarized in full mode");
			assert.equal(sourceOnlyFull.visibleRanges.length, 1, "only full source chunk gets visibleRange");

			// Explicit test query: test hit retains full body
			const testTargetedFull = formatCodeSearchResults([srcHit, bonusTestHit], "client URL tests", "full", { separateTests: true });
			assert.ok(testTargetedFull.text.includes("TEST_ONLY_SECRET"), "test-targeted full query must keep test body");
			assert.equal(testTargetedFull.visibleRanges.length, 2);

			// Oversized multi-hit full response stays strictly within FULL_OUTPUT_BUDGET
			const bigBody = Array.from({ length: 120 }, (_, i) => `  const line_${i} = "${"x".repeat(40)}";`).join("\n");
			const oversizedHits = Array.from({ length: 6 }, (_, i) => makeSearchHit(`src/mod${i}.ts`, `fn${i}`, bigBody));
			const cappedFull = formatCodeSearchResults(oversizedHits, "line", "full", { separateTests: true });
			assert.equal(cappedFull.mode, "full");
			assert.equal(cappedFull.truncated, true);
			assert.ok(cappedFull.text.length <= FULL_OUTPUT_BUDGET, `full mode exceeded cap: ${cappedFull.text.length}`);
			assert.ok(cappedFull.text.includes("read({ path, offset, limit })"), "capped full output must guide to read()");
			assert.equal(cappedFull.text.includes('use mode: "full"'), false, "capped full output must not suggest mode: full");

			// Mixed auto mode must account for its header prefix before applyBudget() so
			// overflowing trailing summaries never wipe visibleRanges for intact previews.
			const previewBody = Array.from({ length: 24 }, (_, i) => `  const item_${i} = "${"p".repeat(38)}";`).join("\n");
			const summaryHits = Array.from({ length: 13 }, (_, i) =>
				makeSearchHit(`src/mixed/file_${i}_with_descriptive_name.ts`, `symbol_${i}`, previewBody),
			);
			const mixedRes = formatCodeSearchResults(summaryHits, "item_0", "auto", { separateTests: true });
			assert.equal(mixedRes.mode, "mixed");
			assert.ok(mixedRes.text.length <= AUTO_OUTPUT_BUDGET, `mixed output exceeded AUTO_OUTPUT_BUDGET: ${mixedRes.text.length}`);
			assert.equal(mixedRes.visibleRanges.length, 5, `all 5 intact previews should keep visibleRanges, got ${mixedRes.visibleRanges.length}`);
			assert.equal(mixedRes.text.includes("... output clipped ..."), false, "mixed mode should omit whole tail entries instead of mid-line clipping");
		}

		// 10. Single-parse JS/TS test chunking (no duplicate parser.parse call)
		console.log("10. Verifying chunkFile parses JS/TS test files only once while keeping test chunks...");
		{
			await TreeSitterEngine.getInstance().loadLanguages([".ts"]);
			const testFile = path.join(ws, "sample.test.ts");
			const longBody = Array.from({ length: 45 }, (_, i) => `  const v${i} = ${i};`).join("\n");
			const testContent = [
				"export function helperFn() {",
				longBody,
				"  return v0;",
				"}",
				"",
				"describe('single parse suite', () => {",
				"  it('works', () => { expect(helperFn()).toBe(0); });",
				"});",
			].join("\n");
			fs.writeFileSync(testFile, testContent, "utf8");

			const parser = TreeSitterEngine.getInstance().getParser(".ts");
			assert.ok(parser, "TypeScript tree-sitter parser must be loaded");
			const origParse = parser.parse.bind(parser);
			let parseCalls = 0;
			parser.parse = (...args: any[]) => {
				parseCalls++;
				return origParse(...args);
			};
			try {
				const chunks = chunkFile(ws, testFile, testContent);
				assert.equal(parseCalls, 1, `expected single Tree-sitter parse for JS/TS test file, saw ${parseCalls}`);
				assert.ok(chunks.some((c) => c.kind === "function" && c.symbolName === "helperFn"), "must keep helper function chunk");
				assert.ok(chunks.some((c) => c.kind === "test" && c.symbolName.includes("single parse suite")), "must keep describe test block chunk");
			} finally {
				parser.parse = origParse;
			}
		}

		console.log("✓ All kernel hardening and correctness regressions verified!");
	} finally {
		realFs.openSync = origOpenSync;
		realFs.statSync = origStatSync;
		realFs.renameSync = origRenameSync;
		realFs.readFileSync = origReadFileSync;
		if (previousPiDir === undefined) delete process.env.PI_DIR;
		else process.env.PI_DIR = previousPiDir;
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
}

if (require.main === module) {
	void run();
}
