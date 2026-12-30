# Notices

A notice tells a user that something happened in the portal: a new message, or a lesson booked, moved or cancelled. Each user picks, per kind of notice, which channels it reaches them by.

## Settings

- A setting is a (kind, channel) pair. `shared/notices.ts` lists the kinds and channels the app delivers, and the check constraints on `app_public.notice_opt_outs` hold the same lists.
- Every pair is on unless the user turned it off. A row in `app_public.notice_opt_outs` turns one pair off, so a new account needs no rows and starts with everything on.
- A new kind or channel widens the lists in both places. The settings page then shows its switch.
- Security mail (sign-in links, password resets, address checks) and bill emails are not notices. They always go and have no switch.

## Who is told about a message

`app_private.message_notified_users(recipient)` names the users told about a message: the recipient and, when the recipient is a student, each parent in the student's families. The message's sender is never told. Every one of these users can read the message (`select_own` on `app_public.messages`), so a notice never carries text its reader could not see in the portal.

## Who reads a message

A message is read by the member it is addressed to, the effective reader: a child with their own login, or, while a parent acts for a child, the parent. `app_public.current_effective_user_id()` names that member in SQL (`useAuth().effectiveUserId` in the app), and the policy `update_recipient` lets the effective reader mark a message read. Only the active child in the parent's own family counts, so a sibling's messages stay out of reach. The visitor role may update only `is_read` on a message.

`unreadMessages` (`app/components/messages/helpers.ts`) is the one unread rule: the messages to the effective reader that are not read. The nav count, a conversation's badge, the dashboard and the thread that marks messages read all use it, so they agree. The nav's messages query is keyed by the active child, so switching student refreshes it, and marking a message read refreshes it too.

## Message email: one per burst

1. An insert on `app_public.messages` queues `messages__notify` through `app_private.tg__add_job`.
2. `messages__notify` (`server/services/messageNotices.ts`) queues `messages__email_unread` for each user told about the message. The job runs 10 minutes later, with the job key `messages__email_unread:<user>` in `preserve_run_at` mode. A later message in the burst replaces the queued job but keeps its run time, so the email goes 10 minutes after the first message.
3. When it runs, `messages__email_unread` checks the user's setting, then emails every unread message told to them that is newer than `app_private.user_secrets.messages_emailed_until`, to their primary address, which the schema requires to be verified. It sends nothing when there is none. That time starts when the account does (for accounts older than message email, when the migration ran), so the first email does not list every message left unread before. The email shows the newest 20 messages, each body cut at 1,000 characters, and counts the rest.
4. The email job and the new `messages_emailed_until` commit in one transaction. The time is compared and set in SQL: a JavaScript Date drops the timestamp's microseconds, so the last emailed message would compare as newer.

## Lesson notices

A booked, moved or cancelled lesson tells the student, their parents (`app_private.message_notified_users`, as for a message) and all staff (roles `admin` and `teacher`), by email and push at once, each by their own `lesson_change` settings.

- Statement-level triggers on `app_public.lessons` queue `lessons__notify_change`, one job per student per statement, so a month of generated lessons makes one notice. Every way a lesson is written goes through them. The job carries what changed, because the row may change again or be gone before it runs.
- Booked is a new scheduled lesson. Moved is a scheduled lesson whose start (to the minute, since Google Calendar drops the fraction), length or place changed. Cancelled is a scheduled lesson set to cancelled, or deleted. Only lessons still ahead count. Completion and no-show are not notices. A deleted account sends nothing for the lessons that go with it.
- `lessons__notify_change` (`server/services/lessonNotices.ts`) queues each told user's `lessons__push` and email in one transaction, so a retry sends nothing twice. Staff links open `/lessons`, others `/my-lessons`.

### The person who made the change

They get no notice. The trigger takes the session's user. Code that writes lessons for someone without their session names them in the transaction setting `my.actor` (`actAs`):

| Writer                                                           | `my.actor`                                                                              |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Deposit paid through Stripe (`app_private.confirm_booking_hold`) | the payer who booked                                                                    |
| Monthly lesson generation asked for by staff                     | that staff member                                                                       |
| Google Calendar poll                                             | `staff`: Google does not say who edited, but only staff can, so no staff member is told |

A lesson the monthly billing job generates on its own has no actor, so everyone is told. A new writer of lessons that runs without a session sets `my.actor` when a person is behind it.

## Unsubscribe without sign-in

- Each notice email has a footer link to `/unsubscribe` and a `List-Unsubscribe` header pointing to `POST /api/notices/unsubscribe`. Each URL carries the user, kind, channel and `app_private.user_secrets.notice_token`.
- `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058) lets a mailbox provider turn the notice off in one click. The provider posts a form body with no session or CSRF header, so the endpoint reads only the URL's query and has no CSRF middleware. The `unsubscribe` rate limit caps token guesses.
- Opening `/unsubscribe` changes nothing, because mail scanners fetch links. Its button sends the POST.
- The token can only turn notices off, so it is stored as it is, not hashed.

## Browser push

Push reaches a phone or a closed browser with no app of our own: the browser vendor runs a push service (Google FCM, Mozilla autopush, Apple, Microsoft WNS), and the server posts to the address the browser gives it (RFC 8030). The body is encrypted to the device (RFC 8291), and the post is signed with the site's VAPID key (RFC 8292). `server/services/push.ts` builds each post with the `web-push` package's `generateRequestDetails` and sends it through Effect's HttpClient, so tests and E2E runs answer from `server/services/pushFake.ts`.

### Two switches

- The account setting (kind `message`, channel `push` in `app_public.notice_opt_outs`) says whether a kind of notice may go by push. It is on by default, like every notice.
- A browser gets push only while it holds a subscription. The banner after sign-in (`app/components/PushBanner.tsx`) and the "This device" row in Settings turn it on; each browser answers for itself, and "Not now" is kept in that browser's storage. On an iPhone or iPad outside the Home Screen app, both explain Add to Home Screen first: iOS gives push only to a site added there, and `public/manifest.webmanifest` makes the site installable.

### Subscriptions

- `app_private.push_subscriptions` holds one row per browser, keyed by its endpoint. A row belongs to the session that sent it, so signing out, expiry and a password reset delete it and stop push on that browser. A browser sends its subscription again on each load, so on a shared computer the address moves to whoever is signed in now.
- The server posts only to https addresses on the known push services (`pushServiceHosts`), checked when a subscription is saved and again before each post, and it follows no redirect. So a subscription cannot make the server send a request anywhere else.
- A `404` or `410` answer means the subscription is gone: the row is deleted. Other failures are logged with the host only (an endpoint is a secret address) and not retried.

### Keys

`app_private.push_keys` holds one VAPID key pair per site URL (`VITE_ROOT_URL`'s origin), made on first use. Each subscription records the site it was made for, and the worker posts only to subscriptions of its own site. The staged copy starts with a copy of the production database: it makes its own key and never pushes to the production subscriptions it carries, yet a browser can subscribe to it, so push can be checked there. A browser whose subscription was made with another key drops it and reads as off. The VAPID contact is the site URL; a plain-http local server gives the site's mail address instead, because push services refuse an http contact.

### Focus

A notice pushes at once unless the user has a focused tab. The service worker cannot skip a push it received: Safari revokes push permission after a few pushes that show no notification, and Chrome subscribes only with `userVisibleOnly`. So each tab reports focus (`reportTabFocus` in `app/lib/push.ts`, `POST /api/push/focus`) and the server decides before it posts. A focused tab sets `app_private.sessions.focused_tab` and a `focused_until` lease of 90 seconds, renewed every minute while it keeps focus. Losing focus clears it only when that tab holds it, so a late report from a tab left behind does not clear the tab the user moved to. A tab that closes without a word stops counting when its lease ends; until then, at most 90 seconds, a message is not pushed, and the email still follows. The focus endpoint takes no session guard: focus lives on the session, so a report without a live session (a tab's last report after sign-out) records nothing and still succeeds.

### Message push

`messages__notify` queues one `messages__push` job per user told about the message (the same users as the email). The job builds the notice: the sender's name (with "to <child>" for a parent), up to 140 characters of the text, the tag `message-<id>` and the path `/messages`, and calls `Push.send`. `Push.send` checks the setting and focus, then posts to each live subscription of the user, holding no transaction. A failed post is logged, not raised, so a retry never pushes the user's other browsers twice. Lesson notices call the same `Push.send`.

### Not yet proven

The worker tests decrypt each captured push with the test device's keys. A manual run in Playwright's full Chromium, with a persistent profile (Chrome refuses push in incognito, and the headless shell refuses notification permission), proved these steps:

- The banner's Turn on subscribes the browser, and the server stores the subscription.
- A message sent through the API runs `messages__push`, and Google's push service accepts the server's request.
- The service worker shows a push that DevTools delivers to it (`ServiceWorker.deliverPushMessage`), and shows a default notice for a payload that is not JSON.

The push that Google accepted did not reach that browser within 30 seconds; the cause is unknown. A notification has not yet been seen on a real device.
