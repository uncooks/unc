/* Push-only service worker — no fetch handler to avoid interfering with the PWA. */

/** Message the page listens for to route a notification tap client-side. */
var NAVIGATE_MESSAGE = "unc:navigate";

// Take over as soon as a new version lands. Without `claim()`, a tab that was
// already open when the worker installed stays uncontrolled, and an
// uncontrolled WindowClient rejects `navigate()` — which is one of the two ways
// a notification tap gets a running app onto the right page.
self.addEventListener("install", function () {
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", function (event) {
  if (!event.data) return;
  const payload = event.data.json();
  const declarative = payload.web_push === 8030;
  // Safari displays the declarative notification supplied by the push event.
  if (declarative && event.notification) return;
  const notification = declarative ? payload.notification : payload;
  const identity = declarative ? payload.unc : payload;
  event.waitUntil(
    self.registration.showNotification(notification.title ?? "Notification", {
      body: notification.body,
      tag: notification.tag,
      data: {
        url: declarative ? notification.navigate : notification.url,
        notificationId: identity?.notificationId,
        accountId: identity?.accountId,
      },
    }),
  );
});

/**
 * Hand a window the page it should show and wait for it to say it did.
 * Resolves false when nothing answers within the timeout — an old bundle with
 * no listener, or a page that has not hydrated yet.
 */
function askClientToNavigate(win, target) {
  return new Promise(function (resolve) {
    var settled = false;
    var finish = function (handled) {
      if (settled) return;
      settled = true;
      resolve(handled);
    };
    var timer = setTimeout(function () {
      finish(false);
    }, 700);
    try {
      var channel = new MessageChannel();
      channel.port1.onmessage = function () {
        clearTimeout(timer);
        finish(true);
      };
      win.postMessage({ type: NAVIGATE_MESSAGE, url: target }, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      finish(false);
    }
  });
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  // Diagnostics are independent of routing. A refused fetch cannot block a tap.
  try {
    void fetch("/api/push/click", {
      method: "POST",
      keepalive: true,
      body: JSON.stringify({
        notificationId: event.notification.data?.notificationId,
        tag: event.notification.tag,
      }),
    }).catch(function () {});
  } catch (error) {
    // Offline and older workers still route the notification.
  }

  const rawUrl = event.notification.data?.url;
  // Normalize to absolute URL so we can compare with client.url (which is always absolute).
  const url = new URL(rawUrl || "/", self.location.origin);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  const target = url.href;
  if (url.origin !== self.location.origin) {
    if (clients.openWindow) event.waitUntil(clients.openWindow(target));
    return;
  }

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clientList) {
      // A push almost always names a page the user is NOT looking at, so the
      // old exact-URL match nearly never hit and every tap fell through to
      // `openWindow` — which an installed PWA that already has a window
      // handles badly (iOS standalone typically just foregrounds the app on
      // whatever page it was showing, i.e. "it opened, but not my task").
      // Focus whatever window we have and TELL it where to go instead.
      var sameOrigin = [];
      for (var i = 0; i < clientList.length; i++) {
        var candidate = clientList[i];
        if (candidate.url && new URL(candidate.url).origin === self.location.origin) {
          sameOrigin.push(candidate);
        }
      }

      var exact = null;
      var visible = null;
      for (var j = 0; j < sameOrigin.length; j++) {
        if (sameOrigin[j].url === target) exact = exact || sameOrigin[j];
        if (sameOrigin[j].visibilityState === "visible") visible = visible || sameOrigin[j];
      }
      var client = exact || visible || sameOrigin[0] || null;

      if (!client) {
        return clients.openWindow ? clients.openWindow(target) : undefined;
      }

      return Promise.resolve(client.focus ? client.focus() : client)
        .catch(function () {
          return client;
        })
        .then(function (focused) {
          var win = focused || client;
          if (win.url === target) return undefined;
          // Ask the page to route itself first: no reload, and it works on an
          // uncontrolled client too. It answers over the port, so a window
          // running a bundle without the listener falls through to
          // `navigate()` (full load) and then to a new window.
          return askClientToNavigate(win, target).then(function (handled) {
            if (handled) return undefined;
            if (win.navigate) {
              return win.navigate(target).catch(openTargetWindow);
            }
            return openTargetWindow();
          });
        });

      function openTargetWindow() {
        return clients.openWindow ? clients.openWindow(target) : undefined;
      }
    }),
  );
});
