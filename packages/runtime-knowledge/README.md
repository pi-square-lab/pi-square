# @pi-square/runtime-knowledge

Runtime-owned Knowledge capability for Agent hosts.

## What It Owns

- wiki frontmatter and derived index domain rules
- raw-file scanning, atomic file persistence and deterministic layout
- tag queries and concurrent-safe page writes
- processing diff, batching, quarantine and round finalization

## What It Does Not Own

- Agent Session or model execution
- Tool schemas and model-visible descriptions
- Desktop UI, polling schedules or the default pi-square home directory

Hosts must pass the Knowledge root explicitly. Node application hosts can bind this package through
`createNodeKnowledgeRuntime(root)` from `@pi-square/runtime-node/host`; this package never selects the default
`~/.pi-square/knowledges` location or reads a process-level enablement switch.

`prepareRound(root, now, { retryFailed: true })` plans pending additions and changes without applying quarantine for that round. It does not clear failure records, mark orphans, move pages or schedule deletion. Only reconcile attempted files after a completed round; cancellation leaves quarantine intact.
