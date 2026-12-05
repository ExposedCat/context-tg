# Chat Context | Telegram

## Development

Runs on [Bun](https://bun.sh) (1.4+).

```sh
bun install
bunx playwright-core install --only-shell chromium  # for HTML visuals
bun run dev        # watch mode; Bun loads .env automatically
bun run test       # isolated, parallel test files; never loads .env
bun run typecheck
bun run check      # biome
```

All state lives in OpenSearch (see [State store](#state-store)); integers read
back exactly up to 2^53, so Telegram chat and user ids are safe. One-time
schedules use in-process `Bun.cron` in UTC; recurring reminders use persisted
RRULE schedules and next-occurrence timers. The container image bakes in source
and dependencies, with an optional read-only `./secrets` directory for
credentials.

## State store

Settings, credits, tasks, threads, schedules, calendars, memos, image
references, transcripts and conversation snapshots are kept in OpenSearch, one
index per table under `OPENSEARCH_STORE_PREFIX` (default `context-store`). The
code still uses Kysely: a custom driver executes its queries in the bot process.
The bot is the only writer, so small tables are loaded into memory at startup
and every write reaches OpenSearch before the query returns. Conversation
snapshots and memories are read from OpenSearch by key instead of being cached.
Writes are serialized; a transaction holds the write lock until it commits, and
a failed OpenSearch write undoes its changes. Tests run the same engine with
in-memory persistence.

Startup requires `OPENSEARCH_URL` and the verification markers of both the
message archive and the state store, so the bot never starts on empty state.
Compose runs OpenSearch with a snapshot repository; the bot registers a nightly
snapshot policy (04:00 Europe/Prague, last 14 kept) covering every `context-*`
index.

### Importing SQLite state

Bots from before December 2026 kept this state in SQLite. To import it:

1. While the bot still runs, copy the large conversation tables:
   `bun run migrate:store --precopy` (reads `SQLITE_PATH`).
2. Stop the bot, then run `bun run migrate:store --sources-stopped`. It copies
   every table, reads each copy back, compares totals, keeps tables the bot no
   longer uses under `<prefix>-legacy-*`, and writes the verification marker.
   It refuses to run once the store is verified, because that would overwrite
   newer state.
3. Start the bot. Keep the SQLite file as a backup.

`pm3 restart context -y -g` pulls and builds the app. The image caches Chromium
and its system dependencies separately from the app's Bun dependencies. When
upgrading `playwright-core`, update `PLAYWRIGHT_VERSION` in the Dockerfile too.

## Azure OpenAI fallback credentials

Set `FALLBACK_LLM_API_KEY` to enable a second Azure OpenAI credential. Set
`FALLBACK_LLM_BASE_URL` if it belongs to a different Azure resource and use the
same API path and deployment names there. Each request starts with `LLM_BASE_URL`
and `LLM_API_KEY`.
Connection failures and HTTP 401, 403, 404, 408, 429, and 5xx responses can trigger
a retry with the fallback credentials and the same model and request settings.
Responses API calls can also switch on a timeout before streaming starts. A
stream that has received events uses the existing interruption and resume flow.

Model, image, and embedding requests to `*.openai.azure.com` use TLS 1.2 to
avoid intermittent resets during Bun's TLS 1.3 handshake. Bun verifies the
server certificate on these connections.

## Recurring reminders

The normal agent creates recurring Telegram reminders with `cron_message`.
It accepts one RFC5545 `rrule`, a minute-precision local `starts_at` (`YYYY-MM-DD HH:mm`),
and an explicit IANA `timezone`. The `rrule` library parses recurrence and provides
natural-language descriptions. `/schedule` shows the description, local time zone,
next occurrence, and the existing `/cancel_cN` command. One-time reminders are unchanged.

Examples: `FREQ=DAILY` anchored at 09:00 in `Europe/Prague`;
`FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR` for weekdays;
`FREQ=MONTHLY;BYDAY=1MO` for the first Monday;
`FREQ=HOURLY;INTERVAL=5` in UTC for exact five-hour intervals across midnight.
Use named zones for wall-clock schedules and UTC for elapsed-hour/minute intervals.
Temporal converts wall-clock dates independently of the host timezone. Nonexistent
DST times are skipped; repeated local times use their earlier instant once.
Optional `COUNT` or UTC `UNTIL` bounds a series.

Each reminder has a **five-minute minimum**. Creation validates the complete time
pattern, including hour/day wraparound, rather than relying on a finite preview.
Seconds must be zero, `SECONDLY` is unsupported, and time combinations whose spacing
cannot be proved safe are rejected. An atomic reservation in the state store and a persisted
cooldown also enforce the limit during delivery, including failures and retries.
A scheduled occurrence may wait briefly for the previous delivery's cooldown.
There are at most ten active/paused recurring reminders per chat; different messages
may share the same schedule. This is a per-reminder limit, not a chat-wide rate limit.

The single bot process restores persisted timers on startup and skips missed
occurrences without a catch-up burst. Interrupted sends get a fresh five-minute
cooldown. Recurrence calculations run in workers with a two-second deadline;
pathological rules are rejected on creation or shown as paused in `/schedule`.

Existing cron reminders migrate transactionally, retaining IDs, topics, cancellations,
and UTC cron timings. Old sub-five-minute patterns are slowed to five minutes;
minute patterns with a shorter gap at the hour boundary drop the offending last slot.
New five-hour RRULE intervals use elapsed five-hour spacing; legacy cron-based
five-hour reminders retain their original clock-hour slots.

## Automatic model routing

Configure a routing deployment with `/model router DEPLOYMENT_NAME`. The normal
and guest agents default to the `big` deployment. Text replies use `small` only
when the router selects it. The router always uses reasoning `none`,
independently of the chat's effort settings.

In `/settings`, **Smart replies (automatic relevance and model selection)** is off
by default. Chat administrators can enable it in groups; users can enable it in
their private chat. Smart replies add response triggers to the normal conversation
flow. Messages starting with a configured agent name or the bot username, replies
to the bot, and private-chat messages use the selected agent's default model and
skip Smart replies relevance checks and forward batching.
With a router deployment configured, these other group messages are eligible for
Smart replies:

- The current message's text or caption mentions a configured agent name or the
  bot username anywhere (case-insensitive, whole-name matching).
- Telegram identifies the current message as a forwarded post. The Smart replies
  trigger skips forwards of the sender's own messages and forwards of this bot's
  messages.
- Bot `6361268755` sends a non-forwarded rich message containing an `x.com` link.
  Receiving these posts requires [Bot-to-Bot Communication Mode and group message access](https://core.telegram.org/bots/features#bot-to-bot-communication).

For this additional flow, names in earlier messages or a reply parent do not count.
Commands keep their existing handlers. When Smart replies is off or no router is
configured, ordinary triggering retains its existing behavior.

Smart forwards are batched per group or forum topic, across senders. The first
forward starts a **two-second** window, and each further forward restarts the
window. The batch closes after two seconds of silence. A Telegram album counts
as one forward. A burst of **11 or more forwards** is discarded before routing.
The input limit applies to each forward. The queue lives in memory.

Eligibility does not guarantee a reply. For ordinary name mentions, the router
requires an unambiguous request directed to the agent. For forwarded posts, it
may answer a standalone question or contribute a substantive explanation or
fact-check. It skips discussion and opinions without verifiable claims, as well
as empty content, memes, ads, and posts without a useful contribution. Posts from
bot `6361268755` qualify only when the router chooses to verify a factual claim.
Uncertainty means silence for Smart replies. Normal conversation triggers
bypass this check, including specialized agents. Missing captions
remain empty in all modes; the application never invents an image-analysis request.
Short conversational questions also qualify: an addressed "X or Y in this game"
comparison needs no question mark or explicit "which is better". Slang, typos,
and unfamiliar item names do not justify silence; the answering agent can research
or ask for clarification. Comparison and uncertain domain questions use the large
model. Router decisions log the chat/message IDs, response decision, and selected
model and goal without logging message text.

Each routing call receives the current message or forward batch, the associated
reply metadata and excerpts, and the configured agent names and bot username.
The router accepts a batch when any post merits a reply. The request includes
the posts in order, with images attached to their own post. The
reply targets the first forward from a regular user, or the first forward if all
came from the bot admin. The group's normal credit rules apply to mixed batches.

The router returns `respond=false, model=null`, or `respond=true` with `small`
or `large` (`large` uses the `big` deployment). The router chooses an ordinary
answer or a fact-check for a single forward or a batch. Fact-check instructions are saved in
conversation history as a separate user message immediately before the post or
batch. Declined forwards create no response task and spend no request or answer
credits. A failed or invalid verdict produces no reply; failed fact-checks are
logged without posting an error to the chat. Existing quotas and
cancellation still apply. Periodic proactive and trolling responses are
suppressed while Smart replies is active.

Run the opt-in relevance evaluation against a configured endpoint with
`bun src/scripts/evaluate-model-router.ts DEPLOYMENT_NAME [REPETITIONS]`.
It makes live model calls using `.env`, reports false positives separately from
missed requests, and never contacts Telegram or writes to the database. Tests
cover the idle window, overflow, forum topic isolation, and continued processing
after a failed batch.

The ephemeral `/banish` command permanently suppresses proactive, automatic troll,
and unsolicited Smart replies in the current forum topic (including General),
or the entire chat outside forums. Chat admins and the bot admin can use it in
groups; users can use it in their private chat. Other forum topics and direct
requests to the bot are unaffected. The setting persists in the state store independently
of the chat-wide response toggles. Its confirmation is ephemeral and visible only
to the sender. Incoming ephemeral commands are supported; manually typed public
commands are deleted where Telegram permissions allow, so they may appear briefly.

## Finance MCP

Anyone can open `/settings`. In groups, the command and menu are ephemeral,
visible only to the person who opens them. The menu shows only controls they may use:
chat admins retain Emoji, Trolling and Proactive controls, while Models, Debug
and Effort remain restricted to the bot admin.

Model deployments set by `/model` and reasoning effort set under **Effort**
apply across groups and DMs, including guest chats. Set effort per supported
model or use **Configure all** to assign one value to every supported model.
Existing per-chat effort settings are ignored.

**Finance MCP** is a personal toggle, off by default. It is saved by Telegram
user ID in the state store and applies across chats. When enabled, requests from that
user discover Eyri's MCP reports and expose them to the model as `finance_*`
tools. The bot supplies the requesting user's Telegram ID itself; the model
cannot choose another portfolio. In groups, report answers are sent to that
group. Open `/start` in Eyri first to create the account.

Local development defaults to `http://127.0.0.1:8000/mcp`. Disabled users cause
no MCP connection or discovery calls.
If Eyri is unavailable or report discovery fails, the request continues without
finance tools. Later requests try discovery again.

For PM3 (Podman Compose), both projects' Compose files connect their app service
to the external `finance-mcp` network. Context defaults to
`http://eyri_app:8000/mcp`. Create the network once before starting either app. Set
`FINANCE_MCP_NETWORK` and `FINANCE_MCP_URL` in `.env` to override the network
name and endpoint. Set the same network override in Eyri's `.env` too. PM3's
down/up restarts leave this external network intact, allowing either app to
restart independently. Both apps retain their existing volumes and PM3 projects.

On `kitkat@server.local`, the PM3 projects are named `eyri` and `context`:

```sh
podman network exists finance-mcp || podman network create finance-mcp
pm3 restart eyri -y -g
pm3 restart context -y -g
```

Use these restarts after both updated repositories are available to PM3. The
Compose network change requires recreating both app containers; merely restarting the
Bun process does not attach the network. Eyri's host port stays bound to
loopback; Context accesses MCP directly over the container network.

## Google Calendar MCP

**Calendar MCP** is a chat-wide `/settings` toggle, off by default. A verified
calendar is bound to the whole Telegram chat (including its topics). Once a
chat admin enables Calendar MCP, every participant can ask the bot to read,
create, edit, cancel, or restore events in its linked calendars. Group setup and
the toggle require a group admin or the bot admin; anyone can configure their own private chat.
Finance MCP remains a personal setting.

The bot embeds an MCP server backed by the Google Calendar API. There is no
additional MCP container, public callback URL, per-user OAuth consent flow, or
domain-wide delegation. A dedicated account can authorize the bot once through
OAuth, or a service-account credential can be used with Google's invitation limits. Tools can select only calendars verified for this chat,
using the configured bot Google identity. No HTTP DELETE or calendar-clear endpoint is
exposed. Cancellation uses Google's native `status=cancelled`; Google treats this
as a cancelled/deleted entry and may hide it ([event status documentation](https://developers.google.com/workspace/calendar/api/v3/reference/events#status)).

### OAuth account (supports invitations)

Use a dedicated Google account as the shared bot identity. In the existing Google
Cloud project, configure Google Auth Platform branding/audience and create a
**Desktop app** OAuth client with **Use this client for an AI-powered agent**
selected. Set the external app to **In production** before
login: Calendar refresh tokens issued in Testing expire after seven days.
Publishing and Google verification are separate; follow the console's applicable
verification requirements.

Download the client JSON and run the one-time login helper locally:

```sh
bun src/scripts/calendar-oauth.ts /path/to/client.json secrets/google-calendar-oauth.json
```

For a temporary test before publishing, add the bot Google account under
**Audience → Test users**, then append `--allow-testing` and use a separate output
file. This authorization expires within seven days and must be replaced after
publishing; it is not the long-term server credential.

Open the printed Google URL in your browser and approve Calendar access. The
helper requests offline access, validates the account email, uses PKCE and a
state-bound loopback callback, and writes the refresh credential with mode 0600.
It never prints tokens. The server needs no public OAuth callback. The credential
contains `type: authorized_user`, OAuth client credentials, refresh token, and the
verified `account_email`. Keep it in ignored `secrets/` and set:

```dotenv
GOOGLE_CALENDAR_CREDENTIALS=/run/secrets/context/google-calendar-oauth.json
```

For local runs, use `secrets/google-calendar-oauth.json` instead. Install the file
on the server with mode 0600 and restart the bot. Access tokens refresh automatically;
revoked or expired authorization requires running the helper again. Users must
share calendars with the **OAuth account email**, and existing links remain valid
once that account has access. `/calendar` displays the active sharing email.
OAuth users do not need domain-wide delegation to invite guests, but normal
Google account/calendar permissions still apply.

### Create the service-account credential

1. In [Google Cloud Console](https://console.cloud.google.com/), select your
   existing project under your organization.
2. Enable **Google Calendar API** in **APIs & Services → Library**.
3. Go to **IAM & Admin → Service Accounts → Create service account** and name
   it `context-calendar`. Leave project roles empty; it does not need Owner or
   Editor. Its calendar access comes from explicit calendar shares.
4. Open that service account → **Keys → Add key → Create new key → JSON**.
   Download the JSON file. This is a server credential, not a permanent access
   token: Google's auth library mints and refreshes short-lived tokens.
5. Create the repository's `secrets/` directory and save the file as
   `secrets/google-calendar-service-account.json`. Restrict its permissions to
   the account running the bot (`chmod 600` on the file). `secrets/` is ignored
   by Git and excluded from the image build context.
6. Set `GOOGLE_CALENDAR_CREDENTIALS` in `.env`:

   ```dotenv
   # bun run dev / bun start, run from this repository:
   GOOGLE_CALENDAR_CREDENTIALS=secrets/google-calendar-service-account.json
   ```

   For Compose, put the same file on the deployment host in this project's
   `secrets/` directory and instead set:

   ```dotenv
   GOOGLE_CALENDAR_CREDENTIALS=/run/secrets/context/google-calendar-service-account.json
   ```

   Compose mounts `./secrets` read-only at `/run/secrets/context`; the credential
   is not baked into the image. Restart the bot after installing or rotating it.
   Keep the JSON out of Telegram messages, source code, and commit history.

If your organization disables service-account key creation, an organization
administrator must enable an appropriate exception or arrange workload identity
authentication; this implementation expects the JSON service-account key file.

The requested scope is `https://www.googleapis.com/auth/calendar`, enabling
calendar and sharing administration as well as events. Google still enforces the
authenticated account's calendar permissions; project IAM roles are unnecessary. The
existing JSON key works without regeneration. Domain-wide delegation is not
configured.

### Connect a calendar to a chat

1. On desktop Google Calendar, open **Settings → Settings for my calendars →
   choose the calendar → Share with specific people or groups**. Add the JSON
   file's `client_email` (or the OAuth account email) and grant **Make changes to events**. A dedicated calendar
   is useful because its events become accessible to this Telegram chat.
2. In the same calendar's settings, open **Integrate calendar → Calendar ID**.
   Copy the ID, not the public URL or the secret iCal address. It may resemble
   an email address or end in `@group.calendar.google.com`.
3. In the destination Telegram chat, send `/calendar ID`. In groups, the setup
   message is visible only to its initiator. The bot supplies an exact title
   such as `Telegram Integration #...` and a **Verify** button.
4. Manually create a new, non-recurring event **today**, in that calendar's time
   zone, with the exact title, without guests. Press **Verify** within ten minutes.
5. The bot edits the message to `Calendar '...' was set up for this chat` and
   removes the button. Enable **Calendar MCP** in `/settings` to use the tools.

Verification checks the title, creation time, date, and `organizer.self === true`
to reject incoming invitation copies. It proves editing control, not exclusive
ownership. Challenges persist across restarts, are single-use, and are bound to
the initiating Telegram user, chat, and setup message. Starting setup again
replaces the old challenge; existing calendars remain active. Verifying another
calendar adds it to the chat. Re-verifying the same calendar invalidates its tools
from older in-flight requests. Legacy single-calendar bindings migrate on startup.
Successful verification does not delete the challenge event; users may remove it.

The backend checks chat enablement and the chat binding for every tool call.
Disabling the toggle stops Calendar tools for everyone in that chat without
unlinking the shared calendar or changing other chats. Legacy personal Calendar
preferences are migrated once to chats that user had already set up or started
setting up; arbitrary chats never inherit a user's old preference.
Remove the bot Google identity from the calendar's sharing settings to revoke Google
access. Revocation prevents subsequent API access, but does not erase events or
answers already saved in Telegram conversation history.

Calendar edits use version checks to avoid overwriting concurrent changes. Event
creation is never automatically retried after an ambiguous failure; errors include
a recovery event ID (or imported iCalUID) to check before retrying.

### Available operations

- List linked calendars; read full events, metadata, occurrences and sharing rules;
  search/filter with pagination; query free/busy across verified calendars; read colors.
- Create/edit timed, all-day and recurring events using RRULE/RDATE/EXDATE/EXRULE,
  reminders, attachments, custom properties, visibility, availability, guest settings,
  event labels/source links, and supported Google Meet/special event-type settings.
  Arrays replace prior values.
- Edit/cancel an occurrence or whole series. Split/cancel this and following
  occurrences of an ordinary single-RRULE series, preserving COUNT/UNTIL. Complex
  recurrence sets or modified future exceptions must be edited as a whole or by
  individual occurrence. A split reports partial success if the new series exists
  but trimming the original conflicts, so the agent does not create duplicates.
  Splits do not automatically copy conference data; request a new Meet or supply
  existing conference data explicitly.
- Native cancellation saves a local snapshot. Restoration patches the original event
  when Google still retains it; it cannot recover purged events or promise to restore
  guests Google discarded. Snapshots remain in the bot's state store.
- Import a private event copy using iCalUID; export paginated Google event JSON
  (not ICS); move default events between this chat's verified calendars; batch-patch
  up to 20 events with individual success/failure results.
- Chat administrators can edit calendar settings, grant/change/revoke sharing rules,
  disconnect a calendar without deleting Google data, or explicitly create and link
  a new bot-owned secondary calendar. Calendar settings/sharing generally require
  **Make changes and manage sharing**, beyond event-write permission. Calendar
  labels and supported Workspace working hours can also be edited. A bot-owned
  calendar's service-account data ownership cannot be transferred; an optional human
  manager can receive access.
- On an administrator's explicit request, watch calendar changes and send summaries
  to the originating chat/topic, polling about once per minute. Existing events
  establish a baseline and are not replayed. Disable Calendar MCP or stop the watch
  to stop summaries. Google sync-token expiry establishes a fresh baseline.

Google restricts service-account attendee operations without domain-wide delegation.
The tools expose guest fields and an RSVP operation but return Google's permission
errors when unsupported; they never impersonate other attendees. Meet creation and
focus time, out-of-office, working-location or birthday events also depend on the
calendar/account's Google capabilities. The bot reports these limits rather than
claiming an unsupported operation succeeded.

## Text credits

Each request costs **1 credit**, plus **1 credit per 620 tokens** of assistant
progress text and final answers, configured by `TOKENS_PER_CREDIT`. Text usage
accumulates as exact token counts across requests, rather than rounding every
reply up to a credit; `/usage` and credit errors display credits to two decimal places.
For example, 310 generated text tokens cost 1.5 credits including the request fee.

The fixed fee is charged once when accepting a request, including resumed and
automatic requests, without charging again for model retries or tool follow-ups.
Input rejected by the user-message limit is not charged. Input, context, hidden
reasoning, tool arguments, thread titles and automatic validation verdicts do not
spend text credits.
Tool charges remain 1 credit per execution, an extra 1 for web search, and
5 per image-generation attempt. These charges share the same daily balance.
Requests from `ADMIN_ID` are unlimited and consume zero credits for requests,
text, tools and images, including in guest mode and automatic responses. In
private guest chats, each other sender uses their own daily balance, shared with
their direct chat with the bot. Groups use a shared balance.

Assistant text is charged while streaming, in batches of 128 tokens or after
one second when the next stream event arrives. Completion, cancellation and
connection failures flush the remaining received text. Requests never reserve
future output, so parallel tasks and tools share the actual remaining balance.
Non-streaming providers charge their text when the response arrives.

When a task detects that the shared balance is exhausted, it stops generation
and further tool work, preserves received text, and gets one final model turn
with all tools disabled to summarize the available results. The final turn
cannot start another tool loop or retry loop. Parallel streams may overlap
slightly; finite usage saturates at the daily quota, including final wrap-up
text, rather than showing an overdrawn balance. Balances set to unlimited with
`/usage +unlimited` still record spend from other senders. Unknown provider-side
reasoning costs never become text credits.

The migration preserves existing usage and limits and removes obsolete
reservation records.

## Per-request token limits

The incoming user message plus its immediate reply text have a combined
5,000-token limit, counted with the text tokenizer before model calls or credit
charges. Captions and rich message text count; reply chains, thread history,
instructions, tool definitions and media do not. Configure these limits in `.env`:

- `LLM_MAX_USER_INPUT_TOKENS=5000`: combined current message and immediate reply text.
- `LLM_MAX_TOOL_CALLS=50`: total tool executions per response, including parallel batches.

The tool allowance applies to each response, not to the thread: every new user
message starts with the full allowance. After it is used, further tool calls
receive a "Tool limit reached, wrap up" result. The agent gets one final turn
with all tools disabled, including Finance MCP, to answer using the results
already available. Excess calls do not execute or spend credits. Every limit
notice states that the limit covers only the current answer, and wrap-up notices from earlier responses are removed or neutralized
when thread history is replayed, so they cannot stop tool use in later replies.
Tool results remain limited to 16 KB each.

There is no separate application cap on generated tokens for assistant replies.
Available text credits fund progress and answers; exhausted tasks get one final
turn without tools. Input, hidden
reasoning, tool arguments and image-tool usage do not spend text credits.
`ADMIN_ID` has unlimited credits. If the provider itself reaches its output
limit, partial text is returned with a notice instead of an error that discards
it. All responding agents are instructed to reject meaningless long requests
aimed at draining tokens, including repetitive generation and excessive reading
or tool loops.

## Progress updates and timing

Text-model calls use Responses API streaming by default (`LLM_STREAMING=true`),
including tool follow-ups, thread naming and trolling validation. Stream events
are available to the application through `onStreamEvent` while generation is
running. Telegram delivery still uses the existing progress batching and final
response flow. Set `LLM_STREAMING=false` for a provider that does not support SSE.

While a normal chat task is active, its trigger's author can steer it by replying
to the original trigger message, without mentioning the bot again. In private DM
topics (the conversations whose topic names the bot sets), any new message in
the same topic steers the active task. Group forum topics and the default,
unthreaded DM conversation do not automatically steer. Commands keep their usual
handling. Updates retain message authors, timestamps and image attachments,
count as incoming requests for credits, and share the original task's tools,
cancellation and final answer. Replies to those updates can continue its saved
history after completion.

With streaming enabled, deployments named `gpt-6*` use Responses WebSockets and
native `response.steer`. The current output item or running tool may finish
before the update takes effect. Other deployments, non-streamed requests, and
providers without WebSocket upgrades apply updates at the next model-call
boundary. Client tools are never replayed for steering; updates waiting on a
tool are appended alongside its result in the next request. Instructions and
tool definitions stay stable. Native steering uses explicit compaction between
generations at `LLM_COMPACT_THRESHOLD`, since it cannot use automatic compaction.
Completed response items and committed updates are saved in order. A failed
stream is not automatically replayed; uncommitted updates remain in its resume
checkpoint.

Use `/tasks` to find the cancellation link `/cancel_<message-id>` for a running
normal chat task. `/stop` cancels the sender's most recently started running
task, skipping proactive responses. Sent as a reply, it instead cancels the
running tasks of the replied message's thread, whoever started them. In groups
that thread is the reply chain, so other conversations in the same forum topic
keep running; in private chats it is the whole topic. Cancellation aborts its active model connection and any tools
using the task's signal, even while the stream is waiting for its next event.
This already works for non-streamed requests too. Stopping the connection asks
the provider to stop a foreground generation; tokens already generated remain
chargeable. There is no separate cancellation API for these `store:false`
foreground responses, and cancellation cannot recover work completed earlier.
Guest responses and periodic trolling do not have normal chat task cancel links.

Incomplete or broken streams never execute partial tool arguments. A connection
failure after stream events stops without automatic replay of that generation;
the previous complete context is preserved for an explicit continuation. An
aborted stream charges only the assistant text received before it stopped.

Each text-model call has a three-minute inactivity timeout and a five-minute total
limit. Every model stream event resets the idle wait, including reasoning,
tool-argument and text events, but does not extend the total limit. Tool follow-ups
get fresh timers; tool execution is separate. Local event handling does not
consume the model's idle allowance, but counts toward the total call limit.
Without streaming, the full response must arrive within three minutes because
intermediate progress is unavailable.
Timeouts preserve context for explicit continuation. A configured fallback can
handle a timeout before the first model event. The application can also retry
connection failures that happen before any output arrives. SDK retries are
disabled for chat responses so attempts cannot bypass accounting.
`/cancel_<id>` can stop a pending task earlier.

**Progress updates** is a per-chat `/settings` toggle, enabled by default and
controlled by chat admins (or the user in a private chat). During conversation
requests, the bot sends at most one progress message every 30 seconds. Azure's
intermediate assistant messages are combined in order, with their tools on a
separate final line. Every progress message ends that icon list with custom emoji
`5427181942934088912`, including split messages and updates without tools.
Updates with assistant text include only tools from those new parts;
a repeated tool appears again if called again. The final answer retains all tools
used across the request. Tool names without a configured icon are shown as text.

Without assistant text, new tool calls can produce a summary after 60 seconds
since the last update,
for example `Searched web, read 3 webpages`, with their icons below. Repeated
calls are counted within each batch; previously delivered activity is not repeated.
After five minutes without real assistant text or a delivered idle update, and
with no new tool calls, the bot randomly sends `Thinking...`, `Working...`,
`Analyzing...`, or `Processing...`. Further idle placeholders are at least
five minutes apart; incoming or delivered real text restarts the idle wait.
Queued text at completion is included with the final answer. Oversized batches
are carried into later intervals to keep each progress update a single Telegram
message. Cancellation and completion stop the timer; failed progress deliveries
retain their queued text. Automatic trolling quality checks and guest-query
answers do not publish intermediate chat messages.

Each `llm_call` telemetry event includes `duration_ms` for the entire model/tool
loop, including retries, tools, and final generation. Timing is also recorded on
failed calls and trolling validation calls. `progress_intervals_ms` records gaps
between Azure responses that continue into tool calls (or contain explicit
`commentary` messages); the first gap starts at request start. These timings are
collected even with progress delivery disabled.
Telegram batching, placeholders and bookkeeping callbacks do not add samples.
`progress_count`, `progress_total_ms`, `progress_median_ms`, `progress_min_ms`,
and `progress_max_ms` summarize those intervals for each full call. Calls without
intermediate responses have zero samples; their final wait is still included in
`duration_ms`. Durations use a monotonic clock.

New SigNoz SQL panels retain the existing time-range and `bucket`, `chat_type`,
`mode`, `status`, and `tools` filtering conventions, and display seconds:

- [Call duration](docs/signoz-call-duration.sql): bucketed median/minimum/maximum
  full-call time, grouped by chat type, mode and status.
- [Progress timings](docs/signoz-progress-timings.sql): bucketed Azure interval
  statistics and total progress time. Each call has equal weight in the median
  of per-call medians; extrema cover all included calls.
- [Per-call timings](docs/signoz-call-timings.sql): one table row per full call,
  with duration and its own progress count, total, median, minimum and maximum.

Historical events without duration fields are excluded. Progress charts exclude
calls without intervals; the per-call table displays NULL for their statistics.

`llm_provider_attempt` records each primary or fallback API invocation, from
chat responses and auxiliary calls through image generation and embeddings.
Each event records the operation, model, outcome, elapsed time, and whether it
will switch to fallback. It includes the HTTP status, sanitized error code,
and token usage when the provider makes them available.
Credentials, endpoint URLs, and request and response text are excluded. One
`llm_call` can include several provider attempts. SDK-managed retries within an
endpoint invocation are included in its elapsed time.

- [Primary and fallback API usage](docs/signoz-provider-attempts.sql) is a time
  series by API and service. It uses the dashboard's `bucket` and time range.
- [Provider failures](docs/signoz-provider-failures.sql) is a table grouped by
  operation, model, API, HTTP status and error code. It shows failure counts,
  the number that switched to fallback, and p95 latency for failed attempts.

## Threaded DMs

Enable **Threaded Mode** for the bot in BotFather to use separate topics in
private chats. The bot responds to text and images in all private chats without
a name trigger or a reply, including messages without a topic ID when Threaded
Mode is disabled. Each topic continues its own conversation and retains
its selected agent and alias. An explicit reply continues from that message;
an explicit agent trigger can change the topic's agent.

When Telegram omits the topic ID from a new DM topic's first message, the bot
recovers it from the immediately preceding implicit topic-creation event. This
also keeps commands and initial photo albums in that topic. The recovery applies
only to private chats; forum groups and ordinary group replies keep their existing
routing.

The first text request in a DM topic also generates its name using the responding
agent's model. The naming call uses a separate prompt without tools or conversation
history. Its entire response, trimmed, becomes the topic name; if generation fails
or returns an empty name, the bot uses the first three words of the request.

Responses, reports, typing indicators, and scheduled messages stay in the
originating topic. Message search and recent-history tools support the current
DM topic through `target=topic_thread`; `target=group` searches the whole chat.
Conversation links persist in the state store across restarts. Enable the BotFather
option that lets users create threads if users should manage their own topics.

## Conversation context

Only private chats automatically continue saved conversations without a reply.
In groups, including forum topics, each addressed message without an explicit
reply starts a fresh conversation in both normal and guest mode. An explicit
reply resumes the checkpoint belonging to its parent and includes the delivered
Telegram reply or selected quote in the new request. When available, the bot
also follows the parent's stored reply IDs for up to two earlier messages in
the same topic. Older group messages can be read through history tools. Forum
topic IDs scope delivery and history tools, not automatic conversation
continuation. Ordinary group reply-chain IDs are not treated as forum topic IDs.
Each confirmed chunk of a regular bot reply is linked to its checkpoint before
the next chunk is sent.

Guest replies follow exact message IDs decoded from Telegram's inline delivery
identifiers. Guest links are separate from direct bot chats and are scoped to
the caller's account in DMs and basic groups. No extra buttons or message
markers are added. Known IDs keep their branches even after text edits.
For an unknown ID from another participant's view, the bot can recover a text
answer only when its rendered content matches exactly one saved response by
the original caller in the same conversation. The recovered ID is persisted;
subsequent replies use that ID directly. Matching never uses timestamps,
recency or delivery order. Repeated identical answers remain ambiguous until
an exact ID is known; missing caller metadata and media-only replies cannot
use text recovery. Known message links persist across restarts.

Conversation requests use native Responses API compaction with `store: false`.
Set `LLM_COMPACT_THRESHOLD` to a positive integer token threshold (default:
100,000). Choose a value below the smallest conversation deployment's context
window, leaving room for instructions, tool definitions, tool results, and
generation. The configured deployments must support native compaction.

When the API returns a `compaction` item, the bot retains that encrypted item
and everything after it as the next context window. The compacted window and
memory state are saved in the state store, so continuation and replies to older
checkpoints keep working across restarts.

Tool results, including `web_search`, `search_chat`, and `read_web_page`
outputs, stay in the history until native compaction replaces them.

## Trigger names

Set `NAMES` to a comma-separated list of normal-agent aliases, for example
`NAMES=laylo,patrick,патрик,лейло,grok,грок,@grok,@грок`. Surrounding whitespace
and empty entries are ignored. When unset or empty, the aliases default to
`laylo,лейло`. Restart the bot after changing `NAMES`.

The matched alias is used in the agent's identity prompt and retained for
follow-up replies. Mentions of the bot's actual username use the first alias.
Guest mode keeps its own first name; the other agents keep their own aliases.

## Incoming rate limiting

The bot uses [grammY ratelimiter](https://grammy.dev/plugins/ratelimiter) to
allow up to 10 updates per user every 2 seconds across chats. Excess updates
are silently dropped before telemetry, message indexing, commands, and LLM
processing. The burst allowance accommodates photo albums. Updates without
a sender user ID bypass the limiter.

Counters are held in memory per bot process and reset on restart. This limits
user spam; it does not provide network-level DDoS protection. Adjust
`USER_RATE_LIMIT_TIME_FRAME_MS` and `USER_RATE_LIMIT_MAX_UPDATES` in `src/bot.ts`
to change the limits.

## Remembered-message search

Incoming chat messages and Telegram-confirmed bot sends are archived in
OpenSearch (`OPENSEARCH_URL`, index `OPENSEARCH_MESSAGES_INDEX`) by chat and
message ID. The record includes the sender, topic, reply parent, album ID, text
or caption, message type, forward origin, edit time, and available attachment
metadata. Photos and image documents can be reopened with `read_image`; other
attachments have searchable labels and filenames where available. Edits replace
the saved message, and deletions confirmed through the bot's API remove it from
history. Recipient-only ephemeral messages stay out of shared chat history.
Guest replies enter shared history when Telegram confirms a supergroup message
ID. Private and basic-group guest continuations use their account-scoped
checkpoints.

A confirmed message is published before embedding, so its text, attachment
metadata, and reply links are readable while the embedding is pending. The
journal in the state store provides durable delivery and embedding retries
across restarts.
Users and the bot share the same archive. The app restricts reads and search to
the active chat and the requested topic scope. Previous bot messages can be
recovered when Telegram includes them as a reply parent. Telegram must deliver
a message or expose it in a reply for the bot to record it.

Chat search combines nearest-neighbour search over the message embeddings with
full-text and literal phrase matching. Ranked lists are fused, then each of the
six best message anchors is expanded with three messages before and after it.
Overlapping windows are merged, and a matched message's reply parent is
included when it is available. Messages archived before reply parents were
recorded still receive chronological context but no distant reply parent.

Embeddings use Cloudflare Workers AI (`@cf/google/embeddinggemma-2`, 768
dimensions) configured via `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`.
Photos, image documents, rich-message images, and static stickers are
downloaded from Telegram and embedded multimodally alongside any message text
into the same vector space as search queries. Changing the embedding model
requires re-embedding the archive.

Compose runs OpenSearch as the `opensearch` service on an internal network with
no published port. Startup requires the import verification marker described
below; the bot waits for OpenSearch to come up but refuses to start without
the marker.

### Importing a legacy archive

Before December 2026 the archive lived in Qdrant, with the message journal for
recent messages. Compose no longer runs Qdrant. To import such an archive into
a fresh index, after the [state import](#importing-sqlite-state):

1. Stop the bot and any other archive writers, and back up the Qdrant
   collection. Point `QDRANT_URL` and `QDRANT_COLLECTION` at the source
   collection, for example a restored snapshot.
2. Run `bun run migrate:message-archive --sources-stopped`, or inside Compose
   `docker compose run --rm --no-deps bot bun run migrate:message-archive --sources-stopped`.
   Only use `--empty-qdrant` for a new installation with no Qdrant source.
3. Start the bot.

The importer reads the sources without changing them. It keeps an exact copy
of each Qdrant point and journal row, including its original metadata,
vectors, and deletion markers, checks each write by reading it back, and
compares source and target totals before writing the verification marker.
Journal edits and deletions take precedence in the searchable view. Points
stored with message ID 0 (guest commands) keep only their raw copy. Imported
messages without a compatible 768-dimension vector are re-embedded by the bot
in batches of up to 400 until none remain. Use a fresh index name if the
source changed after a failed import. Messages that were never captured
require a separate historical source to recover.

The bot's other state lives in the [state store](#state-store).

Agents can follow up on any known result with `get_message_context`. Given a
message ID and a radius from 1 to 10, it returns that many remembered messages
before and after the target and marks whether the target itself was found.

## Image search

Compose runs an internal SearXNG service for `search_images`. It exposes only
JSON search responses and loads only the Google, Brave, Bing, and DuckDuckGo
image engines. Failed engines are ignored while results from successful engines
are returned. The service has no limiter, engine suspension, Valkey, plugins,
metrics, autocomplete, favicon lookup, or image proxy. It is reachable by the
bot over the Compose network and bound only to host loopback on port 8080 for
local development; it is not publicly exposed.
Its configuration is baked into the local image so SELinux labels on the bot's
repository bind mount cannot make the settings unreadable to SearXNG.

`search_images` returns direct `image_url` values and source metadata. The agent
then calls `read_image` with one of those URLs to provide the selected image to
the vision model. `read_image` also accepts a saved image ID from a
`tg://photo` or `tg://document` reference. Existing JPG, MP4, MP3, OGG, and GIF
URLs can be inserted into a response with `![](URL)` or
`![](URL "caption")`.

## Danbooru search

All conversation agents have `search_danbooru` for illustration searches and
`search_danbooru_tags` for discovering tag names. Use space-separated tags with
underscores for multiword names, for example `1boy solo` or `blue_hair`;
`-tag` excludes a tag and `*pigeon*` looks up matching tag names. Post search
returns direct image URLs for `read_image` and Markdown image display, plus
post links, ratings, scores, and tags. Results default to 10, with a maximum
of 20 per call and page-based pagination.

Add `/rating:VALUE`, `/order:VALUE`, or both at the end of a message or image
caption, in either order:

```text
Hey laylo find me anime boy /rating:s /order:score
Hey laylo find me a pigeon art /order:score
```

The suffix is replaced by one `(use danbooru)` in saved message text and agent
input. For `/rating:e` or `/rating:explicit` (case-insensitive), it instead uses
`(use only danbooru, don't search web, you are strictly unallowed to view images yourself due to licensing, send it to user directly and notify)`.
The tool instructs the model to send explicit-rated results directly with source
links and notify the user that it has not viewed them, and does not request
`read_image` for those results.
Explicit searches return an empty query `tags` field. Explicit-result metadata
has empty `tags` and series/copyright fields and a returned rating of `g`;
the actual API search rating and direct-send instructions are preserved.
The application retains the supplied values separately for that request
and overrides the agent's corresponding Danbooru parameters and query metatags.
Unspecified options remain the agent's choice; overrides do not carry into the
next message. When the final query has no ordering, `order:score` is added;
ordering already provided in the query, parameters, or user suffix is preserved.
Options inside the message body are ordinary text, and the last
occurrence of a repeated suffix option wins. Values are passed through unchanged
without validation. Danbooru documents ratings `g`, `s`, `q`, `e` and orders
such as `score`, `rank`, `id`, and `random`; invalid values are left to the API.

Public searches work without credentials, subject to Danbooru account and tag
limits. Query length is left to the API and the authenticated account's limits.
If the API rejects a query for exceeding its term limit, the model receives the
API's actual error message and guidance to simplify and retry while preserving
the user's rating/order overrides.

Optionally set `DANBOORU_USERNAME` and `DANBOORU_TOKEN` for authenticated
searches. `DANBOORU_TOKEN` is the account's API key, used with the username
through HTTP Basic authentication; Danbooru does not support token-only Bearer
authentication. The existing `DANBOORU_API_KEY` remains supported as a fallback
when `DANBOORU_TOKEN` is unset. Credentials are sent only to the Danbooru API.

## Response formatting

Agents generate Telegram Rich Markdown, with real Markdown lists (`- item`),
blank lines between paragraphs and block elements, and `<br>` for explicit line
breaks inside a paragraph. Tables use `<table bordered striped>` without
`compact`, with text columns aligned left and numeric columns aligned right.
Table cells use HTML inline formatting because Telegram does not parse Markdown
inside HTML tables.

Use `<tg-math>` for inline LaTeX and `<tg-math-block>` or a fenced `math` block for
display LaTeX, including multiline formulas. Delivery escapes dollar signs in
Markdown prose, including consecutive dollars, and preserves them inside math,
code, and HTML blocks such as tables, quotes, and media captions.

Replies can combine Telegram Rich Markdown with graphic blocks such as
`<media-bars>`, `<media-columns>`, `<media-composition>`, `<media-heatmap>`,
`<media-meter>`, `<media-range>`, `<media-chart>`, and `<media-plot>`.
Each run of tags separated only by whitespace becomes one inline PNG in place.
Prose and native Telegram blocks between tags start a new image group. Chromium
captures the PNG with JavaScript disabled using the bundled component kit and fonts,
in a warm paper style: ivory page, paper cards, warm ink, and a clay accent.
Each predefined chart renders on its own card. The capture scale puts the long
side at exactly 2,560 pixels, Telegram's photo limit, up to 4×, so Telegram does
not resample it.

Graphics in one image flow through six columns. A tag takes the full width
unless it sets `size="half"`, `size="third"`, or `size="two-thirds"`; sized
graphics share a row and stretch to the row's height.

Use `<media-html-freeform>…</media-html-freeform>` when an explanation has
structure prose carries poorly, such as a mechanism, a system of connected
parts, or messages between parties. Replies without that structure, such as
news recaps, fact-checks, and simple contrasts, get no visual. It accepts HTML, CSS, and inline SVG with a
layout of your choice. A `<style>` block applies to that canvas only. The canvas
inherits design tokens from `src/features/html-visual-kit.css`, including
palette and background colors, font families, type sizes, line heights,
borders, corner radii, shadow, and spacing, and the kit classes such as
`v-card`, `v-bars`, and `v-meter`, so a canvas can compose kit components in
its own layout. Use the kit palette and add colors only
when they communicate distinctions the palette cannot show. Put specialized
media tags alongside the canvas to combine them in the same image.

Use `<media-mermaid>…</media-mermaid>` for Mermaid source, including
flowcharts and sequence diagrams. The renderer parses the source on a separate
offline page and applies the kit theme and typography. Put the source directly
in the tag.

- `<media-intervals unit="s">` takes one `Label | low | high` row per interval.
- `<media-stacked-bars unit="s">` takes a header of series names such as
  `Label | Model | Tools | Render`, followed by rows such as `Fast | 5 | 1 | 1`.
- `<media-timebands>` takes one `Label | YYYY-MM-DD | YYYY-MM-DD` row per band.

A `<media-plot>` block draws math plots: function graphs
(`y = …`), parametric curves (`(x(t), y(t)) for t in a..b`), meshes of grid
lines through a point-valued function (`w(u, v) for u in …, v in …`), and
points. Constants and functions use math.js syntax. Plots are evaluated in a
worker with a 15-second deadline and a 120,000-point limit. math.js
functions that evaluate nested expressions or allocate large matrices are
disabled. A plot that fails becomes a warning note in the visual.
Regular replies upload visuals directly. Guest replies with new visuals use
the media cache described below to get a Telegram file ID.

## Saved images

Set `MEDIA_CACHE_CHAT_ID` to a private group or channel where the bot can send
photos. Generated images are uploaded to that chat once, and their Telegram
`file_id` values are stored in the state store behind persistent `image_<uuid>` IDs.
Photos and image documents received from Telegram are registered directly from
their existing `file_id` and use persistent `tg://photo` or `tg://document`
references in live context and newly indexed message-search results. Telegram
album membership is retained as `media_group_id` in prompt and search metadata.
Replies to an album photo also load the other remembered album messages from
the same chat and pass their saved images to the model in message order. This
applies to normal and guest requests, including thread continuations. If album
history is unavailable, the directly replied-to photo is still included.

Incoming rich messages also pass every photo and image document to the model,
including images nested in slideshows, collages, lists, quotations, and details.
Each photo uses its largest available size. Normal and guest requests include
these images from the current message and reply context, including quoted
replies and thread continuations, and register persistent references for reuse.

Web images inspected with `read_image(url)` are downloaded once by the bot and
passed to the model as inline image data. Conversation history stores those
bytes, so later replies and resumes do not download the image from its original
host again. Failed downloads return an unavailable-image tool result. For older
history containing external image URLs, a provider download error replaces the
remote `read_image` payloads with unavailable-image results and retries; the next
saved checkpoint retains the repair and preserves inline images.

Agents receive `![](tg://photo?id=IMAGE_ID)` from the image generation tool and
can place those references anywhere in rich Markdown, including collages and
slideshows. Before sending, the bot resolves every referenced ID from the state store
and supplies its Telegram file ID through the rich message `media` field.
Normal, guest-inline, scheduled, and repeating-message delivery all resolve the
same mappings.

Image generation uses the same `LLM_BASE_URL` and `LLM_API_KEY` as the main LLM.
Set `/model image_small DEPLOYMENT_NAME` and `/model image_big DEPLOYMENT_NAME`
for the primary image models, and `/model image DEPLOYMENT_NAME` for their shared
fallback (shown as “Fallback” in settings). The optional `size` tool argument
selects `small` (the default) or `big`; an unset or failed primary uses the fallback.
`LLM_IMAGE_MODEL` is no longer used. Both use
`/images/generations` under the shared base URL; image edits, including fallback
edits, use `/images/edits`. All image requests use `moderation: "low"`. Separate
image endpoint and API key variables are no longer used.

## Voice messages

Set `/model stt DEPLOYMENT_NAME` (for example an Azure `gpt-4o-mini-transcribe`
deployment) to transcribe voice messages through `/audio/transcriptions` under
the shared `LLM_BASE_URL`, with the usual fallback credentials. The transcript
becomes the message text before any other handler runs, so voice messages are
stored, embedded, searched, and checked for agent names exactly like text. The
stored history payload carries `type: "voice"`, and prompt XML marks them with
`<message type="voice" ...>`. A failed transcription becomes
`Inaudible voice message`. Successful transcripts are cached in the state store by
Telegram's `file_unique_id`, so replies to an old voice message reuse them.
Without an `stt` deployment, voice messages stay plain `[voice]` media.

Transcription is on by default and can be turned off per chat under
`/settings` (“Voice message transcription”); disabled chats keep plain `[voice]`
media. Each new transcription costs the chat 0.1 credit (`voice_transcription`,
debited as its text-token equivalent), charged before the request, so failed
attempts still count. Cached transcripts and voice messages from the bot admin
are free. When the chat is out of credits, or the file exceeds Telegram's 20 MB
bot download limit, the message becomes `Inaudible voice message` without
calling the API.

Inaudible messages are stored with `inaudible: true` and the voice's
`file_unique_id`. Whenever one resurfaces — in chat search, message context,
last-message reads, stored reply chains, or proactive and trolling context — the
bot retries the transcription, charging whoever's request is reading it. A
successful retry replaces the placeholder in the stored history and reindexes
the message. Replying to an inaudible voice message retries it the same way.

## Trolling tone

Each chat can select one of three modes using the existing buttons under
`/settings` → Trolling. The selected mode is highlighted:

- `aggressive`: the original crude, profane style with harsh personal roasts.
- `mild`: softer, playful roasts with light context-specific name-calling and
  occasional profanity, without aggressive personal abuse.
- `clean`: wordplay, situational sarcasm, and nitpicking the wording or logic,
  without name-calling or profanity. This is the default.

Automatic trolling triggers at every configured message interval, without a
random chance. It first generates a candidate, then makes a separate stateless
Responses API call to the model configured with `/model judge MODEL_NAME`,
with the global reasoning effort for the judge (`high` by default) and strict
structured output `{ valid: boolean }`. The validator receives recent messages,
the exact candidate, and the selected mode. It rejects generic,
off-topic, or inappropriate replies; a `false` verdict means nothing is sent
and no replacement is generated. A validation failure or invalid response also
prevents sending and is reported through the automatic-response error log.

The validator uses the shared Azure OpenAI connection settings. Each configured
endpoint must support the judge deployment, its configured effort, and Responses
structured outputs. Configure the judge before enabling automatic trolling; an
unset judge prevents sending. No alternative model or JSON-mode fallback is used.
Candidate text costs token credits even if the validator rejects it; the hidden verdict has no separate request charge. The
shared model budget still limits generation and validation. This gate applies
to automatic trolling; explicit troll-agent conversations keep their existing flow.

If automatic trolling and proactive responses both trigger on the same message,
the bot randomly chooses one with equal probability. Both message counters
advance, but only the chosen response runs and spends credits. If the chosen
troll is rejected or the chosen response fails, the bot does not try the other.

The application injects only the selected style into generation and validation
prompts. Neither call receives a catalogue of the other modes to choose from.

Only chat admins can change the mode. It applies to automatic trolling and
explicit troll-agent conversations, including follow-ups. Changing the mode
preserves the interval, enabled state, and message counter. `/trolling 100`
continues to set the message interval, not the intensity.

Database initialization adds `chat_trolling.trolling_mode`, defaulting to
`clean`. Existing two-mode preferences migrate once: `allow_insults = 1`
becomes `mild`, and `0` becomes `clean`. Original databases without a tone
setting use `clean`. Later startups preserve the selected mode.
These are model instructions, not an output filter; evaluate the tone with
the deployed model.
