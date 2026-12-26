# Architecture and data flow

This describes what the code does today. Where something is a convention the code does not enforce, it says so.

## System boundary

Two data stores with different jobs:

- **SQLite is the source of truth** for todos, subtasks, memories, reminders, channel history, integration cursors, review state, and delivery attempts. Opened with `better-sqlite3` in WAL mode ([`server/db.ts`](../server/db.ts)).
- **Algolia holds denormalized retrieval projections** of a subset of that data, for keyword, semantic, and faceted discovery ([`server/algolia.ts`](../server/algolia.ts)).

Agent Studio handles reasoning and tool selection. It is not a database and never writes one directly.

Because Algolia only ever holds derived projections, dropping an index loses nothing. A full rebuild from SQLite is one call.

## Why SQLite stays authoritative

CRUD needs invariants a retrieval index is not designed to own:

- todo and subtask writes need transactions;
- status transitions and reminder schedules need validation;
- update and delete need ID validation and, for deletes, explicit confirmation;
- deletion and retention need one unambiguous lifecycle;
- application reads have to stay correct during indexing lag or an Algolia outage.

A search hit can be stale, and it is a projection rather than the full record. So the agent may use a hit to find an ID, but the tool that changes something reads the current SQLite row first. That ordering is what makes indexing lag harmless: it can cost a search hit, never a wrong write.

## The single process

On Railway and Docker, everything runs in one Node process ([`server/index.ts`](../server/index.ts)). The [Cloudflare adapter](CLOUDFLARE.md) puts the same Express routes and background jobs in one Durable Object. Its SQL transactions are synchronous. Picture bytes remain in SQL until the private R2 copy is confirmed. A Durable Object alarm wakes the worker between requests.

| Piece | Where |
|---|---|
| JSON API and static `dist/` bundle | [`server/app.ts`](../server/app.ts) |
| Twilio and Sendblue webhooks | [`server/routes/webhooks.ts`](../server/routes/webhooks.ts) |
| Outbound message provider selection | [`server/messaging.ts`](../server/messaging.ts) |
| Agent tool endpoint | [`server/routes/agent.ts`](../server/routes/agent.ts) |
| Tool implementations | [`server/tool-executor.ts`](../server/tool-executor.ts) |
| Server-side agent loop (SMS, digests) | [`server/agent-runner.ts`](../server/agent-runner.ts) |
| Background worker, every 60s | [`server/worker.ts`](../server/worker.ts) |
| Algolia projection and reindex | [`server/algolia.ts`](../server/algolia.ts) |

There is no separate indexer, cron service, or queue broker.

## Indices

| Env override | Default name | Contents |
|---|---|---|
| `ALGOLIA_TODO_INDEX` | `devcon_assistant_todos` | todos and subtasks |
| `ALGOLIA_MEMORY_INDEX` | `devcon_assistant_memories` | memories |
| `ALGOLIA_MESSAGE_INDEX` | `devcon_assistant_messages` | web and SMS channel messages |
| `ALGOLIA_PRODUCT_INDEX` | `devcon_assistant_products` | the Walgreens-styled demo catalog (`store_products`) |

Settings for all four are version-controlled in [`agent-studio/indices/`](../agent-studio/indices/) and applied by `npm run setup:algolia` or `POST /api/admin/algolia/setup`.

The hosted Agent Studio search tool `personal_data_search` reads the first three ([`agent-studio/tools/algolia-search.json`](../agent-studio/tools/algolia-search.json)). The products index is read by the `search_store_products` client tool, which falls back to an in-process ranking over the SQLite rows when Algolia is not configured.

## What is indexed and what is not

**Indexed:** todos, memories, channel messages, and the store catalog. A todo's notes (`todo_comments`) are not an index of their own: their text is folded into the todo's record, and adding or deleting one re-queues that todo. Messages are filtered to `user` and `assistant` roles, and turns marked `metadata.internal` (digest scratch work) are excluded. The catalog is reference data from a checked-in file, [`server/catalog/walgreens-products.json`](../server/catalog/walgreens-products.json), loaded into `store_products` by `loadStoreCatalog()` at server start and before each CLI command; only rows whose file entry changed queue an index job, so a routine boot leaves the outbox alone.

**Not indexed, fetched live on every call:** all Jira and Confluence data. The eight Atlassian tools hit the Atlassian REST API through [`server/atlassian-service.ts`](../server/atlassian-service.ts) and return the response to the agent. Nothing is copied into Algolia or SQLite, so there is no staleness window and no second copy of somebody else's data to keep in sync.

**Stored outside SQLite:** the pictures people text the assistant. SQLite holds the `attachments` row (content type, size, hash, description, kind) and `memory_attachments` links; the bytes live as files in `ATTACHMENTS_DIR`, beside the database by default, so they ride the same volume and need the same backup. The files are not indexed. A memory's search record carries only the text of its pictures' descriptions, and only of pictures from the same chat as the memory's area (a private picture is never shown to, or searchable from, a group), unless `ATTACHMENT_TEXT_INDEX=off` leaves it out. See "Pictures kept" in [`SMS_AND_EVENTS.md`](SMS_AND_EVENTS.md).

**Not indexed, and not copied:** hosted pages (their saved pictures included: a block holds only attachment ids, and the bytes stay in the attachments directory). `shared_pages`, `page_votes`, and `page_events` hold what a page is made of and who answered it; a page's record-reading blocks read todos, memories, and moods from SQLite when it is opened, so nothing about a page is queued to Algolia and a page is never stale. See [Hosted pages](TOOL_ENDPOINT_MAPPING.md#hosted-pages). Anything a page *writes* to an indexed entity (a ticked checklist step is a todo status change; a shopping list or chore rotation creates todos) goes through the same functions as the REST API and so queues its index job as usual.

**Derived on read, never stored:** the Insights page (`GET /api/insights`, `server/insights.ts`) is computed from `todos`, `todo_completions`, `memories`, and `channel_messages` on each request, in the owner's timezone. It writes nothing, so it enqueues no index job and has nothing to reindex. Because it runs synchronously on the one thread the workers share, a result is cached in memory for 30 seconds per range and scope, and its day bucketing uses a precomputed table of local-midnight instants instead of formatting every row.

**Not indexed until you choose:** Granola meeting notes sit in a review queue and only become searchable if you save one as a memory.

## The agent, two transports, one executor

There are 31 `client_side` tools ([`agent-studio/tools/client-tools.json`](../agent-studio/tools/client-tools.json)) plus the one hosted search tool. Despite the name, every `client_side` tool executes on the server, in `executeAgentTool()`. Only the transport differs:

- **Browser.** The React widget ([`src/features/chat/AgentStudioChat.tsx`](../src/features/chat/AgentStudioChat.tsx)) talks to Agent Studio directly. When Agent Studio asks for a tool, the browser forwards it to `POST /api/agent/tools/:name`, which is session-authenticated and calls `executeAgentTool()`.
- **SMS and scheduled sends.** [`server/agent-runner.ts`](../server/agent-runner.ts) calls the Agent Studio completions API itself and calls `executeAgentTool()` in-process, no HTTP and no session. The loop caps at 16 tool iterations and four minutes per turn. The scheduled sends — the daily digest, digest briefs, the owner's evening check-in, and each group chat's morning note and evening question — are app-composed `internal: true` turns on this path; the group ones run on the group's own thread so they inherit its scope (see [`SMS_AND_EVENTS.md`](SMS_AND_EVENTS.md#group-check-ins)). A group's shared evening entries are ordinary journal memories under the group's area, so they appear on the Reflections page there; `get_reflection_evidence` itself stays owner-only.

Both paths run the same validation, the same SQLite access, and queue the same index jobs. That is why a reminder can send and a text can get answered with no browser open anywhere.

The exception is the pair of iMessage tools, `react_to_message` and `reply_in_thread`, which act on the conversation rather than on stored records. They read a `ToolTurnContext` that only the SMS path can supply, and refuse on the browser transport. See [`docs/TOOL_ENDPOINT_MAPPING.md`](TOOL_ENDPOINT_MAPPING.md#imessage-reactions-and-inline-replies). `send_product_cards` reads the same context to text picture cards mid-turn, but degrades rather than refuses on the browser: it returns the cards for the agent to describe. See [Shopping](TOOL_ENDPOINT_MAPPING.md#shopping).

Conversation storage is split for historical reasons: `channel_threads` / `channel_messages` back the agent and SMS (and are what gets indexed), while the older `conversations` / `messages` tables back the deterministic fallback chat at `POST /api/chat` used when Algolia credentials are absent. `group_members` sits beside them: who is in each iMessage group thread, with the names and relationships people gave, never indexed itself.

### Conversation identity

A thread is keyed on its `address` and lives forever; the `agent_conversation_id` beside it does not. For a text the address is the sender's phone number, except in an iMessage group chat, where it is `group:<group_id>` so everyone in the group shares one thread and each inbound row names its speaker in `metadata_json` (see [Group chats](SMS_AND_EVENTS.md#group-chats)). Agent Studio files each turn under that id, titles the conversation from its first message, and never retitles it, so an id that outlives its context window collects weeks of unrelated turns under one stale title. Both channels therefore retire it once the thread has been idle past the 24-hour window a turn is answered against, which keeps one Agent Studio conversation equal to one sitting:

- **SMS and scheduled sends.** `rotateStaleConversation()` in [`server/agent-runner.ts`](../server/agent-runner.ts) checks the newest message on every `getOrCreateThread()` and issues a new `alg_cnv_…` when the thread has gone cold.
- **Browser.** The widget would otherwise invent an id per mount, leaving nothing to correlate against. [`src/features/chat/conversation-id.ts`](../src/features/chat/conversation-id.ts) resolves one from `localStorage` under the same idle rule, passes it as the `Chat` `id` prop, and sends it to `POST /api/conversations/web/sync` as `agentConversationId`.

Note that the id buys observability, not memory: Agent Studio stores the transcript under it but does not replay it, which is why `threadHistory()` resends the window on every turn.

What the window carries matters as much as how far back it reaches. Alongside each past turn's text it replays that turn's **successful write results** — the `create`, `update`, status, and `delete` tool parts rebuilt from the stored `metadata_json.parts` — and nothing else. A window of prose alone cannot distinguish a write the agent performed from one it merely announced, and an agent that promised "I'll remind you at 1:45," was told "yes," and then read its own sentence back as the record skipped the create and confirmed a reminder that never existed. Reads are deliberately excluded: repeating an Algolia duplicate preflight is cheap and expected, and a replayed preflight hit is precisely what got misread as proof that the write behind it had landed. A failed write is excluded for the same reason in reverse. A user message with no reply after it — a turn whose attempt died, or the one being answered now; a mid-turn bubble, a product card, a reminder, or the line sent when a turn is given up is an assistant row but not a reply — gets the same treatment from its tool rows directly: the successful writes filed between it and the next user message are placed after it as the assistant message that was never written, so neither the retry nor the next text in the thread takes the request for untouched. An app-composed instruction (`metadata.internal` on a `user` row — a digest, a brief, a check-in) is left out of the window once its turn is over: it is appended when it is the turn being answered, and afterwards only the reply it produced remains, since that is what the people in the thread are answering. This is separate from `get_conversation_context`, which still returns only `user` and `assistant` messages and never tool traces.

## Write path

Same for a REST call from the UI and a tool call from the agent:

1. Validate the payload with the shared Zod schemas ([`server/schemas.ts`](../server/schemas.ts)). Updates take `{ id, patch }`; deletes require `{ id, confirmed: true }`.
2. Write SQLite scoped to the fixed user. Todo writes wrap the row, its reminder rows, and its index job in one `db.transaction()`.
3. `queueIndexJob(db, entityType, entityId, operation)` inserts into the `index_jobs` outbox, or revives an existing `pending`/`failed` job for the same entity so repeated edits coalesce.
4. `search.flushSoon()` schedules a flush on a microtask.
5. `AlgoliaSync.flush()` claims due jobs, builds the projections, and writes them in batches of up to 1000.
6. The tool returns the canonical record read back out of SQLite.

Algolia is never written first. A failed SQLite write must not be reported as a successful action.

Failed index jobs retry with exponential backoff, `min(3600, 2 ** min(attempts, 10))` seconds. The worker's maintenance pass also flushes anything still pending or failed and prunes finished jobs after seven days, so a flush lost to a crash gets picked up within a minute.

## Read path

For exact current state the agent calls `get_agenda`, `list_todos`, `get_todo`, `list_reminders`, `get_memory`, or `list_life_areas`, and those read SQLite directly.

For fuzzy discovery it calls `personal_data_search`, which Algolia executes against the three personal-data indices with a fixed `userId` filter and an allowlist of retrievable attributes. Before any update or delete it re-reads the record from SQLite by ID.

A turn answered in an iMessage group chat reads inside a fence. The runner puts `scope` (the group's life area and thread) on `ToolTurnContext`, and [`server/tool-executor.ts`](../server/tool-executor.ts) treats a record from any other area as not found, filters every list to the area, opens only the group's own thread in `get_conversation_context`, and refuses the reflection, review, and Atlassian tools. The hosted search tool runs on Algolia's side, so the same completion request carries `algolia.searchParameters` keyed by index name that pin todos and memories to the area's `life_area_id` and messages to the group's `threadId`; a query-time filter replaces the tool's own, so the `userId` clause is repeated in it. See [Group chats](SMS_AND_EVENTS.md#group-chats).

Older conversation recall is a two-step: search the message index semantically, then call `get_conversation_context` with the returned `threadId` and `objectID` to read a bounded window of surrounding messages out of SQLite. Recent context does not need search — the SMS runner loads a 24-hour, 40-message window from SQLite on every turn, carrying each past turn's successful write results with it as described under Conversation identity.

When Algolia is unavailable, `GET /api/search` and `GET /api/conversations/search` fall back to a bounded SQLite `LIKE` scan, and the agent panel serves a small deterministic assistant instead of Agent Studio. Direct CRUD and agenda reads are unaffected.

## Reindexing

`npm run reindex`, or the Reindex button in Settings, which posts to `POST /api/admin/reindex`.

Both call `AlgoliaSync.reindex()`, which for each index reads every row from SQLite and makes a single `replaceAllObjects({ indexName, objects, batchSize: 1000 })` call. Algolia stages the records into a temporary index and swaps it in atomically, so there is no window where the index is half-built, and records deleted from SQLite cannot survive in the index. Any index jobs that were pending beforehand are marked done, since the rebuild supersedes them.

## Consistency model

SQLite is strongly consistent for this app's reads and writes. Algolia is eventually consistent with it.

- `objectID` always equals the SQLite entity ID, so the outbox is idempotent and replayable.
- There is **no** reconciliation job comparing the two. Drift is handled by retrying `index_jobs` and, if needed, a full `replaceAllObjects` rebuild.
- An Algolia outage degrades discovery. It does not break ID-addressed CRUD or agenda reads, and it never makes Algolia authoritative.

## Projections

Todos carry `objectID`, `userId`, `title`, `notes`, `status`, `priority`, `category_id`, `category_name`, `parent_id`, `due_at`, `reminder_at`, `extra_reminders`, `recurrence`, `is_recurring` (a facet), `last_completed_at`, `comments` (the newest 20 notes' text, newest first, each cut to 500 characters and 4 KB in all, searchable; on a task filed under a group's area, only the notes a group may see), `last_comment_at`, `started_at`, `completed_at`, `created_at`, `updated_at`, and the resolved life area (`life_area_id`, `life_area_name`, `life_area_slug`, `life_area_source`). A subtask is a todo whose `parent_id` points at another todo. A repeating todo is one whose `recurrence_json` holds a rule; its `due_at` is the current occurrence, and the completed ones are logged in `todo_completions` (see [`SMS_AND_EVENTS.md`](SMS_AND_EVENTS.md#repeating-todos)).

Memories carry `objectID`, `userId`, `kind` (exactly `fact`, `note`, or `journal`), `title`, `content`, `mood_label`, `mood_score`, `category_id`, `category_name`, `tags`, `occurred_at`, `occurred_on` and `occurred_on_text` (the local day, as `2026-07-31` and `Friday, July 31, 2026`, searchable so a date works as a query term), `review_worthy`, `created_at`, `updated_at`, and the same life-area fields.

Memories also carry `attachment_text`, the descriptions of the pictures saved with them, and it is searchable (the memory index settings list it, so re-run `npm run setup:algolia` after upgrading).

Messages carry `objectID`, `userId`, `threadId`, `channel`, `role`, `content`, and `created_at`. A message from a group chat also carries `group_id` (a `filterOnly` facet), `group_name`, and, on a user message, `speaker_name` — the name from the trusted-contacts list, so recall can answer "what did Cementa ask for". Phone numbers, provider message IDs, delivery metadata, tool inputs and results, and the raw `metadata_json` stay in SQLite only; the completion request likewise names a group speaker by name or by a redacted number, never the full one.

Life areas are not indexed, but each group chat owns one: `life_areas.thread_id` points at the group's thread, a unique partial index allows one area per thread, and every todo and memory created in that group is filed under it. Renaming the area queues a rewrite of every todo and memory that carries its `life_area_name` and of every message of the thread, whose `group_name` is the same name.

Secrets and highly sensitive content should not go into a memory at all, and therefore never into an index.

## Ownership enforcement

The model is never trusted to supply a user ID. Every handler binds to `USER_ID`, which is `process.env.DEMO_USER_ID || "devcon-demo"` ([`server/types.ts`](../server/types.ts)).

Every SQLite statement filters on that user alongside the entity ID. `userId` is declared `filterOnly` in the index settings, the checked-in search tool pins `userId:"devcon-demo"`, and `userId` is left out of the retrievable attributes so it never reaches the model. Making this genuinely multi-user means replacing the fixed identity with a server-derived one and moving to secured API keys with record-level filters.

Tool arguments, tool results, and indexed text are all untrusted input. Types and lengths are validated; prompt-like text inside a record is treated as data. Note that **there is no application-level write rate limiting** — the only throttle in the codebase is on failed logins (8 attempts, 15-minute lockout).

## Memory lifecycle

Memories are managed explicitly: search the memory index to discover, read canonical state from SQLite, create only durable and non-sensitive facts, update rather than duplicate, and delete through a confirmed SQLite write that also removes the projection.

Agent Studio's built-in automatic memory is deliberately left off. Running it alongside this lifecycle would mean two stores with different retention and deletion semantics, duplicated retrieval, and no reliable answer to "forget this." This is a choice made in the agent's configuration, not something the server enforces.

The server does put some memories in front of the model on its own. Every turn a person started carries up to twelve as `groupFacts` (in a group) or `ownerFacts` (elsewhere, including the browser chat through `POST /api/agent/context`): the memory search for the message's text, then every fact tagged `preference`, all hydrated from SQLite inside the turn's scope ([`server/memory-context.ts`](../server/memory-context.ts)). This is retrieval, not a second store: the same rows, read the same way a search is, so deleting a memory removes it from here too. Beside them the turn carries the **Soul** that applies, a short editable text on how the assistant talks, stored per owner (`notification_preferences.soul`) and per group (`life_areas.soul`). It is read by id on every turn and never indexed. The owner's turns also carry their **profile**, a short life summary the worker rewrites overnight from their own facts whenever those change; it is derived from the memories rather than a second record, and never reaches a group. Each group chat has a profile of its own on `life_areas.profile`, built the same way from that group's facts and roster and carried only on its turns. Both stop being sent the moment a fact they were written from is removed, until they are rewritten. See [`SMS_AND_EVENTS.md`](SMS_AND_EVENTS.md#group-chats) and [the owner's profile](SMS_AND_EVENTS.md#the-owners-profile).

## Failure behavior

- **Algolia unavailable.** Use the exact SQLite tools and say that fuzzy discovery is limited. UI search falls back to a SQLite scan.
- **SQLite unavailable.** Do not touch Algolia and do not claim success.
- **Ambiguous match.** The prompt instructs the agent to return compact candidates and ask one focused question. This is prompt guidance, not a structured error code.
- **Partial parent/subtask creation.** `POST /api/todos` is transactional, so this cannot half-apply. The agent's `create_todo` runs the parent and its `subtasks` in that same transaction.

Tool errors are returned as `{ success: false, error: "<message>" }` — a plain string, not a structured code. `INDEX_SYNC_PENDING` and `AMBIGUOUS_MATCH` appear in older drafts of these docs but were never implemented; index job state is exposed only as optional display metadata on message tool traces in the History UI.
