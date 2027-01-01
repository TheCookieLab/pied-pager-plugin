# Pied Pager host protocol, version 1

How a paired iPhone or Apple Watch talks to the Pied Pager plugin running in Oh My Pi (OMP) or Pi on a computer. The protocol lives in the plugin's harness-agnostic `core/`, and each agent has a thin adapter (`omp/`, `pi/`), so devices see the same protocol from either. The plugin's tests in `test/` exercise everything below, and `test/helpers.ts` holds a reference device client.

## Shape

- Every OMP and Pi process on a computer loads the plugin, and they all share one host: one key, one set of paired devices. One of them leads: it binds the device port (default `47474`) and a loopback-only agent port (`47475`). The others follow over a WebSocket on the agent port. Leader and follower each prove they hold the token in `<home>/agent-token` with an HMAC over both sides' nonces (hello with a nonce, challenge, auth, welcome), so the token never crosses the socket and a program squatting on the port hears no questions. An OMP window can lead a Pi window and the other way round. When the leader exits, the followers elect a new one and republish their open requests.
- Each process owns the requests its own `ask` dialogs opened, and alone decides answers to them. The leader only relays.
- Each process also owns its window's main session (below) and tells the leader about it the way it publishes a question. When a follower's socket closes, the leader marks its session ended.
- Devices connect directly over HTTPS. By default (`listen: "auto"`) the leader listens on the computer's Tailscale address, and on loopback only when Tailscale is not running. `"lan"` listens on every interface, `"tailscale"` only on Tailscale, `"loopback"` only on this computer, and an IP address on that address. `/pager listen` changes the setting from any window: the leader checks it, and the computer's addresses, every 2 seconds, reopens the device port when the addresses to bind changed, and sends followers `{"type":"urls"}` with where devices reach it now. A new leader reads the setting from disk, not from when its window started.
- The host serves a self-signed TLS certificate made from its signing key. Devices trust the certificate only when it carries the host key: during pairing they check it against the key fingerprint in the offer, and afterwards against the full key they pinned. The certificate's name, dates and issuer are not checked, so it works on Tailscale and LAN addresses alike. Devices refuse plain HTTP.

State lives in `~/.pied-pager` (0700), or in `~/.omp/pied-pager` on hosts set up before Pi support, or in `$PIED_PAGER_HOME` (this is `<home>` above): `config.json`, `host-key.json` (0600), `devices.json` (0600, with each device's push token, relay credential and preview key), `pairing.json` (0600, code hashes only), `agent-token` (0600) and, once push is set up, `apns.json` (0600). `sessions/` (0700) keeps one file per session (0600): its title, state, summary and newest ten turns, deleted 30 days after its last activity, plus `budget.json`, the day's count of summary calls.

## Keys and signatures

All keys are ECDSA P-256 with SHA-256. Public keys travel as base64 x9.63 (uncompressed) bytes and signatures as base64 raw `r||s`, which are CryptoKit's `x963Representation` and `rawRepresentation`.

Each signed string starts with a domain tag, so a signature for one purpose never verifies another:

| Purpose | String |
| - | - |
| Device request | `PP1-req\n{METHOD}\n{path?query}\n{timeMs}\n{sha256hex(body)}` |
| Host response or event | `PP1-res\n{request timeMs}\n{sha256hex(body)}` |
| Answer | `PP1-answer\n{requestId}\n{revision}\n{idempotencyKey}\n{deviceId}\n{sha256hex(dataJson)}` |
| Pairing proof | `PP1-pair\n{hostId}\n{code}\n{deviceId}` |
| Prompt key proof | `PP1-prompt-key\n{hostId}\n{deviceId}\n{publicKey}` |
| Sudo key proof | `PP1-sudo-key\n{hostId}\n{deviceId}\n{publicKey}` |
| Prompt | `PP1-prompt\n{sessionId}\n{idempotencyKey}\n{deviceId}\n{deliverAs}\n{issuedAt}\n{sha256hex(text)}` |
| Stop | `PP1-stop\n{sessionId}\n{idempotencyKey}\n{deviceId}\n{issuedAt}` |
| Launch | `PP1-launch\n{projectId}\n{agent}\n{idempotencyKey}\n{deviceId}\n{issuedAt}\n{sha256hex(text)}` |
| End | `PP1-end\n{sessionId}\n{idempotencyKey}\n{deviceId}\n{issuedAt}` |
| Model | `PP1-model\n{sessionId}\n{idempotencyKey}\n{deviceId}\n{issuedAt}\n{provider}\n{modelId}\n{thinking}` |
| Compact | `PP1-compact\n{sessionId}\n{idempotencyKey}\n{deviceId}\n{issuedAt}` |

A sudo approval signs the module's own bytes instead, which start with `PP1-sudo\n` (see [Remote Sudo](#remote-sudo)).

Signed device requests carry `X-PP-Device`, `X-PP-Time` (Unix ms, within 5 minutes of the host clock) and `X-PP-Signature`. Every response carries `X-PP-Host-Signature`, bound to the request's `X-PP-Time`, so a device can tell a fresh host answer from a replay.

## Pairing

`/pager pair` shows a QR code holding:

```
piedpager://pair?hostId=…&hostName=…&url=https://100.x.y.z:47474&url=…&code=ABCD-EFGH&fp=<16 hex>&fpf=<64 hex>&exp=<ISO time>
```

`fpf` is the whole SHA-256 of the host key; hosts with the `prompts` capability add it. A device that knows it checks all 64 digits, since a later grant to prompt rests on this pairing; older devices check `fp`.

The device then:

1. Generates a P-256 key (in the Secure Enclave where it can).
2. Posts `POST /v1/pair` with `{code, deviceId, deviceName, publicKey, proof}`. The `deviceId` is 8 to 64 characters of `[A-Za-z0-9-]`.
3. Checks that the response's `host.hostPublicKey` fingerprint (the first 16 hex digits of the SHA-256 of the key bytes) equals `fp`, or its whole hash equals `fpf` when there is one, and that the response signature verifies with that key. It then pins the key.

A paired iPhone pairs its Apple Watch the same way: it asks `POST /v1/pairing-codes` (signed) for a fresh offer `{hostId, hostName, urls, code, keyFingerprint, keyHash, expiresAt}`, hands it to the watch, and the watch pairs with its own key.

A code works once and expires after 10 minutes. A wrong code gets `403 bad_code` and leaves open codes alone; an address that sent 10 in a minute gets `429 too_many_tries` with `retry-after` until the minute is over, whatever code it sends next. `/pager unpair <name or id>` unpairs a device. Its open event streams get a `revoked` event and close, and its next call gets `401`.

## Endpoints

| Route | Auth | Response |
| - | - | - |
| `GET /v1/host` | none | `HostInfo` |
| `POST /v1/pair` | code and proof | `{host: HostInfo, deviceId}` |
| `GET /v1/requests[?approvals=1][&sudo=1]` | signed | `{host, hostTime, requests: PendingRequest[]}` (open ones; approval prompts only with `approvals=1`, sudos only with `sudo=1`) |
| `GET /v1/events[?approvals=1][&sudo=1]` | signed | Server-sent events, below |
| `POST /v1/answers` | signed | `Receipt` |
| `POST /v1/pairing-codes` | signed | `PairingOffer`, a fresh one-time code for a companion device |
| `POST /v1/push-token` | signed | `{registered, hostReady}`, below |
| `POST /v1/plus` | signed | `{until}`, see [Follow through](#follow-through) |
| `GET /v1/sessions` | signed | `{host, sessions: WireSession[]}`, below |
| `GET /v1/sessions/{id}/turns[?before=turnId]` | signed | `{sessionId, turns: WireTurn[], more}`, ten a page, newest first; `404 unknown_session` |
| `GET /v1/sessions/{id}/turns/{turnId}` | signed | `{sessionId, turn: WireTurn}`, one turn whole, below; `404 unknown_session` or `unknown_turn` |
| `POST /v1/prompt-key` | signed | `PromptingStatus`, below |
| `POST /v1/prompts` | signed, plus the prompt key | `PromptReceipt`, below; `504 no_receipt` when the session's window didn't answer in time |
| `POST /v1/sessions/{id}/stop` | signed, plus the prompt key | `StopReceipt`, below |
| `POST /v1/sudo-key` | signed | `SudoStatus`, see [Remote Sudo](#remote-sudo); only on hosts with the `sudo` capability |
| `GET /v1/projects` | signed | `{projects: WireProject[]}`, see [Starting a session](#starting-a-session) |
| `POST /v1/sessions` | signed, plus the prompt key | `LaunchReceipt`, see [Starting a session](#starting-a-session) |
| `POST /v1/sessions/{id}/end` | signed, plus the prompt key | `EndReceipt`, see [Starting a session](#starting-a-session) |
| `GET /v1/sessions/{id}/models` | signed | `ModelsResponse`, see [Models](#models); `404 unknown_session`, `409 session_ended` or `not_supported`, `504 no_answer` |
| `POST /v1/sessions/{id}/model` | signed, plus the prompt key | `ModelReceipt`, see [Models](#models); `504 no_receipt` when the session's window didn't answer in time |
| `POST /v1/sessions/{id}/compact` | signed, plus the prompt key | `CompactReceipt`, see [Compacting](#compacting); `504 no_receipt` when the session's window didn't answer in time |

Errors are JSON `{error}`. They include `unpaired_device`, `bad_signature`, `clock_skew` (with `hostTime`), `bad_code`, `too_many_tries`, `bad_proof`, `bad_request`, `not_found` and `too_large` (bodies up to 256 KiB).

`HostInfo` is `{protocol: 1, hostId, hostName, hostPublicKey, remoteApprovals, capabilities}`. `capabilities` lists what the host can do beyond questions: `["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"]` (`practice`: its `/pager try` sends a practice question), plus `"approvals"` while an agent window on the computer passes its own approval prompts through (see [Approvals](#approvals)); `remoteApprovals` is true exactly then. A Mac with macOS 14 or later adds `"sudo"` (see [Remote Sudo](#remote-sudo)). Hosts before sessions leave `capabilities` out, and a device hides what a host lacks. The protocol stays at version 1 and grows only by addition, so apps and plugins of different ages keep working together.

### Events

Each event is `event: <type>` with `data: {"payload": "<event JSON text>", "signature": "…"}`. The signature covers the payload text, bound to the stream request's `X-PP-Time`. The types are:

- `snapshot` `{host, hostTime, requests, sessions, prompting, sudo}`, sent first (`hostTime` is the computer's clock in milliseconds, so a device whose own clock is off still counts down a sudo's two minutes right; hosts before 0.12.0 leave it out; `sessions` only from hosts with the `sessions` capability, `prompting`, this device's own `PromptingStatus`, only from hosts with `prompts`, `sudo`, its `SudoStatus`, only from hosts with `sudo` and on streams opened with `sudo=1`);
- `request` `{request}`, when one opens or changes;
- `closed` `{request}`, when one is answered, superseded, cancelled or its session ended;
- `session` `{session}`, when a session is listed or changes, ending included. Status words alone change at most every 2 seconds per session;
- `session_closed` `{sessionId}`, when an ended session's 30 days are up and it leaves the list;
- `prompting` `{prompting}`, when this device's grant to prompt changed (within about 2 seconds of `/pager allow`, `/pager disallow` or `/pager prompts` in any window);
- `sudo` `{sudo}`, when this device's `SudoStatus` changed. Sent only on streams opened with `sudo=1`;
- `host` `{host}`, when what the host offers changed (the `approvals` capability coming or going). Sent only on streams opened with `approvals=1`;
- `revoked`, after which the stream ends.

Comment pings (`: ping`) arrive every 15 seconds.

## Push

A device that may show notifications posts `POST /v1/push-token` with `{token, environment, topic, relay?, finished?, approvals?, sudo?, previewKey?}`: its APNs device token in hex, `development` (APNs sandbox, Xcode builds) or `production`, the app's bundle id, its push relay credential when it has one, and whether it wants a banner when a run finishes. An app that shows approval prompts adds `approvals: true`, and one that can approve sudo adds `sudo: true`. A device that leaves `finished` out (an app from before these banners) gets none, and anything but a boolean is refused with 400. A device posts again when its owner flips the switch. An empty `token` turns pushes off for that device. The answer says whether it was `registered` and whether the computer is `hostReady`, that is, has an APNs key from `/pager push setup`. Pairing again drops the token, so devices send it again after pairing and whenever their stream reconnects in a new launch.

The leader sends to APNs over HTTP/2 with an ES256 provider token signed by the key in `apns.json`:

- A question that opens pages every registered device once: `apns-priority: 10`, `apns-collapse-id` = `requestId`, `aps.badge` = questions open on this computer, `aps.thread-id` = `sessionId`, `aps.category` = `PP_QUESTION`, and `pp: {requestId, hostId}` so a tap opens it. Questions a new leader hears about only because it took over (more than two minutes old) are not paged again.
- A run that finishes pages the registered devices whose `finished` is true, once: `apns-priority: 10`, `apns-collapse-id` = `fin-` and the hashed session id, `aps.badge` as above, `aps.thread-id` = `sessionId`, no category, and `pp: {sessionId, hostId}` so a tap opens the session. The title is the project "has an update" and the body the first sentence of the agent's last reply, or "Tap to see where it stands." with `pushPreview` off. The banner never says the work succeeded.
- When open questions close, one quiet `{aps: {badge}}` at priority 5 follows a short burst of closes.
- A device whose token APNs reports gone (`410`, `BadDeviceToken`, `DeviceTokenNotForTopic`) is unregistered.
- The practice question (`practice: true`, below) pages like a question, with a banner of its own: "🍵 A practice question for you", the computer it came from and "Tea or coffee?", whatever `pushPreview` says, since none of it is the user's. Through the relay it is a `question` like any other.
- An approval prompt pages only devices registered with `approvals: true`, and only those count it on their badge. Its banner may name the project and the tool; the prompt's detail lines are never in a push. Through the relay it is a `question` like any other: a kind, a badge and opaque ids, with a sealed preview for a device that sent a preview key.
- A sudo pages only devices registered with `sudo: true`, on the same terms. Its banner names the project and the computer and never the command, sealed or not.

A run counts as finished when it settles after `finishBannerSeconds` or more (`config.json`, 30 by default, 0 for never), unless it was stopped from a device, the session is waiting on a question, or another run starts within 5 seconds. A run that continues by itself keeps its first start. A session that paged with a question in the last 5 seconds doesn't page again for finishing. Windows other than the leader hand their finishes to it over the agent socket.

Without an APNs key the leader sends through the push relay, which gets only `{kind, badge, hostId, sumBadges}` with `requestId` and `threadId` for a question, or `sessionRef` and `threadId` for a finish (`kind: "finished"`), and for a device with a preview key, `preview` (below). `sessionRef` is the first 22 characters of the base64url SHA-256 of the session id: the banner carries it as `pp: {sessionRef, hostId}`, and the device finds the session by hashing the ids it knows on that computer.

### Banner previews

Capability `previews`. The relay must not be able to read a question, so by itself a relayed banner says only that something is waiting. A device that wants the real words adds `previewKey` to its push registration: standard base64 of 32 random bytes it made for this pairing. Anything else is refused with 400. A registration without one makes the computer forget the key it held, which is how a device turns previews off. The key crosses only the direct connection and is kept with the push registration; pairing again drops it.

For such a device, and unless `pushPreview` is off, each relayed question, finish and test banner carries `preview`: the alert a computer with its own key would have sent, sealed.

- Plaintext: UTF-8 JSON `{"v":1,"title":…,"subtitle":…,"body":…}` (`subtitle` may be missing), followed by spaces up to exactly 1,024 bytes. Words too long for that lose the end of `body`. Project and computer names are cut to 60 characters.
- Cipher: AES-256-GCM with a random 12-byte nonce.
- Associated data: `PP1-preview\n{hostId}\n{kind}\n{id}`, where `kind` is `question`, `finished` or `test`, and `id` is the `requestId`, the `sessionRef`, or empty for a test. A preview opens only on the banner it was made for.
- On the wire: base64url without padding of `nonce || ciphertext || tag`, always 1,403 characters.

The relay adds `mutable-content` and passes the text on as `pp.preview` (a test banner gets `pp: {hostId, preview}`). On iPhone and iPad a notification service extension looks up the key for `pp.hostId`, opens the preview and sets the banner's title, subtitle and body; the Watch mirrors the result. If it can't (no key, the phone not unlocked since it started, an app from before previews), the relay's own words show. An approval prompt's preview names the project and the tool, like its banner from a computer with its own key; the prompt's detail lines are never in it.

## Requests

A `PendingRequest` carries:

- `requestId` (UUIDv7) and `revision`;
- `fingerprint`, the SHA-256 of the form;
- `toolCallId`;
- `origin {hostId, hostName, sessionId, project, subagent}`;
- `form` (fields, cards and context) and `defaults`. On OMP the form is parsed from the `ask` HTML with OMP's own parser. On Pi each question becomes a choice field (`select` false; the recommended option is the one `checked`; option descriptions are appended to the field's `context` as `• Label: description` lines) or a one-line text field, there are no cards, and the optional title is the form's only `context` line. A choice field's `select` is true for a `<select>`: a single select always checks an option (its first enabled one when the form marks none), so that check is not a recommendation, and an option whose value is empty is a "choose one" placeholder;
- `practice: true` on the practice question `/pager try` sends, and on nothing else. It is a question like any other (one choice field, a `context` line that says what it is, the usual answer and receipt), with a session id of its own (`practice-…`) that is no session's, the project `Practice` and no `expiresAt`: the computer closes it as `expired` after 5 minutes. No agent asked it and none reads the answer. A device labels it as practice and keeps it out of its history and counts; a device that doesn't know the field shows an ordinary question;
- `createdAt`, `expiresAt` (null when OMP's `ask.timeout` is 0, and always null on Pi) and `state`;
- `closedAt` and `acceptedBy` once it is closed.

Lifecycle:

- One open question per session. A new `ask` supersedes the open one. (Approval prompts and sudos are requests of their own; see [Approvals](#approvals) and [Remote Sudo](#remote-sudo).)
- A practice question never supersedes or continues anything, and a session's questions leave it alone. A second `/pager try` supersedes the first.
- If the same session asks again within 15 minutes of a cancelled or interrupted ask, it continues that request. The same form keeps its revision, so a draft on the phone still fits. A changed form gets the next revision.
- Answering in the terminal closes the request as `accepted` with `acceptedBy {kind: "local", timedOut}`. A device answer closes the terminal dialog, and the model gets the same result text the terminal answer would have produced (on OMP, exactly what OMP's own `ask` returns; on Pi, the same `User answers:` JSON shape).

## Approvals

Capability `approvals`. Some agents ask the person at the keyboard before a tool runs (Oh My Pi with `tools.approvalMode` set to anything but its default `yolo`). The plugin passes those prompts through and nothing more: it never raises a prompt, hides one, or decides what needs approval. In an agent's default mode nothing asks, so nothing is published. Today that is Oh My Pi 19.4.3 or newer in a window with a terminal; Pi has no approval prompts of its own. Prompts only the terminal may answer (a provider's safety check, a restricted folder) are not published.

An approval prompt is a `PendingRequest` with `kind: "permission"` and:

`permission {tool, title, lines, truncated, reason?, choices}`

- `tool` is the tool's name and `title` the prompt's heading, both as the terminal shows them (`Allow tool: bash`);
- `lines` are the prompt's detail lines (the command, the path), at most 40 lines of 500 characters; `truncated` says the terminal shows more. Terminal colours and control characters are stripped;
- `reason` is why the agent asks, when it says;
- `choices` are the terminal prompt's own choices in its order, each `{id, label, role, lasting}`: `label` is the agent's wording, `role` is `approve` or `deny` (`other` is reserved), and `lasting` marks a choice that outlives this one call (a whole session, a folder, "always"). On Oh My Pi the ids are `once`, `session`, `deny`, and for `always-ask-cached` grants `grant:<scope>` and `grant:<scope>:always`.

Its `form` is empty and its `defaults` are `{}`. A device answers through `POST /v1/answers` as for any request, with `dataJson` `{"choice": "<id>"}`; any other id is `invalid_answer`. The agent applies the choice exactly as if it were picked in the terminal, the terminal prompt closes, and the window says `📟 <choice label> on <device>`. Answering in the terminal closes the request as `accepted` with `acceptedBy {kind: "local"}`, and a later device answer gets `already_answered`. An aborted tool call closes it as `cancelled`. A permission request is never superseded or continued: an agent can hold several at once, beside a question, and each belongs to one tool call.

Apps from before approvals would show such a request as a question with nothing in it. So the host sends permission requests only where the app asked for them: on `GET /v1/events?approvals=1` and `GET /v1/requests?approvals=1` (the query is part of the signed path), and in pushes to devices registered with `approvals: true`. A window following a leader too old to do this keeps its approval prompts in the terminal.

Each approval answered from a device adds a line to `audit.jsonl`: when, which device, session, project, tool and choice. The prompt's detail lines are written nowhere and are sent only to paired devices over the direct connection.

## Answers

`POST /v1/answers` takes `{requestId, revision, idempotencyKey, deviceId, dataJson, signature}`. `dataJson` is the form data as JSON text, keyed by control name, so the signature covers the exact bytes.

The owner checks, in order:

1. The paired device.
2. The submission's shape and signature.
3. Idempotent replay: the same device and key get the same receipt for 24 hours.
4. The request's state: `already_answered`, `superseded`, `cancelled`, `expired` or `session_ended`.
5. The revision: `stale_revision`, with `current`.
6. The answer itself: `invalid_answer`, with per-field `errors`.

The answer check uses only known controls, offered option values (or one "Other" text where the form allows it), and the form's own rules. Hidden inputs always submit the form's values.

A `Receipt` is either `{status: "accepted", requestId, revision, acceptedAt, acceptedBy}` or `{status: "rejected", requestId, reason, errors?, current?}`.

## Sessions

Capability `sessions`. Devices list the main session of every interactive OMP and Pi window on the computer, once it has taken a prompt. Subagents fold into their parent. Print, JSON and RPC runs, which have nobody at the keyboard, are left out. Allowed devices can prompt them; see Prompts.

A `WireSession` is `{sessionId, agent, title, project, projectId?, state, status, stateSince, summary, lastActivityAt, turns, canPrompt, queued, model?, thinking?, compaction?}`:

- `agent` is `omp` or `pi`. `title` (at most 80 characters) is the session's own name, else the first line of its first prompt, without the private-use characters terminal icon fonts draw or a closing `</title` left on its end. `project` is the working directory's name.
- `state` is `working` (a run is going), `waiting` (an open question holds it), `resting` (idle) or `ended` (its window closed or moved to another session). `stateSince` is when it last changed, for "2 min" and "Finished 5 min ago".
- `status` is a few words from run events while `working`: `thinking`, `running tests`, `running a command`, `using git`, `building`, `editing files`, `reading code`, `looking things up`, `working with helpers`, `planning`, or `using <tool>`. It names the kind of work, never the command. It is `compacting` while the session compacts for a device (see [Compacting](#compacting)): nothing runs then but the summary.
- `projectId` is the folder the session runs in, as `GET /v1/projects` names it (see [Starting a session](#starting-a-session)), so a device can offer a new session in that very folder when two folders share a name. It is made from the path and never is the path. A session saved by a version before this one has none.
- `startedBy` `{kind: "device", deviceName}` and `launchId` are there only for a session a device started (see [Starting a session](#starting-a-session)); a session started at the computer has neither.
- `model` `{provider, id, name}` and `thinking` say what the session runs on (see [Models](#models)). A session whose window runs a Pied Pager from before `models` has neither, and an ended one keeps what it last ran on.
- `compaction` `{outcome, at}` says how the last compaction a device asked for ended (see [Compacting](#compacting)); a session no device has compacted has none.
- `summary` is two plain sentences of at most 200 characters, or `""` before the first. `turns` counts prompts. `canPrompt` says the session's window runs a Pied Pager that takes prompts (always false once ended); a device also needs its own grant. `queued` counts device prompts waiting for the run to end.

`GET /v1/sessions` orders sessions waiting, working, resting, ended, each newest first.

A `WireTurn` is `{turnId, prompt, from, reply, tools, files, startedAt, endedAt, truncated}`: one prompt (at most 2,000 characters) and the agent's last words in that turn (at most 4,000), with tool work folded into a count of tool calls and of files written or edited. A prompt that ran a skill shows as it was typed (`/skill:name …`), never the skill's own text. `from` is `{kind: "local"}` (typed at the computer) or `{kind: "device", deviceName}`. `truncated` says the prompt or reply was cut. Turns come from the process running the session, or, once it ended, from the ten its file kept (`more` is then false). Tool output never leaves the computer.

With the `fullTurns` capability, `GET /v1/sessions/{id}/turns/{turnId}` answers one turn whole, for a device that was shown a `truncated` one: the same `WireTurn`, with its prompt and its reply each up to 64,000 characters, and `truncated` true only if even that cut one. Only the window running the session can answer. `404 unknown_turn` means the session has no such turn, it has ended (its file keeps the cut turns only), or its window runs a Pied Pager from before whole turns. Pages stay cut, so a list of turns is light whatever the replies hold.

### Follow through

With the `follow` capability a session may carry `follow`, the task `/pager follow` watches or how the last one ended:

`{followId, state, reason?, steps, afterAnswer, at, outcomes?, continued?, ending?}`

- `state`: `following` until the run settles, then `passed` (every outcome's check passed), `failed` (one failed) or `unconfirmed`. It is about the files as they were when the agent stopped.
- `reason`, only with `unconfirmed`, and left out when every check passed but the agent never took up the user's last answer: `not_run`, `outdated` (files changed after the last result), `changed_during`, `timed_out`, `interrupted`, `compare_failed`, `no_plan` (the agent never listed what the task has to show), `unpushed` (a check about the remote, with work not there yet), `pending` (still running elsewhere, as CI does), `blocked` (all that is left needs the user), `stopped` or `window_closed`.
- `steps`: the latest position of `answered`, `changed`, `checked`, `reminded` and `rechecked`, in order.
- `afterAnswer`: the last check started after the last accepted answer.
- `at`: when `state` was set.
- `outcomes`: what the task has to show, empty until the agent lists it: `{title, state, reason?, needs?}`, at most 20. `title` is the agent's own sentence (at most 120 characters). `state` is `open` (with a `reason` from the list above), `running`, `passed`, `failed` or `blocked` (with `needs`, the least the user would have to do, at most 200 characters). Computers before 0.9.0 follow `npm test` alone and leave it out.
- `continued`: how many times the agent was sent back to work.
- `ending`, with `failed` or `unconfirmed`: `stalled` (nothing new was left to try) or `budget` (the extra turns ran out).

It goes away with the next prompt. A device that meets a state or reason it doesn't know shows the task as unconfirmed, without a reason. Commands, folders, exit codes, job ids and file fingerprints never leave the computer.

Starting it takes Plus. A device posts `POST /v1/plus` with `{until}` when it connects and when that changes: the ISO 8601 time its Plus lasts until, or null without Plus. The computer keeps the date with the pairing. Anything else is refused with 400.

### Summaries

A small model writes a session's summary when a run settles (5 seconds later, so a follow-up prompt cancels it) and the conversation moved since the last one, and once for a resumed session with history but no summary while a device is paired. Never on a timer, never for subagents, never twice for the same last entry, and at most 200 calls a day per computer.

The model reads a digest of about 2,000 tokens: the title, the first prompt, the previous summary, the last three prompts, the agent's last reply, and the names of the tools and files of the last turn. Tool output is left out, and the instruction tells the model to treat the digest as data. The reply is shown as plain text of at most 200 characters.

On OMP the model is the one `summaryModel` in `config.json` names, else the `tiny` role, else `smol`. On Pi it is `summaryModel`, else the cheapest signed-in model of the session's provider. With no model, a failed call, or `/pager summaries off`, the summary is the first sentence of the agent's last reply. The call goes to the provider the user already uses; summaries travel only between the computer and its paired devices.

## Prompts

Capability `prompts`. A prompt has the full power of one typed at the keyboard: the agent can run any command as the user. So pairing never lets a device prompt. It takes three things, all checked by the computer:

1. Prompts are on for the computer (`config.json` `prompts`; `/pager prompts on`, or the first `/pager allow`). `/pager prompts off` stops every device at once.
2. The device was allowed at the computer by name: `/pager allow <device>`. A name that fits more than one paired device allows none; the command lists them as `Name (id start)` and that label picks one. `/pager disallow` takes it back. Pairing again drops it.
3. The device registered a second key, its prompt key, with `POST /v1/prompt-key` `{publicKey, proof}` (the proof is the key's own signature over the prompt key proof string). On iPhone it lives in the Secure Enclave and signs only after Face ID or Touch ID. An Apple Watch has no biometrics: its key lives in the watch's Secure Enclave, exists only while the watch has a passcode, and the app signs with it only after watchOS says the watch is unlocked and hasn't left the wrist since. The computer can't tell the two apart and doesn't need to: each device is allowed by name. Registering a different key than the one stored drops the device's allowance, so a swapped key needs `/pager allow` again.

`PromptingStatus` is `{on, allowed, keyRegistered, label}` for the calling device. `POST /v1/prompt-key` answers with it, the stream's snapshot carries it, and a `prompting` event says when it changes. `label` is what `/pager allow` calls the device on this computer: its name, or `Name (id start)` while another paired device shares the name, so the app can show a command that picks this device and no other. Hosts from before `/pager try` send no `label`; the app then writes `Name (first 8 of its id)` itself, which every host takes.

`POST /v1/prompts` takes `{sessionId, text, deliverAs, idempotencyKey, deviceId, issuedAt, signature}`, besides the usual request signature:

- `text` is plain text of 1 to 8,000 characters. It reaches the agent as a user message; neither agent is ever asked to expand a slash command or template, so a leading `/` or `!` arrives as words.
- `deliverAs` is `followUp` (wait for the run that is going; "Send when it finishes") or `steer` (Interrupt now: it reaches the agent at its next step). A resting session starts a run either way.
- `issuedAt` (Unix ms) must be within 5 minutes of the computer's clock, and `signature` is the prompt key's over the prompt string. The body's `deviceId` must be the device that signed the request.
- `idempotencyKey` is 8 to 128 characters of `[A-Za-z0-9_-]`. A retry with the same key gets the first receipt and never reaches the agent twice (for 24 hours).

A `PromptReceipt` is `{status: "started" | "queued", sessionId, idempotencyKey, at}` or `{status: "rejected", sessionId, idempotencyKey, reason, retryAfterSeconds?}`. Reasons, in the order they are checked: `prompts_off`, `device_not_allowed` (not allowed, or no prompt key), `bad_signature` (also a stale `issuedAt`), `empty`, `too_long`, `rate_limited` (10 a minute and 60 an hour per device, with `retryAfterSeconds`), `unknown_session`, `session_ended`, `not_supported` (its window runs an older Pied Pager), `waiting_on_question` (answer that first) and `dropped` (the agent didn't take it).

`POST /v1/sessions/{id}/stop` takes `{sessionId, idempotencyKey, deviceId, issuedAt, signature}` signed with the prompt key, and ends the run that is going. A `StopReceipt` is `{status: "stopped" | "idle", sessionId, at}` or `{status: "rejected", sessionId, reason}`.

Prompts never go through the push relay: without a route to the computer there is no prompting. An iPhone needs the direct route. An Apple Watch that can't reach the computer itself hands the signed call to its own paired iPhone, which forwards it unchanged over its direct route; the computer checks the same two signatures (the request's and the prompt key's) whichever way it came, and both are the watch's. The window running the session shows each prompt in its terminal (`📟 Prompt from iPhone: …`), and every prompt and refusal lands in `audit.jsonl` in Pied Pager's folder (readable by the user only) and `/pager log`. The prompt's turn then carries `from: {kind: "device", deviceName}`.

## Starting a session

Capability `launch`. A device that may prompt may also start a session: the same three checks as [Prompts](#prompts), nothing less, and no Plus. The computer starts the agent itself, in a folder it already knows; a device never sends a path, a command or a flag.

`GET /v1/projects` lists the folders a session can start in: `{projects: WireProject[]}`, the latest used first. A `WireProject` is `{projectId, name, agents, lastAgent, lastUsedAt}`. `projectId` is the first 22 base64url characters of the SHA-256 of the folder's absolute path, `name` is the folder's own name, and `agents` are the agents that ran there (`omp`, `pi`), the latest first. A folder is listed once a session there took a prompt, for 90 days after the last one, the latest 50, while it still exists; `/pager projects forget <name>` drops one. Absolute paths never leave the computer, here or in a `WireSession`.

`POST /v1/sessions` takes `{projectId, agent, text, idempotencyKey, deviceId, issuedAt, signature}`, besides the usual request signature. `text`, `issuedAt` and `idempotencyKey` follow the rules of a prompt, and `signature` is the prompt key's over the launch string, which covers the folder and the agent too.

A `LaunchReceipt` is `{status: "starting", launchId, idempotencyKey, at}` or `{status: "rejected", idempotencyKey, reason, retryAfterSeconds?}`. Reasons, in the order they are checked: `prompts_off`, `device_not_allowed`, `bad_signature`, `empty`, `too_long`, `rate_limited` (a start counts as a prompt), `unknown_project`, `agent_unavailable` (that agent isn't installed), `no_terminal_host` (no `tmux`), `too_many` (five sessions that devices started are open) and `failed`.

`starting` means the window opened, not that the agent took the prompt. The new session shows up like any other, in a `session` event and in `GET /v1/sessions`, once its first run starts; it carries the receipt's `launchId` and `startedBy`, and its first turn has `from: {kind: "device", deviceName}`. If the agent hasn't taken the prompt within 30 seconds, the computer closes the window. A device that sees no such session by then sends the same body again: the same `idempotencyKey` never starts a second session, and the answer is the first receipt, or `rejected` with `failed` once the start was given up (for 24 hours). That holds when another window has come to lead the computer since: the start's key is kept with its record on disk, along with whether the agent took the prompt, so the new leader answers with the first receipt for a start that did. One it can't vouch for (its first leader left before the agent took the prompt, and its session isn't listed as that start) is closed, and the retry starts it again with the prompt it carries. That receipt is `starting` with a new `launchId`: the window has only just opened, so the device waits for a session carrying the new id as it did for the first, and asks again after the same 30 seconds.

On the computer the session runs in a detached `tmux` session named `pp-<folder>-<4 characters>`, on a socket of Pied Pager's own (`tmux -L pied-pager`). The agent's command is its full path on `PATH`, or `launchCommands` in `config.json`, and tmux gets it as separate arguments, so no shell reads any of it. The prompt is never on a command line or in the environment: the window gets a one-time launch id in `PIED_PAGER_LAUNCH`, and its own Pied Pager collects the prompt from the leader over the loopback agent channel, once, and hands it to its agent like any prompt from a device. The terminal then shows `📟 Started from <device>. At your desk: tmux -L pied-pager attach -t <name>`, and `/pager status` lists the sessions still open that way.

`POST /v1/sessions/{id}/end` takes `{sessionId, idempotencyKey, deviceId, issuedAt, signature}`, signed with the prompt key over the end string, and closes the window of a session a device started. An `EndReceipt` is `{status: "ended", sessionId, at}` or `{status: "rejected", sessionId, reason}` with `prompts_off`, `device_not_allowed`, `bad_signature`, `unknown_session`, `not_launched` (it was started at the computer, so it isn't a device's to close) or `failed`. Ending a session that already ended answers `ended` again.

Starts and ends land in `audit.jsonl` and `/pager log` as `launch` and `end` entries: the device, the folder's name, the agent and the outcome. The prompt itself is logged by the new session, as a prompt.

## Models

Capability `models`. Every session says which model it runs on and its thinking level, and a device that may prompt can change both. No Plus.

On a `WireSession`, `model` is `{provider, id, name}` as the agent names them (`anthropic`, `claude-…`, and a display name of at most 80 characters), left out while the session has none. `thinking` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, or `""` when the agent's own setting is none of those (Oh My Pi's `inherit`, say). `thinking` is present, even when empty, exactly when the session's window can list and switch models. A `session` event carries both whenever either changes, whoever changed it: `/model` and the thinking keys at the desk reach devices too (at once on Pi; within a few seconds on Oh My Pi, which has no event for it).

`GET /v1/sessions/{id}/models` asks the window running the session, and answers a `ModelsResponse`: `{sessionId, current?, thinking, thinkingLevels, models, context?}` (`context` is for [Compacting](#compacting)). `models` are the models the user is signed in to on the computer, at most 200: the one it runs on, then the rest of its provider, then the others in the agent's order. `thinkingLevels` are the levels the current model offers, lowest first; one or none means there is nothing to pick. Any paired device may read it. It answers `409` with `session_ended` for a session that ended and `not_supported` for one whose window runs an older Pied Pager. Nothing beyond the provider, the id and the name of a model leaves the computer: no keys, prices or addresses.

`POST /v1/sessions/{id}/model` takes `{sessionId, provider, modelId, thinking, idempotencyKey, deviceId, issuedAt, signature}`, besides the usual request signature. It changes what the next prompt runs on and what it costs, so it passes the same three checks as a [prompt](#prompts), and `signature` is the prompt key's over the model string, which covers the model and the level asked for.

- `provider` and `modelId` name one of the listed models, or are both `""` to leave the model alone. `thinking` is one of the levels above, or `""` to leave it alone. A request that names half a model, an unknown level, or nothing to change is a `400 bad_request`.
- The change is for that session only: what a new window starts on stays as the user set it.
- It takes effect at once, during a run too, as `/model` does at the keyboard: the run's next step uses the new model.
- The agent moves a thinking level its model doesn't offer to the nearest one it does, and a new model may bring its own level. The receipt says where both landed.

A `ModelReceipt` is `{status: "switched", sessionId, model?, thinking, at}`, with the model and level the session has now, or `{status: "rejected", sessionId, reason, retryAfterSeconds?}`. Reasons, in the order they are checked: `prompts_off`, `device_not_allowed`, `bad_signature` (also a stale `issuedAt`), `rate_limited` (a change counts as a prompt), `unknown_session`, `session_ended`, `not_supported`, `unknown_model` (the agent has no such model), `no_auth` (the user isn't signed in to its provider on the computer) and `failed`. A rejected change leaves the session as it was. A retry with the same `idempotencyKey` gets the first `switched` receipt and changes nothing again (for 24 hours).

The window running the session says who did it in its terminal (`📟 iPhone switched the model to Opus.`, `📟 iPhone set thinking to high.`), and every change and refusal lands in `audit.jsonl` and `/pager log` as a `model` entry: the device, the model as `provider/id`, the level and the outcome.

## Compacting

Capability `compact`. A device that may prompt can have a resting session compact its conversation: the agent summarises the older part with the session's model (or the one its settings choose for this), as `/compact` does at the keyboard, so the next prompts fit and cost less. No Plus.

A window that can do this adds `context` to its `ModelsResponse`: `{percent?}`, how full the model's context window is, a whole number from 0 to 100, left out while the agent can't say (Pi, right after a compaction, until the next reply). A window without `context` runs a Pied Pager from before `compact`, and a device offers nothing for its sessions. Only the percentage leaves the computer: no token counts and no cost.

`POST /v1/sessions/{id}/compact` takes `{sessionId, idempotencyKey, deviceId, issuedAt, signature}`, besides the usual request signature. It makes a call to the model's provider and rewrites what the agent remembers, so it passes the same three checks as a [prompt](#prompts), and `signature` is the prompt key's over the compact string.

- Only a `resting` session compacts. One that is `working` or `waiting`, or already compacting, answers `busy`, and its run is left alone: at the keyboard `/compact` cuts a run short, and a device never does that by accident.
- A `CompactReceipt` is `{status: "compacting", sessionId, at}` once the agent has begun, or `{status: "rejected", sessionId, reason, retryAfterSeconds?}`. Reasons, in the order they are checked: `prompts_off`, `device_not_allowed`, `bad_signature` (also a stale `issuedAt`), `rate_limited` (a compaction counts as a prompt), `unknown_session`, `session_ended`, `not_supported`, `busy`, `nothing_to_compact` (the conversation is too short, or was just compacted) and `failed`. A rejected ask leaves the session as it was. A retry with the same `idempotencyKey` gets the first `compacting` receipt and starts nothing again (for 24 hours).
- While it compacts, the session's `state` is `working` and its `status` is `compacting`, so an app from before this shows it as busy. When the agent is done the session goes back to `resting` with the `stateSince` it had, and carries `compaction: {outcome, at}`: `compacted`, `cancelled` (someone stopped it), `failed`, or `nothing` (the agent found nothing to compact after all). `at` is never earlier than the receipt's, which is how a device knows the outcome is for its own ask. The session's turns, title and summary don't change: a compaction changes what the agent keeps in mind, not what was said.
- A [prompt](#prompts) for a compacting session waits (`queued`) and goes to the agent, in order, when the compaction ends; one that arrives while those are being handed over goes behind them. A [Stop](#prompts) cancels the compaction; nothing is lost. A compaction that hasn't ended after 10 minutes is cancelled.
- A compaction someone starts at the keyboard, and the ones an agent runs by itself, aren't reported: the session reads as it did.

The window running the session says who did it in its terminal (`📟 iPhone is compacting this session.`), and every ask lands in `audit.jsonl` and `/pager log` as a `compact` entry with the device and how it ended (`compacted`, `cancelled`, `failed`) or why it was refused.

## Remote Sudo

Capability `sudo`. Remote Sudo lets sudo on a Mac accept an approval signed on an iPhone. A module that runs inside sudo writes what is to be signed and checks the signature ([below](#remote-sudos-module)); the plugin carries bytes between it and the phone. The plugin runs as the user, like the agent does, so sudo trusts nothing it says: a plugin that lies can waste an approval request, not approve one. In the apps this is the Admin Approval card: an iPhone approves, and an iPad or a Watch shows the command and can deny it.

**The key.** An iPhone makes a P-256 key for this alone and uses it only after a fresh Face ID. It registers the key with `POST /v1/sudo-key` `{publicKey, proof}`, the proof signed with that key, and gets its `SudoStatus` `{registered, on}` back; a bad proof is `400 bad_proof`. Registering approves nothing. Sudo accepts a key only once the person has run the command that `/pager sudo setup` shows, in Terminal with their password, after comparing the key's fingerprint with the iPhone's. `on` says that this has happened for this device's key and that Remote Sudo wasn't turned off with `/pager sudo off`.

**The request.** A waiting sudo is a `PendingRequest` with `kind: "sudo"`, an empty `form`, `{}` as `defaults`, and:

`sudo {message, keyId, expiresAt, step?, stepTruncated?}`

- `message` is the module's message as base64, byte for byte;
- `keyId` is the first 32 hex digits of the SHA-256 of the key that should sign;
- `expiresAt` is when the request closes by itself, at most two minutes after sudo asked;
- `step` is the agent's shell command that is running, when exactly one is, cut at 4,000 characters (`stepTruncated`).

A device shows what will run from `message` and nothing else. It refuses a message that it can't read to the last byte, whose host ID isn't this computer's or whose time is up; it still shows such a request, without a command, so that it can be denied. `step` and `origin` are the plugin's word, so a device marks them as unverified. The apps draw every argument in its own box and spell out what would hide: an empty argument, spaces at either end, control and invisible characters (`⟨U+202E⟩`), and bytes that aren't UTF-8 (`⟨byte FF⟩`).

**The answer** goes through `POST /v1/answers` as for any request, with `dataJson` `{"choice": "approve", "signature": "<base64 r||s over the message bytes>"}` or `{"choice": "deny"}`. Any paired device may deny. An approval must come from the device that registered `keyId`, with a signature that verifies; otherwise it is `invalid_answer` and the request stays open. Sudo then checks the signature again for itself. A denial, a request that ran out or a phone that can't be reached leaves sudo to its password step.

The plugin asks the phone only when all of this holds, and answers the module "no" at once when it doesn't:

- Remote Sudo is on, and the message is for this computer's host ID and user;
- a device whose key sudo accepts is connected with `sudo=1`, or registered for pushes with `sudo: true`;
- an agent window with a listed session is among the parents of the process that called sudo. A sudo typed in a terminal is never sent to the phone;
- that window has no other sudo open, and nobody denied two in a row there within the last two minutes.

A sudo is never superseded or continued, and it closes as `cancelled` when sudo stops waiting or the session ends. Only devices that ask with `sudo=1` (part of the signed path) are sent these. How each one ended is added to `audit.jsonl` with the time, device, session and project. The command and the message are written nowhere, and are sent only to paired devices over the direct connection.

## Remote Sudo's module

The module in `sudo/` runs inside sudo, as root. This section is what it writes, and how it talks to the plugin.

**The message.** The module writes it and the iPhone signs it (ECDSA P-256 with SHA-256, as raw `r||s`). It is the line `PP1-sudo` with its newline, then these fields in order, each a 4-byte big-endian length followed by that many bytes, and nothing after the last:

1. a 32-byte random nonce
2. host ID
3. computer name
4. numeric user ID
5. user name
6. PAM service, always `sudo`
7. working directory
8. issued, Unix ms
9. expires, Unix ms (two minutes later)
10. what the command would read from standard input: `null`, `terminal`, `pipe`, `file`, `socket` or `other`
11. six fields for `PATH`, `SHELL`, `HOME`, `EDITOR`, `VISUAL` and `SUDO_EDITOR`, each `=` and the value, or empty when it isn't set
12. how many arguments follow
13. each argument sudo was started with, the first being sudo itself

The arguments alone don't settle what runs. macOS's sudo looks up a bare command name in the caller's `PATH` and passes that on, `sudo -s` starts the caller's `SHELL`, and its default rules keep `HOME`, `EDITOR` and `VISUAL`. So an app must show these when they matter: say that a command without a full path is picked from folders the agent can change, show the shell that `-s` starts, and say when the command also reads input that isn't shown.

The module doesn't ask at all when sudo runs under another name or from another place than `/usr/bin/sudo`, when one of the six variables is set twice, or when there is no `PATH`.

Numbers are ASCII decimals. Arguments, the user name and the working directory are raw bytes and may not be valid UTF-8. A message is at most 16 KB; past that sudo asks for the password instead. The host ID, the name and the accepted keys come from `/Library/PiedPager/sudo.conf`, which only root can change. `test/sudo/messages.json` has examples every side is tested against.

**The socket.** The module connects to the Unix socket named in its settings, which must belong to the user who ran sudo, and sends one frame: a 4-byte big-endian length, then a 4-byte process ID and the message. Every reply is 65 bytes, a status and 64 bytes that only `1` uses:

- `2`: the phone is being asked. It must arrive within a second of sudo starting to ask, or sudo moves on.
- then `1` and the signature, or `0` for no, within two minutes.
- `0` as the first reply: not a request for the phone.

The module checks the signature itself, over its own copy of the message. Anything else (no reply, a wrong or late signature, a closed socket) leaves sudo to its password step. It closes the socket when it stops waiting, including when the command that ran sudo is gone.
