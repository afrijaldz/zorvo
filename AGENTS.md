# Working on Zorvo

Zorvo is a macOS app that hosts coding agents over the Agent Client Protocol
(ACP). Read [CLAUDE.md](CLAUDE.md) before changing code. Its architecture,
testing conventions and project rules apply to every agent. See the
[development guide](docs/development.md) for builds, checks and releases.

## Get started

- Use the Node version in `.nvmrc`, pnpm 12 and stable Rust. From the repo
  root, run `pnpm install` for setup and `pnpm tauri dev` to launch the app.
  `pnpm dev` starts only the Vite frontend.
- The React UI lives in `src/`. Start with `src/hooks/session-engine/useAcpEngine.ts`
  for chat sessions and `src/lib/acp-events.ts` for message updates. Prefer
  focused hooks and helpers over growing `src/App.tsx`.
- The Tauri backend in `src-tauri/src/` talks to agents over stdio in `acp/`.
  Register commands in `lib.rs` with `generate_handler!`. Match Rust parameters
  to camelCase keys in frontend `invoke` calls.

## Keep the app boundaries intact

- Let agents handle sign-in and use the user's `gh` for GitHub. Do not add
  API key or token prompts or storage. The existing opt-in Private mode
  stores its secrets through Rust in macOS Keychain. Keep them out of logs,
  transcripts and state files.
- Keep the main webview offline. Use Tauri IPC for backend operations and
  preserve the separate content security policies for artifact webviews.
- Before reading or running anything in a workspace supplied by the UI,
  call `files::ensure_known_workspace` in Rust. Use `files::resolve_inside_root`
  for existing paths so symlinks cannot escape the workspace.
- Use `spawn::command` or `spawn::pty_command` for child processes so they
  do not inherit Zorvo's macOS permissions. Reserve `spawn::driver_command`
  for the computer-use driver.

## Design system

For UI, pages, mockups and diagrams, start with the local
[design system](docs/design-system/README.md) and the relevant
`docs/design-system/components/<Name>/README.md`. Run `pnpm design-system`
to preview the reference.

- Use the names and values in `docs/design-system/tokens.json`. Change tokens
  there and in `src/styles/globals.css` together. Use Tailwind utilities such
  as `bg-sheet`, `text-fg-muted` and `border-border-strong`. Never use raw colors.
- Reuse `src/components/ui/` primitives, give focusable controls a `focus-ring`
  and respect reduced motion. Write short, sentence-case copy that addresses
  the user as "you" and names the agent.

## Check the change

Run checks for the areas you changed. For a behavior change, start with a
failing test. For prose-only edits, verify references and run `git diff --check`.

| Area | Checks from the repository root unless noted |
| --- | --- |
| Desktop UI (`src/`) | Run `pnpm lint` and the affected Vitest files, e.g. `pnpm vitest run src/test/persistence.test.ts`. Use `pnpm test` for the full root suite. |
| Tauri commands or events | Run `pnpm vitest run src/test/tauri-contract.test.ts` to check both sides of the IPC contract. The frontend tests mock Tauri in `src/test/setup.ts`. |
| Backend (`src-tauri/`) | Run `pnpm build` first so Tauri can embed `dist/`. Then run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` from `src-tauri/`. Keep Node on PATH for the fake ACP agent. |
| Credits Worker (`server/`) | Run `pnpm --filter zorvo-credits-server typecheck` and `pnpm --filter zorvo-credits-server test`. |
| Private MCP script | Run `node --test src-tauri/resources/zorvo-private-mcp.test.mjs`. |
| Marketing site (`site/`) | Run `SITE_URL=http://localhost:3100 pnpm --filter zorvo-site build` for a local production build. |

Register new Rust integration test modules in `src-tauri/tests/it/main.rs`.
Tests that change process-wide state need a separate file in `src-tauri/tests/`.
The root Vitest suite excludes `server/`, `src-tauri/` and `experiments/`.
See [CI](.github/workflows/ci.yml) for the standalone Node tests.

## Share the checkout safely

- Check `git status` first and preserve other sessions' changes. Stage files
  by path with `git add -- <paths>`. Never use `git add -A` or `git add .`.
- Worktrees may share a Cargo target directory. Leave local
  `.cargo/config.toml` intact and avoid `pnpm clean:rust` during other builds.
- Use Conventional Commits on `feat/…`, `fix/…` or `chore/…` branches. Add a
  line under `Unreleased` in `CHANGELOG.md` for user-visible changes. Review
  the diff before pushing.
