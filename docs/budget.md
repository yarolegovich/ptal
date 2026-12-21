# Scope & pacing

PTAL is skill-driven rather than enforcing rigid CLI budget timers: ask your agent for a **quick** targeted pass or a **deep** multi-persona sweep directly in your prompt (for example, `/ptal focus on checkout` vs. `/ptal full pass with chaos`).

| Scope | Suggested subagents | Evidence | Advocate & Judge |
| :--- | :--- | :--- | :--- |
| **Quick pass** | 1–2 focused sessions | Targeted screenshots / traces for the changed flow | Run on P0/P1 findings and any contested item |
| **Deep pass** | 3–6 parallel persona + wildcard sessions | Desktop + mobile PNGs, HTTP faults, and seeded process chaos | Run on all open findings (P0, P1, P2) and all radical proposals |

P0 is the most severe. Every radical `/ptal-redesign` proposal goes through the fresh-context advocate and judge regardless of severity. Command details are in [docs/cli.md](docs/cli.md).
