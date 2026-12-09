# Pied Pager plugin for Oh My Pi and Pi

When your coding agent asks you something, the question also reaches the iPhone and Apple Watch you paired with this computer. Answer wherever you are. The first answer wins, and the terminal dialog closes by itself when a device answers.

It works with [Oh My Pi](https://github.com/can1357/oh-my-pi) (OMP) and with [Pi](https://pi.dev), the coding agent OMP grew from. Every OMP and Pi window on the computer shares one set of paired devices, so a phone paired once sees questions from both. Pied Pager is unofficial and not affiliated with either project.

## How it's built

| Folder | What it is |
| - | - |
| `core/` | Everything that doesn't depend on the agent: the wire protocol, host keys and pairing, the request book that decides answers, the hub that serves devices, push banners, `/pager`, and the race between the terminal and devices. Runs on Bun and on Node.js. |
| `omp/` | The Oh My Pi adapter. It shadows OMP's own `ask` (the model sees exactly the same tool and gets the same result text), turns its HTML form into the wire form, and maps `/pager` onto OMP's UI. |
| `pi/` | The Pi adapter. Pi has no `ask` of its own, so this adds one: a short list of questions, each a pick from options (with a recommendation) or a typed answer. In the terminal it uses Pi's own dialogs. |

A new agent needs only a new adapter: turn its question into a `Question` (`core/question.ts`), run its terminal dialog through `raceAsk` (`core/ask.ts`), and give `/pager` a `PagerUI`. Devices need no change.

## Install

Run `bun install` (or `npm install`) in this folder once, then:

**Oh My Pi**

```bash
omp plugin link /path/to/pied-pager/plugin
```

Then restart OMP. If you linked the older `omp-extension` folder before, run `omp plugin uninstall pied-pager-omp` first, so `ask` isn't registered twice.

**Pi**

```bash
pi install /path/to/pied-pager/plugin
```

Then restart Pi (or run `/reload`). To try it for one session only: `pi -e /path/to/pied-pager/plugin`.

## Use

| Command | What it does |
| - | - |
| `/pager pair` | Shows a QR code (and a typed code) to pair a phone. Scan it with the iPhone Camera or in Pied Pager. The phone then pairs its Apple Watch too, with the watch's own key. The code expires in 10 minutes. |
| `/pager devices` | Lists paired devices. |
| `/pager revoke <name or id>` | Unpairs a device. It stops seeing questions at once. |
| `/pager status` | Shows where devices can reach this computer, and whether push banners are on. |
| `/pager push` | Shows push setup and which devices listen. `/pager push setup <AuthKey_KEYID.p8> <TEAMID>` stores your APNs key; `/pager push test` sends a test banner. |

Type `/pager ` to see these subcommands, and pick one with Tab. After `/pager revoke `, Tab offers your paired devices. `/pager` on its own runs `status`.

One window serves devices for every OMP and Pi window on the computer, and another takes over when it closes.

## Reaching this computer

Devices connect straight to the computer; there is no relay yet. Settings live in `config.json` in Pied Pager's home: `~/.pied-pager`, or `~/.omp/pied-pager` on computers set up before Pi support, or `$PIED_PAGER_HOME`.

| Key | Default | Meaning |
| - | - | - |
| `listen` | `"auto"` | `auto` uses Tailscale when it runs and stays on this computer otherwise. `tailscale` and `loopback` do what they say. `lan` uses every network. An IP address uses that one. |
| `port` | `47474` | The device port. Windows coordinate on the next port, on loopback only. |
| `hostName` | computer name | The name devices show. |
| `answerWindowSeconds` | `0` | OMP only: used when OMP's `ask.timeout` cannot be read. Pi's `ask` waits for as long as it takes. |
| `pushPreview` | `true` | Push banners show the question. `false` says only that something needs your call. |

Tailscale is the recommended way, because it also works away from home. Either way, devices connect over HTTPS and trust only this computer's own key, which they pin when they pair, and every answer is signed, so nobody can read the questions or answer for you.

## Push banners

With an Apple Developer Program key, this computer pages your iPhone (and, through it, your Apple Watch) when a question arrives, even with the app closed, and keeps the app badge at the number of open questions. It talks to Apple Push Notification service directly; nothing else sits in between. Setup takes three steps: see [docs/omp-watch/push-setup.md](../docs/omp-watch/push-setup.md).

## Develop

```bash
bun test           # core, both adapters, and end to end against a real Pi on Node.js (test/pi-e2e)
bun run typecheck
PIED_PAGER_NODE_SERVERS=1 bun test   # the same suite with the Node.js servers Pi uses
```

The wire protocol is in [docs/omp-watch/protocol.md](../docs/omp-watch/protocol.md).
