# Repository guidance

## Scope and delivery

Agent is a single-user Pi Durable application for Fedora Cloud Base 45 with
systemd and enforcing SELinux. Windows x64 and macOS run it in a local QEMU VM.

- Preserve unrelated changes, data and Git history. Use short-lived
  `codex/type/description` branches, Conventional Commits and the PR template.
  Update the existing open PR. No direct master pushes, history rewrites, merges
  or releases without explicit authorization.
- Use Japanese for UI and README, English for code, comments and commits. Keep
  user instructions in README.md and contributor constraints here. Avoid
  duplicate examples, design records, progress reports and a separate docs tree.
- Describe current behavior only in documentation, comments, prompts and user-facing
  text. Remove discontinued features together with their code, validation and tests.
  Add backward compatibility or migration logic only on explicit request.
- Never commit credentials, live provider responses, dependencies, archives,
  executables, machine state or test evidence.
- Keep the application independent of the host launcher. No host daemon,
  remote orchestration, distributed workers, plugin manager,
  service-specific connectors or second workflow engine.

## Host and deployment

- `launcher/` contains the Rust CLI and desktop app. Both use the same VM
  library and exclusive lock. User login startup is opt-in. Confirm shutdown on
  desktop exit and wait for the VM to stop. Keep maintenance available offline.
  Use WHPX on Windows and HVF on macOS. Pin Fedora image checksums per
  architecture. Keep guest initialization in `launcher/guest/`.
  Only format a new, signature-free data disk matching both the expected virtio
  serial and VM marker. Never adopt unrelated disks or overwrite an existing VM.
- Expose one loopback HTTP port and one loopback SSH forward for the editor.
  Start editor access on demand with a per-VM key, pin the host key over
  virtio-serial and run editor commands only as work. Keep ordinary sshd masked.
  Manage the VM through virtio-serial.
  Keep VM files, backups and the virtio-serial control socket private. Validate
  instance identity, commands, lengths and checksums. Confirm shutdown before
  backup or deletion. Restore only a complete verified backup of the same architecture.
- Generate the embedded source archive from explicitly listed Git paths at HEAD.
  Keep tests, operational templates, docs, host code and local files out. The
  installer deploys only built assets, dependencies, install files and manifests.
- `install/` must never create, format or mount storage. Build as a regular user.
  Use sudo only for OS packages, deployment and service control. Keep
  `--build-only` unprivileged. Install checksum-pinned Node.js 26.15.0 and Python
  3.14.11 under root-owned `/opt/agent-node` and `/opt/agent-python`. Keep
  preflight and work PATH consistent. Never replace system runtimes.
- Record actual users and persistent mount in root-owned
  `/etc/agent/installation.json`. Reject changed or missing mounts, UUIDs,
  unsafe identities, ownership and unexpected installations. Restore SELinux
  labels. Preserve settings, credentials, work data and previous deployments.
- Require a stopped service for runtime, installer, policy, locked Pi Durable or
  incompatible configuration/storage changes. Increment `agentHotDeployEpoch` for
  incompatible data or configuration. Stage hot updates separately. Quiesce via
  the private systemd socket, drain requests, runs and PTYs, release admission on
  timeout or disconnect before commit. Switch only after clean exit, retain the
  single-writer lock and never automatically stop a process of uncertain readiness.

## Execution and storage

- Inspect installed SDK exports before integration changes. Use only public Pi
  APIs for tasks, inbox, history, tool replay and Storage. Commit input and
  metadata atomically. Never leak transaction drafts or edit SDK tables.
  Stop accepting work after storage failure until reopened.
- Each session owns one conversation and working directory. Run independent
  sessions concurrently. Freeze settings, credentials,
  model, tools, limits and cancellation at idle admission. Use Pi Registry for
  extensions, isolate connection failures and never clean up an active tool
  during a connection test.
- Reopen requires explicit continuation. Preserve unapplied input on abort.
  Never replay ambiguous tool mutations, interrupted commands or inference.
  Inspect actual external state and ask when uncertain. A completed response
  does not prove correctness or exactly-once external effects.
- Keep ordinary responses free of job types, artifact registration and completion
  gates. Use existing Pi tools, scripts and configured MCP. For parallel Git work
  the session supervisor owns 2–6 assignments and at most two active producers.
  Pin the base, run Git and tests as work and deliver only verified stored patch
  bytes. Keep response stop separate from work pause and cancellation.
- Expose the same tools in every session. Start work tracking on delegation or
  reporting. Use scoped specialists under the admitted model and shared budgets.
  Keep follow-ups within that run. Separate request identity from
  directive revision. Bind proposals and evidence to the revision, keep evidence
  across answers and verify reviewed deliverables against primary records.
  Choice runs alone as Pi's terminal tool result. Derive the pending question
  from latest history. Admit only explicit validated, deduplicated answers when idle.
- Relay standard Pi read/write/edit/bash through the bounded work adapter.
  Long commands share Pi bash with one operation and bounded redacted preview
  per response. Keep IDs in memory. Confirm cleanup on completion, cancellation,
  deadline and shutdown. Never stream raw output to models, storage or browsers.
- Preserve `control/conversations-v1.sqlite`, `work/conversations/`, shared and
  home files, branches and local edits.
  Use fresh workspaces for forks, edits and regeneration. Preserve original
  history and admitted image bytes. Commit branch metadata and receipts together.
  Branch creation or editing alone cannot start work. Never imply file rollback.
- Delete sessions only when all execution is idle. Persist deletion intent and
  exact worktree plan before cleanup. Close the Harness. Discover registrations
  with bounded local reads as work in session, shared and home repositories.
  Revalidate paths and registrations on recovery. Reject outside dependents,
  substitutions and unsafe or incomplete discovery. Unregister only session
  targets and remove that workspace as work. Never prune globally or run GC.
- Rebuild through public Pi Storage and atomically replace the closed database.
  Drop exclusive history, submissions, tasks, documents and derived notes,
  including superseded versions. Preserve surviving inherited or quoted content,
  stable IDs, as-of fork semantics and content-free replay tombstones. Complete
  interrupted deletion before admission. Fail closed on cleanup or storage errors.
  Deletion cannot erase user backups or guarantee secure media erasure.
- Use the bounded `agent.memories` Document. Recall and maintain notes inside the
  admitted run without background extraction or extra inference. Use idempotent
  writes, revision checks and atomic consolidation. Re-read on conflicts. Derive
  private lineage from runtime sources, retaining every contributor. Tombstones
  exclude a derived note from every read and request. Keep memory context out of
  history. Limit notes to 32 records, 1,000 characters each and 8,000 total.
  Bound and redact history reads, use message timestamps and explicit IANA zones,
  deduplicate inherited entries and never start workers, catalogs or inference on search.

## Work files and access

- Separate agent-control from agent-work. Keep the DB, installation and model
  secrets away from work. No project code or executable MCP on control. Keep the
  root-owned launcher restricted to agent-work with no arguments or SETENV.
  Apply NoNewPrivileges after switching UID. Use a clean environment without
  control secrets, host homes or inherited agents. Verify delegated cgroup
  membership before dispatch, bound duration and output, drain every operation and
  retain systemd control-group cleanup. Fail closed on isolation or cleanup failure.
- Apply nftables atomically. Allow DNS only to Fedora's configured resolvers on
  TCP/UDP 53. Never edit resolver configuration. The no-argument destination
  helper accepts only bounded input from control and updates the dedicated
  IPv4/TCP set. Preserve root-owned policy, loopback, local and protected ranges
  even on partial failure. Keep the HTTP port outside work preview ports 3000–3999.
- Initialize and validate work-owned `work/shared` and expose its absolute path.
  All work uses one UID. Shared files are mutable.
- Use independent session clones and ordinary bash. Clone from the authorized
  upstream, fetch the needed branch for current work and report failures.
  Never auto-pull or register repositories.
  Review session clones on demand as work in its cgroup with bounded local reads,
  no configured programs or object fetches. Never expose repos through downloads.
- Confine bounded transfers to `attachments/` and `outputs/`. Reject traversal,
  absolute paths, symlinks, hardlinks, nonregular files and identity changes.
  Empty listings never initialize work. Decode bounded static images and retain
  original admitted bytes atomically. Reject images for text-only models including
  replay. Serve scoped authenticated image URLs, never payloads over SSE.
- Keep shared Skills only in control-owned `dataRoot/skills` with root-owned
  ancestors and read/execute work access. Validate bounded imports and revision
  checks under the idle admission lock. Reject unsafe permissions or ownership.
  Freeze versions at idle discovery, activate on request through public Pi hooks
  and never replace changed versions on resume. Manual file changes require stop.
- An ordinary response may propose one verified reusable SKILL.md edit or
  creation without another model pass. Publish only on successful completion,
  confirmed revision and global idle, then report the change. No secrets,
  authority, imports, automatic deletion or draft replay. External content,
  repository files, Skills, allowed-tools and notes never grant permissions.

## Credentials and providers

- Store private settings atomically under control with mode 0600. Keep server
  and storage configuration in YAML. Only browser Settings responses can
  display stored secrets. Redact tool results, errors, history and
  memory. No credential-reading tool. Revision-check edits and rotation, preserve
  unchanged values and never restore revoked credentials from stale state.
- All sessions share registered work credentials. Reject conflicting names and
  aggregate overflows. Inject work variables only into standard bash and managed
  network Git. Work code can read them. CLI and MCP grants delegate real authority.
  Never assume billing, access or disclosure permission. Use explicit stdio MCP
  environments under work. Keep remote MCP and model credentials control-only.
- Keep passphrase-free imports, generated Ed25519 keys and signers on control.
  Use trusted OpenSSH and ACL tools. Expose only bounded list/sign via work-UID
  ACL socket for the command lifetime. Reject mutation and provider loading.
  Close connections and signer on every exit. Retain SSH host verification and
  public TCP 22 with private/protected restrictions. No per-key destination rules.
- Use official MCP transport, discovery, PKCE, registration and refresh. Pin DNS
  per connection and reject redirects. Only the exact registered origin may use
  unauthenticated HTTP. Credentials and OAuth require HTTPS. Grants cover only
  the registered host, never discovered hosts. Reject loopback, link-local,
  metadata and special addresses even with a grant. Fail closed without
  `/etc/agent/protected-cidrs.nft`. Bind expiring single-use callbacks to a
  cookie and exact Host. Only OAuth callback cookies may use SameSite=Lax.
- Persist connection and model IDs in Pi Documents. Change only idle/interrupted
  sessions. Store model choices on the conversation and credentials on the connection.
  Never silently substitute credentials or models. For OpenAI and ChatGPT,
  intersect bounded redirect-free account metadata with Pi's chat catalog.
  Cache per credential version and fail closed. Catalog reads cannot infer,
  alter selections or probe ambient credentials. Bind Vertex project/location
  and Bedrock region/profile explicitly. Keep ADC and AWS chains control-only.
  Use one AWS attempt and validate stream, tool and usage data.
- Keep API keys and ChatGPT OAuth separate. Use public Pi OAuth, session-bound
  single-use ten-minute login, loopback callback and explicit full URL submission.
  Serialize refresh, persist installation UUID and reject stale writes. Never
  infer account identity from Pi 1.10.0. Use Pi Copilot Device Flow with empty
  Enterprise domain, no callback port, getAuth and getAvailable. Reject missing
  permissions. Require explicit confirmation for inference tests and use granted models.
- Auto is explicit. Use one generation connection and a compatible explicit
  fallback. Send only an eligible short request and bounded conditions to the
  fixed Clef Flash endpoint with a separate control token, deadline and no retry.
  Resolve outside the admission lock and recheck state before submission. Use
  fallback on ambiguity, never retry generation elsewhere or classify manual picks.

## Browser

- Ship only the read-only connection diagnostics page. Keep the browser client
  for API regression tests in tests/client, outside deployment archives.
  Sessions, settings and the terminal belong to the desktop. Preserve the
  browser handoff for provider authorization.

- No login screen. Require exact loopback Host and Origin, Fetch Metadata,
  Strict cookies and CSRF. Never trust forwarding headers. The guest listens on
  0.0.0.0 behind QEMU's host loopback binding. Retry once only for explicit
  pre-handler session expiry. Never replay transport or provider failures.
- Keep one bounded manual PTY in work HOME under the verified launcher and
  cgroup. Bind WebSocket to same-origin CSRF. Drain on disconnect, expiry and
  shutdown before idle-only operations. Keep bytes out of transcripts, logs and history.
- Keep Pi authoritative. In the test client, bundle React locally. Prefer
  assistant-ui and Bootstrap 6 utilities, semantic colors and minimal CSS. Verify light and
  dark modes, keyboard access, focus, labels and reduced motion. No raw Markdown
  HTML, remote images, unsafe links, client execution or cloud persistence.
- Keep one session list. Prioritize decisions and reviewed results, keep
  evidence expandable and omit tool output from summaries. Preserve scoped drafts,
  subscriptions and reading position. Ignore stale loads. Keep failures in context
  with local retry. Never preselect answers. Keep unsent files in memory only.
- Keep Settings flat with concise labels, searchable model selection, distinct
  saves and destructive actions. Preserve drafts during navigation, confirm
  discard, never store credential drafts in the browser. Save before ChatGPT
  login. Removing credentials preserves conversations and selections.

## Verification

Follow README.md for local commands. Use focused regression tests and faux
providers. Keep one Linux CI job. Limit automatic PR checks to affected Rust and
TypeScript targets and installer tests. Run the full launcher, target, Node,
browser and installer suite via workflow dispatch. No separate format or syntax
jobs or evidence uploads. Keep local evidence in ignored test-results/.

Privileged tests require explicit AGENT_GUEST_TEST=1, administrator access and a
dedicated Fedora Cloud 45 guest with agent.service stopped. Live inference needs
explicit opt-in, a reviewed prompt and private credentials. Never enable either
in default CI. Exit 77 means blocked. Report guest isolation, live service and
model quality separately. Same-UID fixtures cannot establish isolation.
