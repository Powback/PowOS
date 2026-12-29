# Sharing apps made on the phone (idea, not planned)

Written down 2026-12-29 at the owner's request ("just write it down for the future"). Nothing here is built. Before any
work: the owner says go, and again before anything is reachable from the internet.

**The question.** Apps made in PowOS run on the phone only: PowOS serves the UI, SpacetimeDB runs on the phone. How could
someone on iOS, or on Android without PowOS, use one?

**The answer: publish it as a web app.** An app is already web UI (Preact islands) plus a SpacetimeDB module, so the same
two parts can be served online.

## How it would work

1. Share on an app, or `powos app share <id>` (new).
2. The UI bundle is uploaded, and the same module is published to a SpacetimeDB server online.
3. Out comes a link for any browser; "Add to Home Screen" gives an icon and full screen on iOS and Android.
4. Someone with PowOS gets the real app from the same link, running locally on their device.

Chosen per share:

- **Own copy**: everyone gets the app with their own empty data.
- **Together**: everyone works on the same data, live.

## What has to be built

- [ ] A small web version of the shell: apps get their theme, database connection and phone features (`host.*`) from it.
- [ ] Telling users apart. No per-user checks were found in the modules of Health, Sketch, Counter and Pet (a quick
      search, 2026-12-29): online, all users would share the same rows.
- [ ] Hosting: the Mac behind `powback.com`, or SpacetimeDB's own cloud. Open.
- [ ] Sign-in or guests, limits against abuse, and taking a share back. Open.
- [ ] The share command and button, and "install in PowOS" from the link.

## What carries over

| App | In a browser |
|---|---|
| Sketch, Counter | good fit |
| Stickman | should work: no database, but heavy |
| Health | no: reads Android's Health Connect |
| Lights | not directly: a web page can't reliably reach devices on the home network |

Lost: home widgets and most deep phone features. It needs internet, since the database is no longer on the phone.

**App stores** come later, if at all: wrapping an app needs developer accounts and review, and Apple often rejects a
wrapped website. Only for an app that takes off.

**First step, when wanted:** Sketch in "together" mode, on the home network only.
