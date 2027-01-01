# Pied Pager plugin for Oh My Pi and Pi

When Oh My Pi or Pi has a question, answer from your paired iPhone or Apple Watch. Your computer accepts one reply and closes the question everywhere. You'll see who answered.

- **A joy to use.** A glance tells you who's asking and what. Answer with a tap or your voice, on your wrist or your phone, and get a receipt you can feel.
- **Oh My Pi's `ask`, whole.** One option, several, typed answers and swipe cards, shown as the model wrote them. The model sees exactly the same tool and gets the same result text. Pi gets an `ask` of its own.
- **Private by design.** Signed answers go straight to this computer over Tailscale or your home network. No account, no analytics. The push relay never receives question or answer text it can read.
- **A quick follow-up.** See where a session stands, and send it another prompt from your iPhone once you've allowed that here.

Answering questions is free. Pied Pager Plus adds [Oh My Pi's approval prompts](#approvals-on-your-phone), [Follow through](#follow-through) and alerts while the app is closed.

It works with [Oh My Pi](https://github.com/can1357/oh-my-pi) (OMP) and with [Pi](https://pi.dev), the coding agent OMP grew from. Every OMP and Pi window on the computer shares one set of paired devices, so a phone paired once sees questions from both. Pied Pager is unofficial and not affiliated with either project.

This plugin is open source under the [MIT licence](LICENSE). The iPhone and Watch app and the push relay are not; [piedpager.com](https://piedpager.com) has the app, and [How this repository works](#how-this-repository-works) explains where changes land.

## Quick start

1. Install it with one command (see [Install](#install)) and restart your agent:
   `omp plugin install pied-pager` for Oh My Pi, or `pi install npm:pied-pager` for Pi.
2. Give your phone a way to reach this computer: Tailscale on both, or `/pager listen lan` to use your home network (see [Reaching this computer](#reaching-this-computer)).
3. Type `/pager pair`. A QR code appears above the prompt.
4. Open Pied Pager on your iPhone, tap **Pair a computer**, and scan it. Your Apple Watch comes along through the phone.
5. Type `/pager try`. A practice question, "Tea or coffee?", shows up on your iPhone and Watch. Pick one, and the terminal says so:

```
☕ Coffee it is, answered on David's iPhone. That's the whole trip: this computer asked, your answer came back, and it counted once.
```

That's it. The next time your agent asks you something, the question is in the app too, free to answer. With notifications allowed and Pied Pager Plus (or its 14-day preview), your phone also buzzes while the app is closed. When you answer there, the terminal says so:

```
📟 Answered on David's iPhone. Carrying on!
```

Want to send follow-up prompts from the iPhone as well? That's a separate, optional step: pairing never grants it. The terminal shows the command for it once you've paired (see [Prompts from your iPhone](#prompts-from-your-iphone)).

## How it's built

| Folder | What it is |
| - | - |
| `core/` | Everything that doesn't depend on the agent: the wire protocol, host keys and pairing, the request book that decides answers, the hub that serves devices, the session list and its summaries (`sessions.ts`, `transcript.ts`), push banners, `/pager`, and the race between the terminal and devices. Runs on Bun and on Node.js. |
| `omp/` | The Oh My Pi adapter. It shadows OMP's own `ask` (the model sees exactly the same tool and gets the same result text), turns its HTML form into the wire form, and maps `/pager` onto OMP's UI. |
| `pi/` | The Pi adapter. Pi has no `ask` of its own, so this adds one: a short list of questions, each a pick from options (with a recommendation) or a typed answer. In the terminal it uses Pi's own dialogs. |
| `sudo/` | Remote Sudo's module (C, runs as root inside sudo), its build script and its setup script. |

A new agent needs only a new adapter: turn its question into a `Question` (`core/question.ts`), run its terminal dialog through `raceAsk` (`core/ask.ts`), feed its run events to the `SessionTracker` with a small-model call for summaries (see `omp/sessions.ts`), and give `/pager` a `PagerUI`. Devices need no change.

## Install

Pied Pager is on npm as [`pied-pager`](https://www.npmjs.com/package/pied-pager). Install it through your agent, then restart its windows (in Pi, `/reload` works too).

| | Oh My Pi | Pi |
| - | - | - |
| Install | `omp plugin install pied-pager` | `pi install npm:pied-pager` |
| Update now | `/pager update`, or `omp plugin upgrade pied-pager` | `/pager update`, or `pi update npm:pied-pager` |
| Remove | `omp plugin uninstall pied-pager` | `pi remove npm:pied-pager` |

Using both? Install it in each. They share one set of paired devices, so you pair your phone once.

### Staying up to date

Pied Pager updates itself. Neither agent updates npm plugins on its own (Oh My Pi's auto-update covers marketplace plugins only, and Pi only mentions that updates exist), so a few seconds after a window starts, Pied Pager asks npm for its latest version. When there's a new one, it installs it through the agent's own command (`omp plugin upgrade pied-pager` or `pi update npm:pied-pager`) and says so; restart the window (in Pi, `/reload`) to load it. One check serves every window on the computer for six hours, and only one window installs at a time.

- `/pager update` checks and installs right away, and shows the installer's words if it fails.
- `/pager update notify` only says when a new version is out. `/pager update off` never asks npm. `/pager update auto` goes back to the default. The choice holds for every window on this computer.
- The check is one request to `registry.npmjs.org` for the package's version; it sends nothing about you or your sessions. `PI_OFFLINE` turns it off too.
- A copy run from a checkout never updates itself: `git pull`, then `setup.sh`.

Updating by hand in Oh My Pi? Name the package: a bare `omp plugin upgrade` skips plugins installed from npm. What changed in each version is in [CHANGELOG.md](CHANGELOG.md); Pi shows the new entries after an update.

### From a checkout

Working on Pied Pager itself? One command installs the dependencies and hooks your checkout into every agent it finds (Oh My Pi, Pi, or both). Run it again after every pull; it's safe to repeat.

```bash
/path/to/your/checkout/setup.sh
```

If you installed Pied Pager from npm before, remove that copy first (see above), so `ask` isn't registered twice.

<details>
<summary>Doing it by hand</summary>

Run `bun install` (or `npm install`) in this folder, then:

```bash
omp plugin link /path/to/your/checkout   # Oh My Pi
pi install /path/to/your/checkout        # Pi
```

If you linked the older `omp-extension` folder before, run `omp plugin uninstall pied-pager-omp` first, so `ask` isn't registered twice (`setup.sh` does this for you). To try Pied Pager in Pi for one session only: `pi -e /path/to/your/checkout`.

If the dependencies are missing, `/pager` says so and names the command that fixes it.

</details>

## Use

| Command | What it does |
| - | - |
| `/pager pair` | Shows a QR code (and a typed code) to pair a phone. Scan it with the iPhone Camera or in Pied Pager. The phone then pairs its Apple Watch too, with the watch's own key. The code expires in 10 minutes. Not pairing after all? Press Esc or run `/pager pair cancel`: the QR code goes away and its code stops working. |
| `/pager try` | Sends a practice question ("Tea or coffee?") to your paired devices, the same way a real one travels, to show that it gets there and your answer gets back. No agent asks it and none sees your answer; it stays out of your work and your history. The first answer counts, once. Esc or `/pager try cancel` puts it away, and it puts itself away after 5 minutes, with what to check. Free, like answering any question in the open app. |
| `/pager status` | Shows how things stand: where devices can reach this computer, what's paired, whether push banners are on, and [every setting](#settings) with what it is now and what it is by default. It sits above the editor until you press Esc, run `/pager close` or run another `/pager`, so it doesn't stay in your transcript. |
| `/pager devices` | Lists paired devices, when they paired, which get push banners and which may send prompts. |
| `/pager unpair <name or id>` | Unpairs a device. It stops seeing questions at once. (`/pager revoke`, its older name, still works.) |
| `/pager allow <name>` | Lets a paired iPhone send prompts to your sessions here, by voice or typing. Turns prompts on for this computer if they were off. `/pager disallow <name>` takes it back. If two devices share a name, it lists them as `iPhone (3f2a91c0)` and you allow one by that label. |
| `/pager listen` | Shows which network your devices reach this computer on, and the choices. `/pager listen lan` uses your home network, `auto` goes back to Tailscale (see [Reaching this computer](#reaching-this-computer)). Every window follows within seconds, no restart. |
| `/pager prompts` | Shows who can send prompts. `off` stops every device at once (answering still works); `on` brings back the ones you allowed. |
| `/pager summaries` | Shows how session summaries are written. `on` and `off` turn the small-model calls on or off for every window on this computer. |
| `/pager push` | Shows how banners go out (relay or your own key) and which devices listen. `/pager push setup <AuthKey_KEYID.p8> <TEAMID>` stores your own APNs key; `/pager push test` sends a test banner. |
| `/pager update` | Installs the latest Pied Pager now. `auto` (the default), `notify` or `off` chooses how it updates from then on (see [Staying up to date](#staying-up-to-date)). |
| `/pager reset` | Puts settings back to their defaults. It lists what would change and asks first; `/pager reset <setting>` does just one, and `/pager reset all` does all of them without asking. Paired devices stay paired, and the ones you allowed stay allowed ([more](#settings)). |
| `/pager projects` | Lists the folders your iPhone can start a session in: every folder an agent ran in here in the last 90 days ([more](#start-a-session-from-your-iphone)). `/pager projects forget <name>` takes one off the list. |
| `/pager follow` | Plus: sees one task through until its checks pass ([more](#follow-through)). `off` ends it. |
| `/pager sudo` | Plus, on a Mac: lets your iPhone approve an agent's sudo with Face ID ([more](#remote-sudo)). `setup` shows the one command to run, `off` stops it. |
| `/pager log` | The last prompts that came from your devices, the sessions they started, ended or compacted, the models they switched, any that were refused, the approvals and sudos answered from a device, and each time Follow through sent the agent back. |
| `/pager help` | Lists all of the above by what you're doing, with the version you're running. Esc or `/pager close` puts it away, like the status. A near miss (`/pager stauts`) is told what it probably meant. |

Type `/pager ` to see these subcommands, and pick one with Tab. After `/pager unpair `, `allow ` or `disallow `, Tab offers your paired devices; after `/pager projects forget `, the folders on the list; after `/pager listen `, the choices and this computer's addresses; after `/pager reset `, the settings. The first window you open after installing says where to begin (`/pager pair`), once. `/pager` on its own runs `status`, which looks like this:

```
📟 Pied Pager on Studio Mac

  Reachable at   https://100.101.102.103:47474
  Paired         David's iPhone and Apple Watch Ultra
  Waiting        no questions right now
  Push banners   on (key ABCDE12345) · 1 device listening
  Version        0.11.0
  Host key       853ab585b318981b

Settings, shared by every agent window on this computer

                        Now       Default
  /pager listen         lan       auto      your home Wi-Fi and Tailscale
  /pager prompts        on        off       David's iPhone may send them
  /pager summaries      on        on        written by a small model
  /pager update         auto      auto      new versions install on their own

  Keys in ~/.pied-pager/config.json:
  summaryModel          ""        ""        a small model is picked for you
  pushPreview           true      true      banners quote the question
  finishBannerSeconds   30        30        banner when a longer run finishes
  port                  47474     47474     where your devices connect
  answerWindowSeconds   0         0         questions wait as long as it takes
  launchCommands        not set   not set   finds omp or pi on PATH
  hostName              "Studio Mac"   the name your devices show

Not at their defaults: listen and prompts. /pager reset puts them back, and asks first.
```

Anything that needs your attention shows under it with a ⚠️, along with what to do about it.

In Pi, the terminal question says which of your devices can answer it too, so you know you're free to walk away.

One window serves devices for every OMP and Pi window on the computer, and another takes over when it closes.

### Approvals on your phone

If you run Oh My Pi with approvals on (`tools.approvalMode` set to `always-ask`, `always-ask-cached` or `write`), it asks before a tool runs. Pied Pager passes that same prompt to your devices: the heading, the command or path, and Oh My Pi's own choices. Answer on the iPhone or the Watch and the terminal's prompt closes with `📟 Approve on iPhone. Off it goes!`; answer in the terminal and the card on your phone closes.

Pied Pager only mirrors. It never adds a prompt, never hides one, and keeps no list of commands: what needs approval is Oh My Pi's call, set in Oh My Pi. In the default mode (`yolo`) nothing asks, so nothing reaches your devices. Prompts Oh My Pi lets only the terminal answer (a provider's safety check, a restricted folder) stay in the terminal.

- Needs Oh My Pi 19.4.3 or newer. Pi has no approval prompts of its own.
- The prompt's text goes straight to your paired devices, never through Pied Pager's relay; a banner says only that something is waiting, or names the project and the tool (with your own APNs key, or [sealed](#push-banners) for the App Store app).
- Each approval answered from a device lands in `/pager log` and `audit.jsonl`: the tool and the choice, never the command.
- Answering approvals in the app is part of Pied Pager Plus. Without it the prompt simply stays in your terminal.

### Remote Sudo

When a command your agent runs stops at sudo, your iPhone shows that exact command, and Face ID lets it through. No password is stored or sent: your iPhone signs the command, and sudo checks the signature itself. Needs a Mac with macOS 14 or later, an iPhone with Face ID or Touch ID, and Pied Pager Plus.

**Turn it on**

1. On your iPhone, open **Computers › Remote Sudo** and tap **Set up**. That makes a key that never leaves the iPhone, and shows its code.
2. Run `/pager sudo setup` in an agent window here. It shows one short command; paste it into Terminal and type your password. (The details, such as the iPhone's key, are in `sudo-setup` in Pied Pager's folder, which the command runs.)
3. The command shows a code too. Type `yes` only if it's the one on your iPhone.

**What to know**

- It covers sudo your agent runs. Your own sudo in a terminal asks for your password, as always.
- Read before you approve. The card shows every argument, who it runs as and the folder. It says so when part of what will run isn't shown, such as a script's contents.
- One approval may cover other sudo commands in the same step for about 5 minutes. That's sudo's own memory, and Pied Pager leaves it as you have it.
- You get two minutes. Deny, or don't answer, and sudo fails for the agent just as it does without Pied Pager. After two denials in a row, the iPhone isn't asked for two minutes.
- Pied Pager adds no prompts and keeps no list of commands. What sudo lets through, `sudo -n` included, never reaches your iPhone.
- The command goes straight to your iPhone, never through Pied Pager's relay. `/pager log` keeps when, which device and how it ended, never the command.
- Setting up Face ID again erases the key. Do the three steps once more.

**What it changes on your Mac:** one line in `/etc/pam.d/sudo_local`, Apple's place for additions to sudo, and a folder, `/Library/PiedPager`, with the module sudo loads and its settings. Only root can change them, setup checks that the module is signed by us, and if sudo doesn't work afterwards it puts everything back. The source is in [`sudo/`](sudo), and [docs/protocol.md](docs/protocol.md#remote-sudo) says exactly what is signed.

**Turn it off:** `/pager sudo off` stops asking your iPhone at once, and shows the command that removes the line and the folder. Run that command before you uninstall Pied Pager.

<details>
<summary>If sudo itself stops working</summary>

Sudo says `unable to initialize PAM` when that line names a module that's gone, for example after someone deleted `/Library/PiedPager` by hand. Take the line out, and sudo asks for your password again. This asks for an administrator's password in a window, without using sudo:

```bash
osascript -e "do shell script \"sed -i '' '/# pied-pager/d' /private/etc/pam.d/sudo_local\" with administrator privileges"
```

If that doesn't work either, start the Mac in Recovery, unlock the disk in Disk Utility if it asks, open **Utilities › Terminal** and run:

```bash
sed -i '' '/# pied-pager/d' /Volumes/*/private/etc/pam.d/sudo_local
```

</details>

### Sessions on your phone

Your devices also list every OMP and Pi window's session, with what it's doing ("running tests, 2 min") and a two-sentence summary of where it stands. When a run settles, a small model writes the summary from a short digest: the prompts, the agent's last reply and the names of tools and files, never tool output. On OMP that's your `tiny` role (or `smol`); on Pi, the cheapest model you're signed in to for that session's provider. Set `"summaryModel": "provider/id"` in `config.json` to pick one, or `/pager summaries off` to make no calls at all (rows then show the first sentence of the agent's last reply). A summary costs a fraction of a cent, and there are at most 200 a day.

### Follow through

Say what you want done, and leave. `/pager follow` sees one task through: the agent works out what done means, picks the checks that prove it, and if it stops before they pass it's sent back to exactly what's missing. Part of Pied Pager Plus; the app tells this computer how long yours lasts.

Run it before your prompt (or while the agent works) and confirm. Then ask for the outcome, such as "Fix CSV imports so quoted commas work without breaking older files."

- The agent lists each outcome with the command that proves it, from your request, the project's instructions, its tests, build and CI. A project without tests gets a small one, or a script that exercises the feature.
- Only the real result of that command counts, run as listed and on its own, with no edit since. The agent can't report a pass itself, trade a check that has run for an easier one or drop an outcome you didn't take out. An outcome whose check can't prove it stays open.
- It goes back to work while there's something new to try. The same failure on the same files, or on four versions of them, ends it, and so do 20 extra turns (Oh My Pi stops at 8 in a row). Each costs a turn of your agent.
- Your answers count. After one, the agent has to bring its list up to date or say nothing changes; until it does, the task isn't a pass. An outcome comes off, or changes, only when you pick the option that says so ("Take out: The app still builds"). A changed one needs a fresh result. Any other answer leaves every outcome where it was.
- It's never sent back after Stop, a new prompt or a refused permission, or while a goal or loop has the agent. A question it asks you comes to your devices as usual, and your answer carries the task on.
- It gets no new permissions. It commits, pushes or opens a pull request only if you asked for that. If you did, CI counts once the work is pushed to its own branch, and CI that's still running keeps the task open. Looking a pull request up proves nothing by itself: for a merge the check has to compare both its state and its commit, so an older merged pull request from a branch of the same name doesn't count.

How it ended shows in Session on your iPhone. A pass stays quiet; anything else also sends the ordinary finish banner.

The folder needs a Git repository without submodules, because Git is how changes are noticed:

- Files your checks write look like a change during the run unless Git ignores them. Put coverage and the like in `.gitignore`.
- Ignored files aren't compared, so a changed `.env` or `node_modules` can leave a pass looking current.

Commands, output, folders and file contents stay on this computer. Your devices get the agent's sentence for each outcome, how it stands, and what a blocked one needs from you.

### Prompts from your iPhone

You can also talk to a running session from the iPhone: open it, tap the mic, say what's next, and send. A prompt from your phone can do whatever one typed here can, including running commands, so it takes more than pairing:

- `/pager allow <name>` at the computer, once per iPhone. Pairing again, or a new prompt key on the phone, needs it again.
- Face ID on the phone. Each prompt carries a second signature from a key the iPhone's Secure Enclave uses only after Face ID; one look covers a few minutes of prompts to that computer.
- A direct route. Prompts go straight to this computer over Tailscale or your network, never through Pied Pager's relay.

An Apple Watch can do the same once you allow it by its own name: `/pager allow <name>` is a step for each device, and allowing the iPhone doesn't cover its watch. A watch has no Face ID, so its prompt key lives in the watch's Secure Enclave, exists only while the watch has a passcode, and signs only while the watch is unlocked on your wrist. Away from your network the watch hands its signed prompt to its iPhone, which carries it here unchanged; this computer checks the watch's signatures either way.

Every prompt shows up in the session's terminal (`📟 Prompt from iPhone: …`) and in `/pager log`, and lands in `audit.jsonl` in Pied Pager's folder. It arrives as plain words: a leading `/` or `!` is never run as a command. At most 10 a minute and 60 an hour per device. `/pager prompts off` stops all of them at once.

Sessions that end stay listed, greyed out, for 30 days, in `sessions/` under Pied Pager's folder.

### Start a session from your iPhone

No window open for the thing you just thought of? An iPhone you allowed can start one: pick a folder, say the first prompt, and Oh My Pi or Pi starts there with it. It's free, and it takes exactly what a prompt takes: `/pager allow`, Face ID, and a direct route. An allowed Apple Watch can start one too, under the same check as its prompts.

- **Where.** Only in folders an agent already ran in on this computer in the last 90 days (the latest 50). `/pager projects` lists them and `/pager projects forget <name>` drops one. The phone picks from names; folder paths never leave this computer, and a phone can't name a path.
- **How.** The session runs in [tmux](https://github.com/tmux/tmux), detached, on a socket of Pied Pager's own, so it stays apart from your own tmux. tmux has to be installed (`brew install tmux`), and one agent window has to be open on this computer to take the request. Nothing from the phone is ever part of a command line: tmux gets the agent's path and a one-time id, and the new session collects its prompt from Pied Pager on this computer.
- **At your desk.** The session's terminal says `📟 Started from iPhone. At your desk: tmux -L pied-pager attach -t pp-<folder>-<id>`. `/pager status` lists the ones still open with that command, and `/pager log` shows each start and end.
- **Limits.** Five phone-started sessions open at a time, and starts count toward the same 10 a minute and 60 an hour as prompts. The phone can end a session it started, which closes its tmux window; it can't end one you started at the desk. A session that hasn't taken its prompt within 30 seconds is closed and the phone hears it didn't start.

The agent starts the way typing `omp` or `pi` in that folder would. To start it another way (a full path, extra flags), set `launchCommands` in `config.json`.

### Switch a session's model from your iPhone

Each session shows the model it runs on and its thinking level, and an iPhone you allowed can change either: tap the model on the session, pick another you're signed in to here, or another thinking level. It's free, and it takes what a prompt takes: `/pager allow`, Face ID, and a direct route.

- **Which models.** The ones Oh My Pi or Pi already lists for you on this computer. The phone gets each model's provider, id and name, and nothing else: no keys and no prices. Signing in to a provider stays at your desk.
- **When.** At once, mid-run too, the way `/model` works at the keyboard: the agent's next step uses the new model. A thinking level the model doesn't offer lands on the nearest one it does.
- **How far.** That session only. What a new window starts on stays as you set it.
- **At your desk.** The terminal says `📟 iPhone switched the model to Opus.`, `/pager log` lists every change and refusal, and a model you pick at the keyboard shows up on the phone. Changes count toward the same 10 a minute and 60 an hour as prompts.

### Compact a session from your iPhone

A long session fills its model's context, and every prompt after that costs more and remembers less. From the same sheet as the model, an iPhone you allowed can tell a session that's resting to compact: the agent sums up the older part of the conversation, exactly as `/compact` does at your desk, and carries on from the summary. It's free, and it takes what a prompt takes: `/pager allow`, Face ID, and a direct route.

- **Only while it rests.** At the keyboard `/compact` cuts a run short. From the phone a session that's working, or waiting on a question, just says it's busy.
- **How full it is.** The phone shows the share of the model's context in use, as a percentage. That number is all it gets: no token counts, no cost.
- **While it compacts.** The session reads "Compacting" on your devices. A prompt you send meanwhile waits and runs right after; holding Stop cancels the compaction and nothing is lost. What you read on the phone stays as it was: compacting changes what the agent keeps in mind, not the conversation.
- **What it costs.** One summary call, the same one `/compact` makes: to the session's own model, or the one your agent's settings choose for this. A session that's too short to compact says so and makes no call.
- **At your desk.** The terminal says `📟 iPhone is compacting this session.`, and `/pager log` lists every compaction and refusal. They count toward the same 10 a minute and 60 an hour as prompts.

## Reaching this computer

Devices connect straight to the computer, never through a relay. `/pager listen` picks the network:

| `/pager listen …` | Devices reach this computer |
| - | - |
| `auto` (default) | Over Tailscale when it runs, from anywhere. Without Tailscale, only this computer can connect. |
| `tailscale` | Over Tailscale only. |
| `lan` | On every network here: your home Wi-Fi, and Tailscale too. Docker, VM and other container bridges are left out, since a phone can't reach them. |
| `loopback` | Only from this computer (the iOS Simulator). |
| an IP address | On that one address of this computer. |

The window that serves devices follows a change within seconds, and so does every other window, with no restart. It also notices on its own when Tailscale starts or the computer's address changes. A device keeps the addresses it paired with, so after moving to a network it never paired on, pair it again with `/pager pair`.

Tailscale is the recommended way, because it also works away from home. Either way, devices connect over HTTPS and trust only this computer's own key, which they pin when they pair, and every answer is signed, so nobody can read the questions or answer for you.

## Settings

Every setting lives in `config.json` in Pied Pager's home (`~/.pied-pager`, or `~/.omp/pied-pager` on computers set up before Pi support, or `$PIED_PAGER_HOME`), and every agent window on the computer shares it. `/pager status` lists them all, each with what it is now, what it is by default and what that means.

Four have a command, which shows the choices and changes the setting for every window at once:

| Command | Default | Saved as |
| - | - | - |
| `/pager listen <where>` | `auto` | `listen` |
| `/pager prompts on\|off` | `off` (`/pager allow` turns it on) | `prompts` |
| `/pager summaries on\|off` | `on` | `summaries` |
| `/pager update auto\|notify\|off` | `auto` | `updates` |

The rest are keys you edit in `config.json`:

| Key | Default | Meaning |
| - | - | - |
| `port` | `47474` | The device port. Windows coordinate on the next port, on loopback only. Devices save it when they pair. |
| `hostName` | computer name | The name devices show. |
| `summaryModel` | `""` | The model that writes session summaries, as `provider/id`. Empty picks a small one for you. |
| `answerWindowSeconds` | `0` | OMP only: used when OMP's `ask.timeout` cannot be read. Pi's `ask` waits for as long as it takes. |
| `pushPreview` | `true` | Push banners show the question. `false` says only that something needs your call, and seals nothing for the relay. |
| `finishBannerSeconds` | `30` | How long a run must take to be worth a banner when it finishes. `0` turns these banners off for this computer. |
| `launchCommands` | none | How to start each agent for a session your iPhone starts, as a list of arguments: `{"omp": ["/opt/homebrew/bin/omp"], "pi": ["pi", "--thinking", "high"]}`. Without it, `omp` and `pi` are looked up on `PATH`. |

A window reads most of these each time it needs them. The name, the port and `answerWindowSeconds` are the exceptions: a window keeps the ones it started with, and `/pager status` says so until you restart it.

`/pager reset` puts settings back to their defaults. On its own it lists what would change and what that means (a device can't prompt while prompts are off; devices paired on another port have to pair again), then asks. `/pager reset <setting>` does one, by the name in the tables above, and `/pager reset all` does every one without asking. Paired devices, the ones you allowed, your APNs key, the folder list and Remote Sudo (`/pager sudo off` ends that) are not settings, and stay. The name is left alone too unless you ask for it (`/pager reset hostName`): it was the computer's name on the day Pied Pager first ran, and that can drift with the network.

## When something's off

| You see | Try |
| - | - |
| ⚠️ Tailscale isn't running | Start Tailscale on this computer and on your iPhone; Pied Pager notices within seconds. Or run `/pager listen lan` to use your home network. |
| ⚠️ Port 47474 is already taken | Another program holds the port. Close it, or set another `port` in `config.json`. |
| 📵 Your phone can't reach this computer yet | Run `/pager status`: the ⚠️ lines under it say why. |
| The app says it couldn't reach a home-network address | Is the phone on the same Wi-Fi, and is Local Network on for Pied Pager (Settings › Privacy & Security › Local Network)? On Linux, a firewall may hold the port shut: `sudo ufw allow 47474/tcp`. Some guest networks keep devices apart; Tailscale gets around that. |
| ⌛ The pairing code ran out | Codes last 10 minutes. `/pager pair` makes a fresh one. |
| The phone pairs but never gets questions | Run `/pager try`: it sends a practice question and, if no answer comes back, says what to check. Is the phone on Tailscale (or the same network)? Is the window that served it still open? Another window takes over when it closes. |
| The practice question shows in the app, but no banner rang | Banners need notifications allowed in the app (Computers › Notifications), and, with the app closed, Pied Pager Plus or its free preview. The open app shows every question for free. |
| It works at home but not when you're out | Your home network stops at the door. Turn Tailscale on on this computer and the phone, run `/pager listen tailscale`, then `/pager try` with the phone on cellular. Pied Pager never switches networks for you. |
| 🔐 Remote Sudo needs repair | `/pager sudo` says what's wrong. `/pager sudo setup` shows the command that puts it right. |
| `sudo: unable to initialize PAM` | See "If sudo itself stops working" under [Remote Sudo](#remote-sudo). |
| 📟 pager off, in the status bar | Pied Pager couldn't start. `/pager status` says why. Questions still work in the terminal. |

## Push banners

This computer pages your iPhone (and, through it, your Apple Watch) when a question arrives, even with the app closed, and keeps the app badge at the number of open questions. Two ways:

- **App Store app:** nothing to set up here. When you allow notifications, the app signs up with Pied Pager's push relay (part of Pied Pager Plus) and hands this computer a relay credential. The relay gets only the badge and opaque ids, never the question, the project or this computer's name in a form it can read. For the banner to show the question anyway, this computer seals the banner's words with a key your iPhone made for this pairing and sent here directly (AES-256-GCM, every sealed banner the same size); the relay passes the sealed text along, and the app opens it on your iPhone. The app's **Show the question in banners** switch (Computers › Notifications) and `pushPreview` here turn that off, and then a relayed banner says just that something needs your call. What the relay keeps is in the [privacy policy](https://piedpager.com/privacy). `PIED_PAGER_RELAY_URL` points the plugin at another relay, such as staging.
- **Building from source:** this computer talks to Apple Push Notification service directly with your own Apple Developer key, and banners preview the question. Setup takes three steps: see [docs/push-setup.md](docs/push-setup.md). A computer with its own key always uses it.

A session that finishes a run of 30 seconds or more sends a banner too, through the same two ways, and tapping it opens that session. It stays quiet when the session is waiting on a question, when you stopped the run from a device, or when more work starts within 5 seconds. Each device has its own switch: **When a session finishes**, under Computers › Notifications in the app.

## Develop

```bash
bun run gate               # everything below, as one pass/fail: run it before every push
bun run test               # unit tests: no ports, no child processes, about a second
bun run test:integration   # the hub over loopback HTTPS, setup.sh, and a real Pi on Node.js (about 6 seconds)
bun test                   # both
bun run typecheck
PIED_PAGER_NODE_SERVERS=1 bun run test:integration   # the hub on the Node.js servers Pi uses
```

Tests are split by what they touch. `test/unit` runs in-process against fakes (a fake bridge for `/pager`, a fake sender for push, fake dialogs for Pi), so it stays fast enough to run on every save. `test/integration` keeps only what a fake can't prove: devices pairing and answering over the real HTTPS hub, leader election between processes sharing one home, the file lock across processes, `setup.sh`, and Pied Pager loaded by a real Pi, both from the checkout and from the packed npm package. Waits (`core/timing.ts`) are injected, so no test sits through a real second.

The wire protocol is in [docs/protocol.md](docs/protocol.md): enough to write your own device client, and `test/helpers.ts` holds a reference one.

### Follow through on a real model

`bun dev/follow-trial.ts omp 10 omp` (or `pi`) gives a real agent ten small requests in throwaway projects whose instructions ask for a regression test and a build, follows each one and prints what it listed, ran and how it ended. It uses your own model and sign-in, so it costs real calls.

### End-to-end tests

A suite of scenarios (`dev/scenarios.ts`) that runs the whole path an agent's question takes: one choice with a Recommended option you don't take, pick-several, a typed answer, your own "Other" answer, a three-question form, long context with code, swipe cards, a question that changes while it's open, and three ways a question closes without you (the agent gives up, the computer answers first, the answer window runs out). Each question says on the device what to pick, and the run checks what came back to the agent.

```bash
bun run e2e                    # host + relay: automatic, nobody needs a phone (about 5 seconds)
bun run e2e host               # a throwaway computer on loopback and a simulated iPhone: every scenario,
                               # plus forged signatures, replays, stale revisions, wrong codes, oversized
                               # bodies, a followed task with a late edit and one whose recheck fails,
                               # and a check that relayed pushes carry no question text or names
bun run e2e relay              # the staging relay through the plugin's own client, APNs included
                               # (a made-up token, so no phone rings); `relay production` to aim at production
bun run e2e devices [ids…]     # your real paired iPhone and Watch: answer on the device
bun run e2e list               # the scenarios
```

The `host` stage also runs in the gate. The others talk to real services, so they run by hand.

Inside an agent window, `/pager debug` does the same as `e2e devices`, once you start the window with `PIED_PAGER_DEBUG=1` from a checkout. It isn't in the npm package (`dev/` and `scripts/` are left out of `files`) and `/pager` doesn't mention it without the variable.

```text
/pager debug run                          the whole suite, one question at a time
/pager debug run pick typed               some of it
/pager debug ask "Which database?" "Postgres*,SQLite" "Anything else?"
                                          your own: star the option you'll pick (star several for
                                          pick-several); a question with no options takes typed text
/pager debug stop
```

Debug questions go out like any `ask`, so push banners go through whichever relay each device signed up with (production, for TestFlight and App Store builds). They page only your own devices and count against each device's own relay rate limit, so they open no door a plugin checkout didn't already have. Ad-hoc asks are capped at 8 questions of 12 options, and one run at a time.

## Release

Releases reach npm in one of two ways, gated by the same checks as every change: from a maintainer's computer, with the steps below, or through GitHub Actions. There, the merged version bump of step 1 is enough: a workflow in the private repository tests the package, tags it, syncs the public mirror and uploads it, and a maintainer approves it on npm with 2FA before anyone can install it. Pull requests aren't checked on hosted CI. The steps below run in the private repository the plugin is developed in (see [How this repository works](#how-this-repository-works)), where it lives in `plugin/`.

1. In a PR, bump `version` in `package.json` (semver, independent of the app's version), rename `## Unreleased` in `CHANGELOG.md` to `## <version> - <date>`, and merge it. Installed copies pick up the release on their own within hours (see [Staying up to date](#staying-up-to-date)), so a release reaches everyone quickly: keep each one working with the app versions people have.
2. On an up-to-date, clean `main`, signed in to npm (`npm login`), run `plugin/scripts/publish.sh`. It checks the branch, the tree, that the version is new and that `CHANGELOG.md` has a section for it. Then `npm publish` runs the gate (`prepublishOnly`) and asks for your npm one-time code. Once the package is published, the script tags the commit `plugin-v<version>` and pushes the tag.

3. The script then syncs the public mirror (`scripts/mirror-plugin.sh`, below), so the new `vX.Y.Z` tag appears there.

`plugin/scripts/publish.sh --dry-run` does every check and an `npm publish --dry-run`, and tags nothing.

The package holds only `core/`, `docs/`, `omp/`, `pi/`, `sudo/`, this README, the changelog and the licence. Both harnesses run the TypeScript as it is, so there's no build step, with one exception: Remote Sudo's module, `sudo/pam_piedpager.so`. It is built and signed on a Mac with `sudo/build.sh` and committed, so a release can run anywhere. After a change to its source, run that again and commit both files it makes; a release stops when they don't match. The harness SDKs and `typebox` are optional peer dependencies: each agent supplies its own copy, so installs don't pull a second Oh My Pi or Pi.

## How this repository works

Pied Pager is built in one private repository that holds the iPhone and Watch app, the push relay, the website and this plugin. The public [pied-pager-plugin](https://github.com/TheCookieLab/pied-pager-plugin) repository is a mirror of its `plugin/` folder, history included, updated on every npm release: each `vX.Y.Z` tag there is the code sent to npm as that version.

- **Issues** are welcome there: bugs, rough edges, and ideas for other agents.
- **Pull requests** are welcome too. They aren't merged in the mirror, since the next sync would overwrite them; a maintainer applies the change in the private repository, with you credited as co-author by your GitHub noreply address, and it arrives in the mirror with the next release.
- **Security problems:** please email support@piedpager.com instead of opening an issue.

Run `bun run gate` before you send a change; it's the same check every change passes before it ships.

For maintainers: `scripts/mirror-plugin.sh` (in the private repository, next to `plugin/`) rebuilds the mirror from `main` and pushes it. Rebuilding gives the same commits every time, so a sync only ever adds commits and never rewrites what's public. A pull request from the mirror comes back with `git am --directory=plugin` on a branch here.
