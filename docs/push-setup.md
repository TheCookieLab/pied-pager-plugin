# Turning on push banners 📟

Pied Pager can page your iPhone the moment Oh My Pi asks you something, even when the app is closed: a banner, a sound, and a badge counting the questions still waiting. When your phone is in your pocket, iOS hands the banner to your Apple Watch too.

This guide is for builds from source. With the App Store app, banners come through Pied Pager's push relay and need no setup on your computer.

Here your computer talks to Apple Push Notification service (APNs) directly with your own key, so this needs a paid Apple Developer Program membership. Three one-time steps, about ten minutes.

## What works before this

- The app asks for notification permission after you pair a computer (or tap **Computers → Notifications**).
- While Pied Pager is open, the app icon badge counts open questions, and banners for questions answered elsewhere clear themselves.
- A build without push (one signed with a free Personal Team and the setting cleared) can't receive pushes. The **Notifications** row then says "Badge is on", and everything else works as before.

## 1. Create an APNs key

Once your membership is active:

1. Go to [developer.apple.com/account](https://developer.apple.com/account) → **Certificates, IDs & Profiles** → **Keys** → **+**.
2. Name it something like `Pied Pager push`, tick **Apple Push Notifications service (APNs)**, and click **Configure**.
3. Choose **Team Scoped** and, if offered, **Sandbox & Production**. (If you have to pick one, pick **Sandbox**: builds you install from Xcode use the sandbox.)
4. **Continue**, **Register**, then **Download**. You get `AuthKey_XXXXXXXXXX.p8`, and Apple lets you download it only once. The ten characters after `AuthKey_` are the Key ID.
5. Note your **Team ID**: the ten-character code under **Membership details**.

New keys can take 10 to 15 minutes before Apple accepts them.

## 2. Give the key to your computer

In any Oh My Pi window on the computer that asks you questions:

```text
/pager push setup ~/Downloads/AuthKey_XXXXXXXXXX.p8 YOURTEAMID
```

The key is copied to `apns.json` in Pied Pager's home, `~/.pied-pager` (or `~/.omp/pied-pager` on hosts set up before Pi support), readable only by you, so every OMP and Pi window on the computer can page you. If you renamed the file, add the Key ID at the end. `/pager push` shows what's set up and which devices are listening.

## 3. Build the app with your paid team

Push needs the `aps-environment` entitlement, which the project turns on by default (the build setting `PIED_PAGER_PUSH_ENTITLEMENTS` points at `Config/PiedPager-Push.entitlements`). A Personal Team can't sign it, so the app must be signed by your paid team:

1. In Xcode, select the **PiedPager** target → **Signing & Capabilities**, and set **Team** to your paid team. If its Team ID differs from the project's `DEVELOPMENT_TEAM`, Xcode updates it.
2. Build and install as usual, or from the command line:

   ```bash
   xcodebuild -project PiedPager.xcodeproj -scheme PiedPager -destination 'id=<your iPhone UDID>' -allowProvisioningUpdates
   ```

3. Open Pied Pager. **Computers → Notifications** should say **Paging is on**.

With automatic signing, Xcode turns on Push Notifications for the app's ID the first time it builds with the entitlement.

Still on a free Personal Team? Build with `PIED_PAGER_PUSH_ENTITLEMENTS=` (empty) and `PIED_PAGER_FACE_ENTITLEMENTS=Config/PiedPagerWatch.entitlements` on the `xcodebuild` command line, or change both settings in **Build Settings**. The app then signs without push and the badge still works while it runs. Every build you install replaces the last one, so a build made this way turns paging off until you install one with push again.

If you update the Oh My Pi plugin, quit and reopen every OMP window (`omp -c` picks each conversation back up). A window started before the update keeps serving the old version to your phone.

## 4. Say hello

```text
/pager push test
```

Your phone should chime with "🎵 Testing, testing… 1, 2, 3". Then lock it and let Oh My Pi ask you something.

## Good to know

- **What the banner says:** the project, the computer, and the question's first line, the same line the app's list shows. With your own key those words go to Apple as they are; only banners sent through Pied Pager's relay are sealed for your iPhone. To keep questions off Apple's servers and your lock screen, set `"pushPreview": false` in `config.json` in that same home; banners then just say something needs your call.
- **Badge:** each computer sends the number of questions open on it. With several computers, the app corrects the total when you open it.
- **Sandbox or production:** the app tells your computer which APNs environment to use from how it was signed, so a Release build installed from Xcode still pages through the sandbox, and TestFlight or App Store builds use production.
- **Answered elsewhere:** when you answer in the terminal or another device, the badge updates quietly, without a sound.
- **Something's off?** `/pager status` shows the last push problem in plain words, like a wrong Team ID or a token Apple no longer accepts. A stale device token is dropped and the app registers again the next time it opens.
