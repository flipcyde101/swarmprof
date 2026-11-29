# Launch post draft (not sent)

Status: DRAFT. Nothing here has been posted. Posting needs the owner's approval.

## Channel 1: Hacker News (Show HN)

**Title:** Show HN: Swarmprof - a profiler for multi-agent coding runs

**Body:**

Running several coding agents in parallel sounds like it should be faster. In practice my runs often took nearly as long as a single agent and cost a lot more, and I could not tell why from the logs.

swarmprof treats an agent run like a program you would profile. It reads the trace (OpenTelemetry gen_ai spans, Claude Code or Codex JSONL, or Chrome Trace JSON) and reports:

- how parallel the run really was (average and peak concurrency),
- which agent sat on the critical path and for how long,
- files that several agents each paid to read,
- identical failures retried over and over.

It writes a standalone HTML flamegraph with one lane per agent, and can export to Perfetto. There is also a local OTLP receiver if you want to watch a run live.

No dependencies beyond Node 24, and it only listens on 127.0.0.1. Try `npx swarmprof --demo`; the demo trace is a fixture, not a real run.

Limits: token-waste figures are estimates from the trace, and it diagnoses a run after the fact rather than steering agents.

Repo: https://github.com/flipcyde101/swarmprof (MIT)

## Channel 2: r/ClaudeAI or r/LocalLLaMA (short form)

**Title:** I built a flamegraph profiler for multi-agent coding sessions

First two paragraphs, the bullet list and the repo link.

## Channel 3: LinkedIn (portfolio angle)

Four agents in parallel is not four times faster if three of them wait on the fourth. swarmprof profiles multi-agent runs the way we profile programs: concurrency, critical path and wasted work, on one page. Open source, MIT: https://github.com/flipcyde101/swarmprof

## Before posting

- Merge the release-polish PR so the README matches the post.
- Add one screenshot of the flamegraph from a real (sanitized) session. The current media uses the fixture.
- Be available for a few hours after posting to answer comments.
