<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="static/mark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="static/mark-light.svg" />
    <img src="static/mark-light.svg" width="56" height="46" alt="pi-agent-kernel mark" />
  </picture>
</p>

<h1 align="center">pi-agent-kernel</h1>

<p align="center">
  A <a href="https://github.com/badlogic/pi-mono">Pi</a> extension that replaces the default file, edit, and shell tools with source-first code search, read-before-edit checks, and failure-focused output.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@floydous/pi-agent-kernel"><img src="https://img.shields.io/npm/v/@floydous/pi-agent-kernel?style=flat-square&color=15803d&labelColor=18181b" alt="npm version" /></a>
  <a href="https://github.com/floydous/pi-agent-kernel/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/floydous/pi-agent-kernel/ci.yml?branch=master&style=flat-square&label=ci&labelColor=18181b" alt="CI status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-ISC-3f3f46?style=flat-square&labelColor=18181b" alt="ISC license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-3f3f46?style=flat-square&labelColor=18181b" alt="Node >= 20" />
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="static/comparison.gif" alt="Side-by-side terminal recording comparing Pi, OMP, and Pi with Agent Kernel on the same codebase question" />
</p>

<p align="center">
  <sub>Same codebase question across three sessions: unguided runs spend turns listing folders and grepping, while Pi with Agent Kernel finds the file with <code>code_search</code> and reads the exact lines.</sub>
</p>

---

## What it does

`pi-agent-kernel` is a runtime harness extension for the Pi coding agent. Without guardrails, coding agents often grep into test files instead of source implementations, patch lines they only skimmed, or lose the actual assertion failure inside thousands of lines of build logs.

`pi-agent-kernel` fixes those failure modes at the tool layer:

- Local `code_search` indexes functions and classes with Tree-sitter across 14 languages and ranks source code ahead of tests in about 20 ms.
- `edit` blocks changes to lines the agent has not read yet, runs an immediate syntax check after saving, and rolls back multi-file patches atomically on failure.
- `bash` trims long output down to the command start, exit summary, and failing assertion lines, while `read` streams large spillover logs without loading the whole file.
- `/agent-kernel` adds an in-Pi settings screen to toggle guards, switch between keyword and semantic search, and exclude generated folders from indexing.

---

## Quick start

Requires [Pi](https://github.com/badlogic/pi-mono) and Node.js 20 or newer.

```bash
pi install npm:@floydous/pi-agent-kernel      # global install
pi install -l npm:@floydous/pi-agent-kernel   # project-local install
```

1. **Restart Pi** (or start a new session). Background keyword indexing (`lean` profile) starts automatically on launch.
2. **Run `/agent-kernel status`** to verify the extension loaded and check where global (`~/.pi/agent/config.toml`) and project (`.pi/config.toml`) settings live.
3. **Optional setup:** run `/agent-kernel engine` to enable local semantic embeddings (`full` profile, ~147 MB download on first use), `/agent-kernel scope` to uncheck noisy folders from indexing, or `/pi-docs off` when working outside Pi extension projects.

---

## Configuration

Run `/agent-kernel` in Pi to open the three-tab settings UI (Kernel Settings, Retrieval Engine, and File Index Scope), or configure it from the prompt:

```text
/agent-kernel status             # Active settings and config paths
/agent-kernel engine             # Open the Retrieval Engine tab
/agent-kernel scope              # Open the File Index Scope tab
/agent-kernel set <key> <val>    # Set a global option (e.g. set profile full, set max_lines 200)
/agent-kernel reset              # Reset global settings to defaults
```

Use `/pi-docs off` (or `/pi-docs on`) to hide Pi's built-in extension manual when working on ordinary repositories.

### Retrieval profiles

| Profile | Engine | Use when |
| --- | --- | --- |
| `lean` (default) | AST-chunked BM25 keyword search | You want fast startup with zero model downloads |
| `full` | BM25 merged with `gte-modernbert-base` vectors via RRF (`hybrid` alias) | You are searching by behavior without knowing symbol names |
| `auto` | `lean` below 4 CPU cores, `full` on 4+ cores | You want profile selection tied to machine hardware |
| `off` | Disables indexing (`code_search` tells the model to use `rg`) | You want to rely on shell search only |

---

## Tools

| Tool | Role | Key behavior |
| --- | --- | --- |
| `code_search` | Local code search | Ranks source chunks ahead of tests; supports `mode` (`auto`, `full`, `preview`, `summary`), path filters, and `rrf_k` (1-200). |
| `read` | Bounded file reader | Caps reads at 50 KB / 2,000 lines (250 lines by default), batches `paths`, and streams spillover logs up to 50 MB. |
| `edit` | Guarded code patcher | Enforces read-before-edit checks, preserves CRLF/LF, checks syntax after edits, and supports `line_hint` and atomic `files[]`. |
| `write` | Atomic file writer | Writes via temp file and atomic rename while preserving permissions and rejecting symlinks. |
| `bash` | Clamped shell runner | Keeps head/tail context centered on test failure diffs and links cleanly to deduplicated spillover logs. |

---

## Documentation

[Architecture](docs/architecture.md) · [Retrieval & Indexing](docs/retrieval.md) · [Editing & Syntax Verification](docs/editing-and-verification.md) · [Configuration Reference](docs/configuration.md) · [Testing & Verification](docs/testing.md) · [Changelog](CHANGELOG.md) · [ISC License](LICENSE)
