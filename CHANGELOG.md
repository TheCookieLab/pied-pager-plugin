# Changelog

What changed in each version of the `pied-pager` plugin. Pi shows the new entries after an update.

## 0.12.0 - 2027-01-01

- Remote Sudo: when a command your agent runs stops at sudo, your iPhone shows that exact command and Face ID lets it through. No password is stored or sent; your iPhone signs the command and sudo checks the signature. Start with Computers › Remote Sudo on the iPhone, then `/pager sudo setup` here. `/pager sudo off` takes it out again. It needs a Mac with macOS 14 or later and an app version that shows it, and is part of Pied Pager Plus. Your own sudo in a terminal doesn't change.
- `/pager log` lists how each sudo ended: when, on which device, approved or not, never the command.
- An Apple Watch you allow with `/pager allow` can send prompts and start sessions too, once its app can. A watch has no Face ID, so its prompt key works only while the watch has a passcode and is unlocked on your wrist, and away from your network its prompts ride through its iPhone, signed by the watch. Nothing here trusts a watch until you allow it by name, and iPhones work as before. The wording in `/pager allow`, `/pager prompts` and `/pager projects` says so.

## 0.11.0 - 2026-12-30

- `/pager status` now lists every setting: what it is now, what it is by default, and what that means, under the command that changes it or its key in `config.json`. A port or name edited in the file says it's waiting for a restart.
- `/pager reset` puts settings back to their defaults. It lists what would change and asks first; `/pager reset <setting>` does one and `/pager reset all` does them all. Paired devices stay paired, the ones you allowed stay allowed, and this computer keeps its name unless you ask for that by name.
- `/pager help` groups the commands by what you're doing (start here, your devices, settings, your sessions), and a near miss such as `/pager stauts` is told what it probably meant. Its rows, and the settings in `/pager status`, each fit on one line in a terminal 80 columns wide.
- `/pager unpair <name>` is the listed name for unpairing a device, to match `/pager pair`. `/pager revoke` still works.
- The first agent window you open after installing says where to begin: `/pager pair`. Once per computer, and only while nothing is paired.
- `"pushPreview"` in `config.json` now takes effect at once, in every window, like the other settings.
- Follow through's note about files Git ignores moved from `/pager help` to the moment you start following a task.
- Follow through no longer takes a failing check for a new failure when npm adds its "New version available" notice to the output, so the agent isn't sent back once too often.
- Follow through no longer takes an older merged pull request for the merge of your current work. On a branch name you've used before, a check that only asks whether the pull request is merged would pass on the old one; now it has to compare the commit too, and the agent is told how.

## 0.10.0 - 2026-12-28

- Compact a session from your iPhone. A session that's resting can be told to compact from the phone, with Face ID, like a prompt: the agent sums up the older part of the conversation, as `/compact` does at your desk. The phone shows how full the model's context is (a percentage, nothing more), the session reads "Compacting" until it's done, a prompt sent meanwhile runs right after, and holding Stop cancels it. A session that's working is never cut short: it says it's busy. The terminal says who did it (`📟 iPhone is compacting this session.`) and `/pager log` lists it. Works in Oh My Pi and Pi. Needs an app version with Compact on the Model sheet.
- Switch a session's model from your iPhone. Each session now says which model it runs on and its thinking level, and an iPhone you allowed with `/pager allow` can pick another model you're signed in to here, or another thinking level, with Face ID, like a prompt. It applies to that session only and takes effect at once, mid-run too, the way `/model` does at your desk. The terminal says who did it (`📟 iPhone switched the model to Opus.`), `/pager log` lists it, and a change you make at the keyboard shows up on the phone. Works in Oh My Pi and Pi. Needs an app version with the Model sheet.
- Start a session from your iPhone. An iPhone you allowed with `/pager allow` can open Oh My Pi or Pi in a folder you've worked in here and hand it a first prompt, with Face ID, like any prompt. The session runs in tmux (`brew install tmux`), and its terminal says how to sit down at it: `tmux -L pied-pager attach -t <name>`. The phone picks from folder names; paths stay on this computer, and nothing from the phone is ever part of a command line. Needs an app version with New session.
- `/pager projects` lists the folders your iPhone can start in (wherever an agent ran in the last 90 days) and `/pager projects forget <name>` takes one off. `/pager status` lists the phone-started sessions still open, and `/pager log` shows each start and end.
- A prompt from your iPhone is marked as the phone's from the moment its turn appears, not a moment later.
- `/pager try` sends a practice question, "Tea or coffee?", to your paired iPhone and Apple Watch, the way a real one travels. Pick one and the terminal says where the answer came from; if none comes back in 5 minutes, it says what to check. No agent asks it or sees it, it grants nothing, and it stays out of your history. It needs an app version that labels it as practice (an older app shows it as an ordinary question).
- After pairing, the terminal says what's next: `/pager try`, and, for an iPhone, the one optional command that lets it send follow-up prompts. Pairing still grants nothing by itself.
- Each paired device now learns the label `/pager allow` knows it by, so the app can show a command that picks that device even when two of yours share a name.
- A long reply can be read to the end on your iPhone. Session shows the first 4,000 characters as before, and "Show all" fetches the rest from the window running the session, straight from this computer. It needs an app version that formats replies.
- Someone else on your network can no longer spoil a pairing code by sending wrong ones. Wrong codes now slow down only the device that sends them: ten in a minute, and it waits out the rest of the minute.
- Banners from the App Store app can show the question. Until now a banner sent through Pied Pager's relay said only that something needs your call, because the relay must never read your questions. Now this computer seals the banner's words (the project, this computer and the question's first line, or a finished run's last words) with a key that only it and your iPhone hold; the relay passes the sealed text along and your iPhone opens it. It needs an app version with **Show the question in banners** (Computers › Notifications), which also turns it off per device. `"pushPreview": false` in `config.json` turns it off for this computer, and `/pager push` shows what banners say. `/pager push test` names this computer in its banner when it works.

## 0.9.0 - 2026-12-24

- `/pager follow` now sees a whole task through, not just `npm test`. Say what you want done; the agent lists what has to be true and the command that proves each part, in any language or build system. If it stops before they pass on the final files, it's sent back to what's missing: a check it skipped, a failure to fix, a result an edit put out of date. It stops when nothing new is left to try, or after 20 extra turns, and says what is still open and what it needs from you.
- A followed task can't pass by accident. After you answer one of the agent's questions, it has to bring its list up to date first. An outcome comes off the list, or changes, only when you pick the option that says so; no other answer drops a failing one. And looking up a pull request isn't proof that it's merged: the check has to compare its state.

## 0.8.0 - 2026-12-22

- `/pager follow` sees `npm test` through one task. If the agent edits after the tests passed and stops, it's reminded once to run them again; how it ended shows in Session on your iPhone, and only a failure or an unconfirmed result sends a banner. It asks before it starts, works in Git projects, and is part of Pied Pager Plus. It needs an app version that shows it.
- Session titles drop a stray `</title` that Oh My Pi's titling sometimes leaves on the end.

## 0.7.0 - 2026-12-22

- Oh My Pi's own approval prompts reach your iPhone and Apple Watch. When `tools.approvalMode` makes Oh My Pi ask before a tool runs, the same prompt, with the same choices, shows on your devices; answer wherever you are and the terminal's prompt closes. Pied Pager adds no prompts and no rules of its own: in Oh My Pi's default mode nothing asks, so nothing is sent. Needs Oh My Pi 19.4.3 or newer and an app version that shows approvals (answering them there is part of Pied Pager Plus).
- `/pager log` lists the approvals answered from a device beside the prompts: the tool and the choice, never the command.
- Your devices get a banner when a run of 30 seconds or more finishes, and tapping it on iPhone opens that session. Turn it off per device in the app (Computers › Notifications › When a session finishes), or for this computer with `"finishBannerSeconds": 0` in `config.json`. It needs an app version with that switch. `/pager push` shows which devices listen.
- On your home network, pairing codes leave out addresses that only reach containers on this computer.
- Sessions you start with a skill (`/skill:name`) show their conversation and get a summary on your devices. The skill shows as you typed it; its instructions stay on this computer.
- Session titles leave out terminal-font icons, which phones drew as an empty box.

## 0.6.0 - 2026-12-17

- Pied Pager keeps itself up to date. A few seconds after an agent window starts, it asks npm for the latest version (at most every few hours) and installs it through Oh My Pi or Pi; restart the window to load it. `/pager update` installs the latest right away, and `/pager update notify` or `/pager update off` changes how it works.
- `/pager status` shows the version you're running, and `/pager help` heads its list with it. Both sit above the editor until you press Esc, run `/pager close` or run another `/pager`, so they don't fill your transcript.
- `/pager listen` chooses where your devices reach this computer (Tailscale, your home network, or one address), for every window at once.
- `/pager pair cancel` (or Esc) puts the pairing QR code away.
- Waiting questions show the session's title on your devices.

## 0.5.0 - 2026-12-15

- An iPhone you allow with `/pager allow` can send voice and typed prompts to the sessions running on this computer. Each one needs Face ID and lands in `/pager log`. `/pager prompts off` stops them all at once.

## 0.4.0 - 2026-12-15

- Your devices list every running session with a two-line summary of where it stands (`/pager summaries` to turn them off).
- Several computers paired with one phone add up to one badge count.

## 0.3.0 - 2026-12-13

- First release on npm, for Oh My Pi and Pi.
