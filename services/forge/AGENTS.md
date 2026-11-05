# Forge agent instructions

## Project

Forge combines local Git hosting, a ticket board, pull requests, a browser IDE, and Codex in one web app.

Follow the [repository agent instructions](../../AGENTS.md). The documents below define Forge requirements. Update the relevant document when changing a contract and cross-link related topics.

## Read for the task

Read [architecture](docs/architecture.md) before changing service boundaries, persistence, or package layout. Read only the additional documents needed for the task.

| Task                                                                            | Required reference                              |
| ------------------------------------------------------------------------------- | ----------------------------------------------- |
| Owner access, account setup, projects, configuration, HTTP and static assets    | [Application foundation](docs/foundation.md)    |
| Codex app-server, execution lifecycle, standalone chats, approvals and recovery | [Codex and interactive agents](docs/agents.md)  |
| Worktrees, file editing, terminals, diffs and manual PR review                  | [Workspaces and PR review](docs/workspaces.md)  |
| Ticket board, scheduling, planning, implementation and ticket merges            | [Ticket workflow](docs/tickets.md)              |
| Git hosting, branch protection, GitHub Actions and CI-gated merges              | [Git hosting and remote CI](docs/git-and-ci.md) |
| Local development, verification, image packaging and deployment                 | [Forge development](docs/development.md)        |
