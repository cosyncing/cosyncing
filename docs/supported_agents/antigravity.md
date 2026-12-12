# Antigravity (experimental)

cosyncing reads the Antigravity CLI's (`agy`) own on-disk conversation store —
there is no server to connect to and nothing to install beyond the CLI itself.
Conversations are discovered from the CLI's application data and cockpit cache
and replayed read-only; driving happens through a broker-owned `agy` child
process. It was verified against Antigravity CLI 1.1.22; Drive modes, the
model list and the Drive stream were verified again on CLI 1.5.16 and 1.5.18,
and Drive through the CLI's ACP server (`agy acp`) on CLI 1.5.27.
The CLI updates itself silently, so the floor is the last verified store and
wire shape rather than a pinned binary.

The adapter is registered for every broker. Clients built before the contract
revision that added tolerant agent decoding are not shown it — one row they
cannot decode would cost them their whole agent list.

## Current behavior

- Every conversation in the CLI's store is discovered and observable
  read-only, whoever started it.
- `?mode=resume` drives a session through a broker-owned `agy` child that
  starts on the first prompt rather than on attach, so opening a session never
  spawns anything by itself. On CLI 1.5.27 and later that child is the CLI's
  ACP server, `agy acp`; on older versions, or when the version cannot be read,
  it is the CLI's stream-json mode. The rest of this list applies to both
  unless it names a version.
- A prompt sent while a turn runs waits for that turn and then goes out on its
  own, so each prompt gets its own result.
- Two clients can share one Drive: the second is offered the join, receives
  the same connection, and sees prompts the transcript has not recorded yet.
- A write from a terminal releases the session — the Drive demotes itself to
  observing and says so.
- New sessions can be created from the app with directory and model choice.
  On CLI 1.5.27 and later the CLI creates the conversation when you create
  it, so it is in the CLI's store at once, even if you never send it a prompt;
  on older versions it is created by the first prompt. Either way the app's
  roster row stands in until the first prompt is recorded.
- On CLI 1.5.27 and later:
  - Images and files can be attached. Files are staged in the session's
    workspace inbox (`.cosyncing/inbox`) and the CLI reads them from there;
    images are sent with the prompt. When the conversation is replayed, each
    attachment shows as a file card on its prompt.
  - An action the session's mode asks about shows the app's approval card,
    with Approve and Reject; the turn waits for the answer. Stopping the turn
    answers an open approval as rejected.
  - Stop ends the running turn. Prompts waiting behind it are sent next.
  - A turn that fails in the model shows as failed, with the CLI's error.
  - The context meter shows the CLI's reading of the context window in use.
- Model selection reads the CLI's live `agy models` catalog. Reasoning-effort
  variants collapse into one model with selectable low, medium, and high
  efforts; the CLI's frozen cockpit cache is only a fallback when the binary
  is missing.
- The mode picker offers the CLI's execution modes: Default, Accept edits,
  Auto (CLI 1.3.5 and later; 1.4.4 on Windows) and Plan. Every Drive launch
  names its mode, and a session nobody chose a mode for runs in Default. On
  CLI 1.5.27 and later the mode is set through `agy acp`; where the CLI does
  not offer Auto it says so, and the session runs in Default with a notice.
  Before 1.5.27 the mode is passed on the stream-json command line. Since
  CLI 1.5.7 the CLI itself starts in Auto when no mode is named, and 1.5.16
  no longer accepts `--mode default`. On 1.5.7 to 1.5.26 cosyncing therefore
  uses the CLI's session-only `--settings` (never saved to your
  `settings.json`): `{"agentMode":""}` pins Default, Accept edits and Plan add
  `--mode`, and Auto is `{"agentMode":"auto"}`, because in the print mode
  cosyncing drives, 1.5.16 and 1.5.18 refuse `--mode auto` whatever the account.
  On older versions every mode is `--mode`; if such a version answers that
  Auto is not available, the app clears the mode and shows a notice.
- Checkpoint summaries and stripped user-row metadata replay as context
  events instead of raw notices.
- A replayed or observed conversation shows each model call's input, output
  and cache-read tokens as the CLI recorded them on its reply (measured on
  1.5.27). Opened read-only, it is named after the model its latest reply
  recorded, with the catalog's name for it; a model the catalog does not list
  leaves the name as it was. A driven session keeps the model its CLI process
  runs.
- `cosy doctor` diagnoses the installation.

## Limits

- On CLI versions before 1.5.27, attachments, approvals and Stop are not
  available. Sending an image or file shows a message asking you to update
  the CLI. The stream-json mode those versions are driven through takes text
  only and has no approval channel, so an action the session's mode would ask
  about is decided by the CLI's own policy (see its headless-mode
  documentation); choose the mode accordingly.
- `agy acp` was verified on CLI 1.5.27 only, on Linux. CLI 1.5.0 to 1.5.26
  also have it, but those versions keep the stream-json Drive because they
  were not verified.
- Over `agy acp`, a turn the model failed is recognised by the error text the
  CLI sends in place of a reply. Verified on 1.5.27 against a stand-in model
  endpoint: a rejected request (HTTP 400), HTTP 429, 500 and 503, and an
  endpoint that closes the connection, which the CLI reports as a network
  issue. The CLI retries 429, 503 and a closed connection by itself, for about
  two minutes, and records each attempt's error in the conversation; those
  show as error rows, live and on replay. A 400 or 500 is not retried and not
  recorded, so a replay shows the prompt without it. Real Gemini endpoints
  were not used, and other failures may use wording the app does not
  recognise; such a turn ends without an error row.
- Over `agy acp`, Auto was verified only where the CLI refuses it. Where the
  CLI offers it, cosyncing relies on the CLI's documented support.
- The CLI's questions to you (`ask_question`) are not shown as a question
  card: with no question channel, the CLI writes the question as its reply
  and ends the turn, so answer it with your next prompt.
- Where the CLI does not offer Auto to an account or computer, a session
  driven through stream-json (CLI 1.5.7 to 1.5.26) and launched in Auto falls
  back without saying so: the app can show Auto while the CLI runs in a
  stricter mode.
- The store is the CLI's own; cosyncing never writes to it. History appears as
  the CLI records it, so a conversation the CLI has not flushed yet can trail
  the terminal by a moment.
