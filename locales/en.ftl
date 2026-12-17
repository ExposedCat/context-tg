command-help-description = Show what the bot can do
command-emoji-description = Configure emoji packs
command-settings-description = Change chat and personal settings
command-banish-description = Disable automatic replies in this topic or chat
command-calendar-description = Connect a Google calendar to this chat
command-trips-description = Toggle Housik trips for this chat
command-packs-description = List emoji packs
command-tasks-description = Show recent tasks
command-stop-description = Stop your last task, or reply to stop a thread
command-schedule-description = Show upcoming messages
command-usage-description = Show usage limits

settings-model-usage = Try: /model {$options} DEPLOYMENT_NAME
settings-interval-usage = {$command} N|off — N is a whole number from 1 to {$max}
settings-interval-status-enabled = {$count}
settings-interval-status-disabled = off (last interval: {$count})
settings-current-value = Current value: {$value}

settings-value-null = Default
settings-value-none = None
settings-value-minimal = Minimal
settings-value-low = Low
settings-value-medium = Medium
settings-value-high = High
settings-value-xhigh = X High

settings-kind-debug = Debug

settings-admin-warning-chat = Ask the bot admin or a group admin to change these settings.

settings-model-small = Small
settings-model-big = Big
settings-model-openminded = Open-Minded
settings-model-judge = Judge
settings-model-image = Fallback
settings-model-image_small = Image Small
settings-model-image_big = Image Big
settings-model-stt = Speech-to-Text
settings-model-not-set = (not set)
settings-model-admin-only = Only the bot admin can change models.
settings-model-updated = {$model} now uses {$deployment} in all chats.

settings-error-unknown-configuration = I don't recognize that setting.
settings-error-debug-reasoning-admin-only = Only the bot admin can change debug and reasoning settings.

settings-trolling-description = I'll generate a trolling reply at every configured interval and send it only if the quality check approves.
settings-trolling-disabled = Trolling is off for this chat.
settings-trolling-updated =
    { $count ->
        [one] I'll generate a reply after every message and send it only if the quality check approves.
       *[other] I'll generate a reply every {$count} messages and send it only if the quality check approves.
    }
settings-proactive-description = I'll periodically check whether to send a proactive reply. Each check has a 25% chance of triggering.
settings-proactive-disabled = Proactive replies are off for this chat.
settings-proactive-updated =
    { $count ->
        [one] I'll check for a proactive reply after every message. Each check has a 25% chance of triggering.
       *[other] I'll check for a proactive reply every {$count} messages. Each check has a 25% chance of triggering.
    }

settings-usage-title = Usage for {$date}
settings-usage-line = Credits used: {$used} / {$quota}
settings-usage-usage = /usage · /usage +N · /usage -N · /usage +unlimited · /usage -unlimited
settings-usage-admin-only = Only the bot admin can change usage limits.
settings-usage-prices =
    Request · 1 credit
    Assistant text · 1 credit per {$tokens} tokens (progress + final answer)
    Tool use · 1 credit
    Web search · +1 credit
    Image generation · +5 credits per attempt (retries count)
    Voice transcription · 0.1 credit per voice message
    Resets daily at 00:00 UTC.

configure-button = Configure
configure-finance-mcp = Finance MCP
configure-calendar-mcp = Calendar MCP
trips-unavailable = Housik is currently unavailable. Try again later.
trips-not-linked = Sign in to Housik with Telegram first to manage your trips:
trips-empty = You don't have any Housik trips yet:
trips-own-only = Run /trips to manage your own trips.
trips-not-found = That trip is no longer available in your Housik account.
calendar-help-title = Connect Google Calendar
calendar-help-share-title = 1. Share your calendar
calendar-help-share = Add this address in the calendar's sharing settings and allow “Make changes to events”:
calendar-help-no-account = Ask the bot administrator for the sharing address.
calendar-help-id-title = 2. Copy the Calendar ID
calendar-help-id = Google Calendar → Settings → your calendar → Integrate calendar → Calendar ID
calendar-help-connect-title = 3. Connect this chat
calendar-help-enable = Then enable:
calendar-challenge-title = Verify your calendar
calendar-challenge-calendar = Calendar
calendar-challenge = Create a new event for today ({$day}) in this calendar with this exact title:
calendar-challenge-event = No guests or repetition.
calendar-challenge-expiry = Press Verify within 10 minutes.
calendar-challenge-sync = After saving, give Google a few seconds to sync. If the event isn't found yet, wait briefly and press Verify again. Keep the same event and title.
calendar-challenge-access = This confirms editing access. When Calendar MCP is enabled for this chat, all chat members can use this calendar.
calendar-verify = Verify
calendar-verifying = Checking calendar…
calendar-verification-failed = Not verified yet
calendar-configured = Calendar '{$name}' was set up for this chat
calendar-error = {$error}
calendar-wrong-verification = Only the person who started this setup can verify it. Run /calendar ID for a new setup.
configure-user-settings-own = Open /settings to change your own user settings.
configure-enabled = Enabled
configure-disabled = Disabled
configure-emoji = Emoji
configure-models = Models
configure-trolling = Trolling
configure-proactive = Proactive replies
configure-effort = Effort
configure-global-scope = Applies to all chats.
configure-remove = Remove
configure-no-emoji = No emoji packs.
configure-kind = Kind
configure-deployment = Deployment
configure-model-usage = Use /model Kind Deployment
configure-trolling-description = Every {$count}-th message triggers generation of a trolling reply. It is sent only after the quality check approves.
configure-proactive-description = Each {$count}-th message will get a reply with a 25% chance.
configure-all = Configure all
configure-back = Back

configure-trolling-mode = Trolling mode
trolling-mode-aggressive = Aggressive
trolling-mode-mild = Mild
trolling-mode-clean = Clean

configure-progress = Progress updates
configure-router = Smart replies (automatic relevance and model selection)
configure-voice = Voice message transcription (0.1 credit per voice message)
settings-model-router = Router
banish-confirmation = Automatic replies are banished from this topic or chat. Direct requests still work.

help-message =
    See /settings
    /banish proactive responses in this thread

    See recent /tasks
    /stop your last task, or reply to a message to stop its thread
    See /schedule'd messages
    See your /usage and limits

    Configure chat /calendar
    Configure chat /trips
    Configure /emoji

stop-no-task = You have no running tasks.
stop-no-thread-task = No running task in this thread.
