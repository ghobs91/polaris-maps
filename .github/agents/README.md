# Custom Agents

This directory contains workspace-scoped custom Copilot agents.

Available agents:

- `Debug Repair` — bug/regression diagnosis and smallest safe verified fix (`debug-repair.agent.md`)
- `Product Engineer` — end-to-end feature implementation (`product-engineer.agent.md`)
- Spec-driven development (Spec Kit) agents:
  - `speckit.specify` — create/update feature specifications (`speckit.specify.agent.md`)
  - `speckit.clarify` — resolve underspecified areas in a spec (`speckit.clarify.agent.md`)
  - `speckit.plan` — produce implementation plans (`speckit.plan.agent.md`)
  - `speckit.tasks` — break plans into task lists (`speckit.tasks.agent.md`)
  - `speckit.analyze` — cross-artifact consistency checks (`speckit.analyze.agent.md`)
  - `speckit.checklist` — generate requirement checklists (`speckit.checklist.agent.md`)
  - `speckit.implement` — execute tasks from the plan (`speckit.implement.agent.md`)
  - `speckit.constitution` — create/update the project constitution (`speckit.constitution.agent.md`)
  - `speckit.taskstoissues` — convert tasks into GitHub issues (`speckit.taskstoissues.agent.md`)

If they do not appear immediately in the agent picker, run `Developer: Reload Window` in VS Code.
