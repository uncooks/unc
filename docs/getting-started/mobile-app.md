---
description: "Install the unc web app on your phone as a Progressive Web App and turn on push, to approve plans, answer questions and review tasks on the go."
---

# Mobile app

The unc web app installs as a **Progressive Web App**. Add it to your phone's Home Screen and it launches standalone, full-screen and without browser chrome, on a layout tuned for a narrow viewport. That is what makes approving a plan, answering a question, or reviewing a task from your phone bearable.

## Install it

**iOS, in Safari:** open the app, tap **Share → Add to Home Screen**, then launch it from the new icon. Web push on iOS works only from this installed copy, never from the Safari tab.

**Android and desktop, in a Chromium browser:** use the **Install app** prompt in the address bar or the browser menu.

Installability comes from the web manifest and an Apple touch icon, so no service worker is needed to install one. unc registers a minimal service worker anyway, to deliver push notifications. Offline caching is deliberately out of scope, because the app needs a live connection to the control plane.

## Turn on push

Push notifications are the reason to install on your phone. You get pinged when a task needs you, even with the app closed: questions, plan approvals, and tasks ready for review. unc sends a push 5 minutes after the notification, unless you dealt with it in the app first. See [Notifications](/reference/settings#notifications).

1. Open the installed app. iOS Safari subscribes only from an app added to the Home Screen.
2. In Profile settings, open **Notifications** and click **Enable on this device**.
3. Allow notifications when the browser asks. If you deny it, turn notifications back on in the browser's site settings.

Each device subscribes on its own. **Registered devices** lists every subscribed browser. Remove one to stop sending push to it. A browser without the Push API can't subscribe. If the server has no VAPID keys, push is off for everyone until an admin sets them. See [Web Push](/reference/configuration#web-push).
