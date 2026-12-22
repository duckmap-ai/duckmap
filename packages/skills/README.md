# `@duckmap/skills` — Cross-Platform Spatial Analyst Skills

Official AI Agent Skill definitions for pairing **DuckMap** (`duckmap-mcp` / `dsh-duckmap`) with:

- **Claude Code & Claude Desktop**: `claude/duckmap-spatial-analyst/SKILL.md`
- **OpenAI Codex CLI**: `codex/duckmap-spatial-analyst/SKILL.md`
- **DeepSeek Harness (DSH)**: `dsh/gis-assistant/SKILL.md`

## One-Command Install

```bash
cd /path/to/duckmap

# Install into ~/.claude/skills/duckmap-spatial-analyst
pnpm --filter @duckmap/skills run install:claude

# Install into ~/.codex/skills/duckmap-spatial-analyst
pnpm --filter @duckmap/skills run install:codex

# Install both at once
pnpm --filter @duckmap/skills run install:all
```

Preview target paths without writing files:

```bash
node packages/skills/scripts/install-skills.mjs --target all --dry-run
```
