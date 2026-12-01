// Scramjet 2.x service worker, matching the official MercuryWorkshop demo.
// The Controller worker owns proxy routing; keep this handler intentionally small.
importScripts(
  "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet-controller@0.1.0/dist/controller.sw.js"
);

self.addEventListener("fetch", (event) => {
  if (self.$scramjetController?.shouldRoute(event)) {
    event.respondWith(self.$scramjetController.route(event));
  }
});
