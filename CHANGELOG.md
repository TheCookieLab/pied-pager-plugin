# Changelog

What changed in each version of the `pied-pager` plugin. Pi shows the new entries after an update.

## 0.7.0 - 2026-12-22

- Your devices get a banner when a run of 30 seconds or more finishes, and tapping it on iPhone opens that session. Turn it off per device in the app (Computers › Notifications › When a session finishes), or for this computer with `"finishBannerSeconds": 0` in `config.json`. It needs an app version with that switch. `/pager push` shows which devices listen.
- On your home network, pairing codes leave out addresses that only reach containers on this computer.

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
