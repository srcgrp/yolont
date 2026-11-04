# Team Conventions — default

Seed defaults, used for any repo that doesn't have its own file in this
directory. This content is fed directly into the LLM's `conventions` and
`maintainability` category prompts (see `.pr-reviewer/rubric.yml`), so keep
it specific and example-driven rather than generic ("write clean code").

## Naming

- Functions/variables: `camelCase`. Classes/types: `PascalCase`. Constants: `UPPER_SNAKE_CASE`.
- Names describe *what*, not *how*: `getActiveUsers`, not `filterArray`.
- Booleans read as a question: `isReady`, `hasPermission`, not `ready`, `permission`.

## Structure

- One exported concept per file where reasonable; avoid god-modules.
- No circular imports between top-level modules.
- Keep functions under ~50 lines; extract when a function does more than one thing.

## Tests

- New logic ships with tests in the same PR, not "added later."
- Test names describe behavior: `it("returns 404 when the user does not exist")`, not `it("test1")`.

## Error handling

- Don't swallow errors silently (empty `catch {}`) — log or rethrow with context.
- Validate only at system boundaries (user input, external APIs); trust internal code.

## PR hygiene

- PR description explains *why*, not just *what* (the diff already shows what).
- Diffs stay focused — unrelated refactors go in a separate PR.

## Security

- No secrets, tokens, or credentials in code or comments (enforced automatically via gitleaks).
- Auth/permission checks are not skipped "temporarily."

## AI tooling files

- Don't add out-of-the-box agent skills (`.claude/skills/`, `SKILL.md`, etc.) or AI instruction markdown (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.github/copilot-instructions.md`, etc.) unless the file itself states which part of the project and which code needs it (concrete paths/modules).
- Flag any such file that is generic/copy-pasted with no project-specific scope.
