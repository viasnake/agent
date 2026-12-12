# Repository guidance

## Product and scope

This is a single-user, web-accessible Pi Durable application on prepared Fedora
Cloud Base 45 with systemd and SELinux enforcing. The application has a thin TypeScript HTTP service,
Pi Durable 1.10.0, SQLite and separate control/work users. Machine provisioning,
virtualization, disks, OS initialization and host networking belong outside this
repository. Agent does not depend on or invoke a VM manager, including Devbox.
Users open either a chat or a project. Both use a session containing a Pi
conversation and its working directory. An answered session accepts more input. Independent sessions execute concurrently. Bind model credentials, tools, limits
and cancellation to each admitted session.

install/install.sh downloads checksum-pinned Node.js 26.15.0 and standalone
Python 3.14.11 for Agent. Keep them root-owned under /opt/agent-node and
/opt/agent-python, including preflight checks and work-side PATH. Never depend
on or replace host Node.js/Python. Fedora systemd, nftables, sudo and other
OS utilities remain host dependencies. Build as the invoking regular user;
use sudo only for OS packages, deployment and service control. --build-only
must never request sudo or change the installation. Updates preserve settings,
credentials and work data. Runtime, installation and incompatible storage
changes require an explicitly stopped service.

Do not add a host daemon, VM manager, automatic host startup, Proxmox,
Firecracker, distributed workers, workflow engine or plugin management system.
Ordinary sessions have no job classifications, fixed output formats, artifact
registration or completion gates. For a parallel Git change, the session-scoped work supervisor owns 2–6 file
assignments with up to two concurrent producers, their attempts
and the immutable patch checked against the pinned base. Use the work UID for
Git and tests. Deliver only stored bytes whose candidate passed. Keep response
stop separate from work pause/cancel. Reopen requires explicit continuation.
Explicit project threads have a lead, scoped concurrent specialist assignments and a portfolio dashboard. Use the admitted model and shared response budgets. Tie proposals to a directive revision, retain test evidence and accept decisions through the existing conversation choice API. Answers to pending questions retain the directive revision and specialist evidence. Keep project follow-ups inside the admitted run and its budgets. Publish reviewed written deliverables in the timeline and resolve their cited excerpts against primary records before delivery.
Do not add service-specific connectors or a general workflow engine.
A response ending is not proof that its contents are correct. Use ordinary
CLI/API/scripts and configured MCP tools for new kinds of work.

## Work and delivery

Inspect the worktree and preserve unrelated changes, user data and Git history.
Never delete or automatically convert legacy databases or work directories.
The current database is control/conversations-v1.sqlite; work is under
work/conversations/. The previous state.sqlite and work/jobs/ remain untouched.
Retired management and Markdown documents are inert stored data. Remove their
source-derived content when rebuilding storage for session deletion.

The Projects sidebar offers the overview and project list. Open activity from the list.
Summary updates omit tool output. Keep request identity separate from the revision used
to invalidate stale proposals, and only link evidence and files to their recorded sources.
A project's
progress, conversation and files belong to its detail page. The Chats sidebar
contains ordinary chats. On the progress tab, show the pending decision, current work,
interruption or reviewed result first. Keep individual contributions and evidence in expandable work history.
Question forms start with no selection. A selection or custom answer is admitted only on explicit submit.
Keep its draft scoped to the conversation and question across the overview and detail page.
Tab changes keep the composer and live subscription mounted. Session deletion requires all execution to be idle.
Persist a deletion intent, close the Harness, remove the entire session workspace
through the work UID, and rebuild SQLite through public Pi Storage reads and commits.
Atomically replace the closed database; never directly edit SDK tables. Remove the
session's exclusive history, task/submission/document data and source-derived notes,
including superseded document values. Retain only content already inherited or quoted
by surviving sessions, stable history IDs, and content-free tombstones/request hashes
that prevent replay from restoring deleted sessions. Preserve as-of document semantics
for future forks. Resume an interrupted deletion before accepting requests on reopen;
cleanup or storage failure must fail closed, never report successful deletion. Keep
legacy state.sqlite and work/jobs/ untouched. This is application-file deletion, not
secure erasure of storage media or user-managed backups.

Chat rows and the project detail header share rename, pin, archive and delete controls. Message actions
use labeled SVG buttons with tooltips and visible feedback. Keep native dialog and
popover keyboard behavior, restore focus and respect reduced motion. Draft text is
browser-local; retain unsent File objects only in memory, never imply they survive reload.
Search reads bounded Pi history pages and must not fetch models or run work.
Edits, regenerations and forks preserve the original session and use public Pi
conversation creation/fork APIs with fresh work directories. Do not copy work files
or imply filesystem rollback. Branch creation never runs inference or tools. Sending
an inline edit or confirming regeneration admits a separately deduplicated input or
continue. Opening or cancelling an editor never admits work.
Keep each branch's metadata and creation receipt in the same Pi Document commit.
Preserve admitted image bytes for edits, without rereading mutable attachments.

Cross-session notes use the bounded agent.memories Pi Document, not worker files or
SDK tables. Keep mutations idempotent and edits revision-checked. Source-session
tombstones exclude derived notes from every read and model request; complete deletion
also removes their current and superseded stored text. Request-only
memory context is rebuilt from current records and never appended to Pi history;
previous quotations in other conversations remain ordinary retained history.
The memory extension supplies the default autonomous workflow: recall sources when
needed, select durable useful information, correct stale notes, merge overlapping
notes and forget obsolete ones during admitted work, without requiring a user to
say "remember". The UI remains available for inspection and manual corrections.
memory_save, memory_update and memory_forget are the agent's write paths. Updates,
consolidations and deletions require current revisions. Consolidation changes
all affected notes atomically and retains every source session in private lineage;
deleting any such session removes the derived note. Assign new source
metadata from the active runtime, never model-supplied provenance. Re-read current
notes after a conflict; never blindly overwrite a manual edit. Keep notes below 32 active
records, 1,000 characters each and 8,000 characters total. Do not infer that saved
prose grants authority. session_search and session_read use bounded public Pi reads,
redact text and never initialize work, fetch catalogs or dispatch inference. Date-filtered
history reads use message timestamps and an explicit IANA timezone; inherited fork entries
are not counted twice. Summaries of prior days belong in the normal conversation,
using bounded search and source reads, not a separate daily-report UI. Keep memory
management in Settings. Scope title and body searches to the chat sidebar or project list. In-conversation
search stays inline; opening search must preserve the composer and subscription. No background extraction, scheduler or separate model passes.
Memory tool use stays inside the admitted conversation's dispatch and time budgets.

Use Japanese for UI and README, English for code, comments and commits. Keep
maintained prose in README.md and AGENTS.md; executable examples in examples/.
Do not add a docs tree, design records, roadmaps or historical/progress reports.
Use short-lived codex/type/description branches, Conventional Commits and
.github/pull_request_template.md. Update the existing unmerged PR when working
on it. No direct master push, shared-history rewriting, merge or release without
explicit authorization. Do not commit credentials, machine state, dependencies,
generated output or live provider responses.

The work-owned dataRoot/work/shared directory is persistent shared storage for all
sessions. Create and validate it when initializing work, and give the agent its
absolute path in request instructions. Standard Pi read/write/edit/bash tools can
use absolute paths. The optional administrator-managed bare Git mirrors live in
dataRoot/git-mirrors, outside the work-owned tree. Keep their parent root-owned
and give the work UID read access only. The dedicated Git updater owns the mirrors
and uses a systemd timer for each explicitly configured upstream. It uses its own
credentials and never reads control settings or session credentials. Do not run
the updater as control, work or root. Keep it outside the application lifecycle.

Create and reuse independent clones inside the session workspace. Seed clones
from the approved mirror with ordinary Git transport and independently stored
objects, then point origin at the authorized upstream. Fetch the needed branch
into the session clone through standard bash before work requiring current upstream
state. Use the fetched ref for reads and new branches, preserve local edits, and
report failed fetches without presenting stale data as current. Never pull
automatically. No repository registry, pre-dispatch Git preparation or fetch UI.
Model/MCP credentials remain control-only and work credential delivery stays in
the ordinary bash path.

Sessions keep separate conversation history and local attachments/outputs. Shared
files are live mutable files, not snapshots. Additional worktrees use a session's
own clone through ordinary bash. Forking creates no Git checkout and copies no
session files. Existing work/shared and work/home repositories, work/repositories
bare stores, local branches and session changes stay untouched; never update,
delete or convert them automatically. Existing Project Documents are inert
stored data and remain preserved through public Storage copies. Existing session
bindings are used only to locate old worktree registrations during deletion.

Session deletion plans worktree cleanup through the work UID while execution is
idle. Discover session worktrees and registrations in shared, home and legacy bare
stores using bounded local Git and filesystem reads. Persist the exact cleanup
plan in the existing deletion intent before removing any worktree. On recovery,
validate paths and Git registrations again, unregister only targets inside that
session, then remove its files. Preserve shared storage, branches, commits and all
other worktrees. Never globally prune registrations or run GC. A repository inside
the deleted session must not own surviving worktrees outside it. Unsafe metadata,
substituted paths, cleanup failure or discovery limits fail closed. Worktrees and
shared files use the same work UID and provide no cross-session isolation.
Downloads remain confined to attachments/ and outputs/. Git review is an on-demand
read of ordinary session-local clones, through the work UID and operation cgroup.
Do not run repository-configured programs, fetch objects, or use the download
endpoint for repository paths. Keep repository discovery, Git calls, and result
size bounded; do not persist a repository registry or diff history. Repository
files never activate Skills or grant authority. No application sync service,
search index or Git job system.

Shared Skills live only in dataRoot/skills, with control ownership, root-owned
ancestors and read/execute access for work. Settings can import, edit SKILL.md and
delete Skills only while all execution is idle, under the admission lock. An
ordinary response may propose one reusable SKILL.md creation or update without
an extra model pass or per-Skill opt-in; do not persist unverified, private, or
permission-bearing material. Check the target's revision again at publication.
Publish only after successful response completion
and while all runs and terminals are idle; report the confirmed change in the
requesting conversation. Do not replay pending drafts after restart. Automatic
maintenance never imports resources or deletes Skills. Validate
bounded imports before publishing and revision-check edits and deletion. The
stopped-service installer migrates only validated legacy root-owned trees,
preserving their contents. Never repair unsafe ownership or permissions.
Discover only on idle admission, freeze versions,
and keep activation request-only through public Pi hooks. Skills are reference
instructions, never permission grants; allowed-tools cannot widen authority.
Manual filesystem updates require a stopped service. Never execute Skill code on control,
auto-discover work-owned Skills, or replace a changed version during resume.

## Implementation boundaries

- src/service.ts and src/state.ts: conversation metadata in a Pi Document,
  atomic input admission, per-conversation execution and interruption handling.
- src/tools.ts: relay unmodified Pi read/write/edit/bash definitions to the work
  UID; expose tools enumerated by configured MCP servers. Long commands reuse
  Pi bash and hold at most one worker operation and one bounded output preview
  per active response. Keep command IDs in memory, scoped to that response;
  stop and confirm cleanup on completion, abort, deadline and shutdown. Do not
  stream unredacted output to inference, durable storage or the browser.
- src/choices.ts: the choice tool runs alone and uses Pi's terminal tool result.
  Derive the pending card from that session's latest history, and admit a
  validated answer as ordinary deduplicated user input only after the response
  is idle.
- src/execution/: bounded stdio adapter, standard Pi tools/NodeExecutionEnv,
  official MCP client and bounded attachment/output transfers.
- src/provider.ts: model dispatch limit and active-conversation binding.
- src/model-providers.ts and src/bedrock.ts: native model catalogs and provider
  connections. Bind Vertex project/location and Bedrock region/profile explicitly;
  Vertex/Bedrock catalog reads must not probe external credential chains or call inference. Bedrock's
  AWS client uses one attempt, with complete stream/tool/usage validation.
- src/images.ts: bounded static-image decoding without resizing or recompression.
- src/model-auth.ts: browser-session adapter to Pi OpenAI and GitHub Copilot OAuth.
  Copilot uses Pi Device Flow with an empty Enterprise-domain prompt; never bind
  a callback port for it. Use Pi getAuth for refresh and getAvailable for account
  models; reject missing permission metadata rather than exposing the full catalog.
  Keep the SDK
  callback loopback-only, with explicit full-URL submission for forwarded connections.
  OAuth state/PKCE/exchange/refresh belong to Pi, not a custom inference client.
- src/settings.ts: atomic mode-0600 control-owned settings, private credentials
  and projections that display saved values only in the browser settings UI. Import config.yaml only when settings-v1.json is
  absent; preserve the source and old credential files. Web-managed fields have
  one source of truth thereafter. Server/disk settings remain in config.yaml.
- src/mcp.ts and src/remote-http.ts: official Streamable HTTP/OAuth client and
  bounded HTTP(S) fetch with DNS address pinning. No custom MCP protocol.
- src/server.ts and web/: local browser sessions, conversation projections and SSE.
  Pi remains the only conversation/execution owner; the React UI adapts the
  existing API without client-side tool execution or cloud persistence. Bundle
  browser dependencies locally with esbuild. Use Bootstrap 6 components and
  semantic color variables for controls and custom surfaces, including hover,
  focus and disabled states. Prefer existing assistant-ui and Bootstrap components
  and utilities; write custom CSS only when they cannot express the required behavior
  or layout. Verify both light and dark system preferences.
  Keep Markdown HTML and remote images disabled; allow only safe external links
  and scoped output downloads. Keep UI copy to labels, status and actionable
  errors; avoid explanatory prose. Keep interruption and history-load failures in
  the conversation transcript, with a local retry for failed loads. Reselecting
  a conversation preserves its draft and subscription; ignore stale navigation
  requests and never let an initial HTTP load overwrite a newer SSE snapshot.
- install/: application installation/update, dedicated users, approved storage,
  systemd units, the fixed work-user launcher and application egress rules.
  Never format, mount, partition or create storage here. Record the actual users
  and persistent mount in root-owned /etc/agent/installation.json. Refuse missing
  or changed mounts, shared identities, unsafe ownership and unexpected existing
  installations. Keep the previous application/runtime as backups. For hot
  updates, stage the app without replacing any live files. Use only the private
  systemd runtime socket to stop admission and wait for requests, runs and PTYs
  to finish. Release admission on timeout or installer disconnect before stop
  is committed. Switch only after a clean exit, with the single SQLite writer
  lock unchanged. Never automatically stop a new process of uncertain readiness.
  Keep `agentHotDeployEpoch` in `package.json` equal for mutually compatible
  persisted data and configuration; increment it for incompatible changes.
  Require a stopped update for changes to `install/` or the locked Pi Durable
  package. Use Fedora's resolver configuration without modifying it; allow only its DNS
  addresses on TCP/UDP 53. Apply nftables atomically and fail closed on errors.

Inspect installed SDK exports/declarations before changing integration code.
Use public Pi APIs. Keep inputs and their metadata in the same transaction;
transaction drafts must not escape commits. Pi owns its tasks, inbox, history
and tool replay policy. Do not implement a second workflow model or directly edit
SDK tables. Execution tools remain replay-unsafe. Reopen never resumes inference
or commands without explicit user input; preserve unapplied input when aborting.
A failed storage session must stop and reopen, not continue accepting input.

## Safety

Keep the DB, model credentials and service installation separate from arbitrary
work code. No project code or executable MCP server runs as agent-control.
The fixed root-owned work launcher permits only agent-work, no arguments and
no SETENV. The separate no-argument root destination helper is callable only
by agent-control for browser settings; it accepts bounded structured input and
updates only the dedicated IPv4/TCP nftables set. Keep the on-disk policy
root-owned and preserve loopback, local and administrator-protected address
boundaries. A partially applied update must not widen the persisted policy. Apply NoNewPrivileges after the UID switch. Build a clean work
environment; never inherit control credentials, host homes or SSH agents.
Never silently fall back when mount/UUID, UID, firewall or cleanup is unavailable.
Run each executable worker operation in a delegated cgroup and confirm membership
before dispatch. Drain that cgroup on completion or cancellation. Retain systemd
control-group cleanup and bounded tool duration/output.

Credential visibility in Settings is independent of agent access. Show saved work,
model and MCP values in the browser UI, including private keys and OAuth tokens,
but do not expose a credential-reading agent tool, model context or worker API.
Retain redaction of tool results, history projections and memory. Model and remote
MCP credentials remain control-only. UI visibility grants no additional authority.

Work credentials are centrally managed in the private settings store. All sessions
use all registered work environments and SSH signers without credential selection.
Resolve and freeze values at idle admission; reject conflicting environment names
and aggregate limits. Inject work environment values only into standard bash and managed network Git;
these values are necessarily readable by work code. Never treat masking as an
isolation boundary. Preserve unedited values server-side and revision-check edits.
SSH imports use passphrase-free keys for automatic use. New entries can generate
Ed25519 keys on control. Only the settings UI can display the private key; work
code receives a signing socket, not the key. Keep keys and OpenSSH
signers under the control UID; expose only bounded list/sign requests through a
work-UID ACL socket for the command lifetime. Reject agent mutation and provider
loading requests. Close existing socket connections and the signer on completion,
interruption or failure. Never forward host agents implicitly. Use trusted OS
OpenSSH/ACL utilities, not project executables, on control. SSH adds public TCP 22
to work egress; retain private/protected-address restrictions and ordinary SSH host
key verification. Do not add per-key destination restrictions.

Explicitly configured work-side CLI/MCP credentials delegate their authority to
the agent. Do not claim prompt restrictions or UI approval completely constrain
a freely callable authenticated shell. Do not infer credentials, billing,
company access or disclosure permission. stdio MCP uses the work UID and only
explicitly supplied environment values. Remote MCP and OAuth credentials stay
on the control side; never pass them to the worker. Use the official MCP SDK
for transport, discovery, PKCE, registration and refresh. Keep login state
single-use, expiring and bound to a callback cookie and exact configured Host.
Only the OAuth callback cookie may use SameSite=Lax; API sessions stay Strict.
Allow unauthenticated HTTP only to the exact registered origin; credentials and
OAuth require HTTPS. Reject redirects, resolve every connection and pin the checked address.
Reject loopback, link-local, metadata and special addresses even with a grant.
Registering an MCP URL grants that exact host access to private/company networks;
discovered internal hosts do not inherit this permission. Preserve existing grants
without exposing a separate host-list editor. Consult /etc/agent/protected-cidrs.nft;
missing network policy fails closed.

Store the selected credential configuration ID and actual model ID in each conversation
through Pi Documents. Settings entries manage provider credentials independently
of model choice; keep legacy per-entry model values readable without rewriting data.
Only idle/interrupted conversations can change it; never silently replace a deleted
selection with another model. Keep legacy defaultModel only as the initial selection.
Expose connection-specific chat models in the conversation UI. For OpenAI API-key
and ChatGPT OAuth, intersect the account's model metadata with Pi's supported chat
catalog; never append hidden, unsupported or legacy selections to that result.
Model-list reads may fetch bounded OpenAI metadata and use Pi credential refresh,
but never inference. Cache briefly per credential version, isolate failures and
never fall back to the full catalog on failure. Other providers retain Pi catalogs;
do not probe their external credential chains during catalog reads. Listing must
not change a conversation's stored model selection.
Auto is an explicit selection, separate from the last bound model. Limit it to
one configured generation connection, bounded natural-language routing rules,
and an explicit fallback chat model. Verify candidates against that connection's
catalog and preserve the fallback model's input capabilities. Classify only a
short eligible new request against the configured conditions, not history, files,
tool output, memory, or other settings. Use a separate control-only Workers AI
token, the fixed Clef Flash endpoint, a deadline and no retry. Resolve outside
the shared admission lock and recheck settings and conversation state before
submission. If no compatible rule wins confidently, use the configured fallback
model. Never bind another connection or retry generation with another model.
Manual selections do not call the classifier.
Apply settings at the next idle execution admission. Do not mutate a running
provider, tools or budgets. Install/uninstall server extensions using the Pi
Registry; isolate each connection failure and never replay an ambiguous tool
mutation. Connection tests cannot run worker cleanup during an active tool.
OAuth rotation uses atomic private writes; stale edits/callbacks must not restore
revoked credentials. Only Settings responses display stored values. Agent-facing
projections, tool results and errors must not disclose model/MCP secrets.
Use short UI labels (Test, stdio, arguments) and named MCP cards with enabled first.
Environment variables use visible name/value rows; unchanged values are preserved server-side.
A blank edited key deletes that credential, not its model or conversation.
Keep credential-delegation rules in this guidance, not helper prose in forms.
Use a searchable model picker in the conversation composer;
persist selections server-side and retain keyboard navigation and focus restoration.
Model and MCP settings use collapsible sections. Do not show application branding.
Keep settings navigation flat and labels concise. Avoid redundant status copy and
normal-state reload or discard controls; retain recovery actions for failures. Separate
connection identity, authentication and destructive actions within forms. Keep
the global settings save action distinct from memory and Skill saves and available
across sections when dirty. Preserve local editors during section changes; confirm
discarding drafts on exit and never persist credential drafts in browser storage.
Transient results use one dismissible bottom-right notification with timed dismissal;
pause dismissal on keyboard focus and keep essential connection state visible.
Starting ChatGPT authorization saves edited settings first; deleting a connection
removes its stored credentials while retaining conversations and their selections.
A model connection test requires explicit inference/usage confirmation.
ChatGPT tests fetch the account's visible model list and intersect it with Pi's
catalog before inference; never assume the bundled catalog's first model is granted.
Keep model-list fetches bounded and redirect-free. Show short classified test errors,
never raw upstream messages or credential-bearing response bodies.
OpenAI API-key and ChatGPT OAuth are separate explicit selections: never fall back
between billing sources or to ambient credentials. Persist the installation UUID,
access/refresh rotation and expiry under control ownership; serialize refresh and
reject writes from a replaced credential version. Login is session-bound, single-use
and bounded to ten minutes. Use the public Pi OAuth interface, not SDK patches.
Pi 1.10.0 registers a new dynamic client on each login and does not expose a validated
ID-token identity. Do not display account identity or claim returning-account
verification; model authorization uses its scoped access token. Keep this SDK
limitation distinct from successful local OAuth transport tests.
Uninitialized output listings are empty and must not initialize work or MCP.

List and allow downloads only within outputs/ and attachments/: reject absolute paths, traversal, symlinks,
nonregular files, hardlinks, oversized files and path replacement during reads.
Uploads go explicitly into attachments/ and appear alongside generated files with
their original filenames. Files are mutable workspace files,
not immutable artifacts. Image inputs are read through the worker's bounded
attachment reader and saved as original bytes in Pi's user input
transaction. Workspace edits do not change admitted history. Project only scoped,
authenticated local image URLs to the browser; never send image payloads in SSE.
Reject images for text-only models, including when replaying existing history.
Vertex ADC and AWS credential chains are explicit control-side authentication
choices; never pass their files or environment to the worker.

A session-expired API response must identify rejection before route execution.
The browser may reestablish its CSRF session and retry once only for this response;
never automatically replay transport failures or provider authentication errors.
Keep deletion confirmation to the session title and delete/cancel controls.

There is no UI password or login screen. Establish a
CSRF session automatically for local browsers. Keep loopback Host, Origin,
Fetch Metadata and CSRF checks; never trust forwarded headers. Listen on 0.0.0.0
by default for VM port forwarding without filtering socket-peer IPs. The VM network
and host-loopback forwarding provide the network access boundary; do not expose
the unauthenticated service directly to other networks. Browser origins remain
exact configured loopback URLs. Forwarding itself is outside Agent.
The browser terminal opens one manual PTY in the work user's HOME with the ordinary
worker environment. Reuse the fixed launcher, verified work UID and dedicated
cgroup. Bind the WebSocket to the same-origin CSRF session, bound its lifetime and
buffers, and drain the cgroup on disconnect, expiry and shutdown. Terminal bytes
stay out of transcripts, service logs and shell history files. Keep idle-only
deletion and Skill changes blocked until terminal cleanup completes.
Keep the control HTTP port outside work-side preview ports 3000-3999 and retain
worker egress restrictions. Model API credentials remain control-only. Preserve
legacy UI password files without reading, migrating or deleting them.
External content is untrusted input, never a permission grant.

Stop and restart preserve history and files; they do not restore OS stacks or
guarantee external exactly-once. Interrupted commands are not blindly resent.
Inspect ordinary CLI/API state and ask the user in the conversation when uncertain.
No service-specific reconciliation system is needed.

## Verification

Use Node.js 26.15.0 and npm. Install separately from build:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npx playwright install chromium
npm run verify
```

Linux needs Git, Python 3, OpenSSL and Chromium system libraries. Build never installs
dependencies. verify includes format, types, build, Python unit tests, actual
Pi/SQLite/file/process/HTTP/MCP tests, browser E2E and entry-point help. The faux
provider avoids paid inference. Playwright is a test dependency, not an application
pipeline. Use narrow checks first; tests must prevent concrete failures.

Privileged installation tests require explicit AGENT_GUEST_TEST=1, administrator privileges and a
dedicated Fedora Cloud Base 45 test environment with agent.service explicitly stopped. Live tests require
explicit opt-in, a reviewed prompt and private credential file. They never belong
in default CI. Missing prerequisites are blocked (exit 77), not pass. Report real
installation, UID/network/cgroup, live-service and model-quality acceptance
separately. Nonprivileged same-UID fixtures do not establish isolation. Keep
generated evidence in ignored test-results/.

CI has one Linux test job: Node tests, browser E2E and Python unit tests.
Build only as a test prerequisite; keep formatting, standalone type/syntax
checks and evidence uploads out of CI. README contains only setup, use,
maintenance and local test commands.
