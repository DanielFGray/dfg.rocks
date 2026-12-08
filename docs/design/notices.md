# Notices

A notice tells a user that something happened in the portal: a new message, and later a lesson change. Each user picks, per kind of notice, which channels it reaches them by.

## Settings

- A setting is a (kind, channel) pair. `shared/notices.ts` lists the kinds and channels the app delivers, and the check constraints on `app_public.notice_opt_outs` hold the same lists.
- Every pair is on unless the user turned it off. A row in `app_public.notice_opt_outs` turns one pair off, so a new account needs no rows and starts with everything on.
- A new kind or channel widens the lists in both places. The settings page then shows its switch.
- Security mail (sign-in links, password resets, address checks) and bill emails are not notices. They always go and have no switch.

## Who is told about a message

`app_private.message_notified_users(recipient)` names the users told about a message: the recipient and, when the recipient is a student, each parent in the student's families. The message's sender is never told. Every one of these users can read the message (`select_own` on `app_public.messages`), so a notice never carries text its reader could not see in the portal.

## Message email: one per burst

1. An insert on `app_public.messages` queues `messages__notify` through `app_private.tg__add_job`.
2. `messages__notify` (`server/services/messageNotices.ts`) queues `messages__email_unread` for each user told about the message. The job runs 10 minutes later, with the job key `messages__email_unread:<user>` in `preserve_run_at` mode. A later message in the burst replaces the queued job but keeps its run time, so the email goes 10 minutes after the first message.
3. When it runs, `messages__email_unread` checks the user's setting, then emails every unread message told to them that is newer than `app_private.user_secrets.messages_emailed_until`, to their primary address, which the schema requires to be verified. It sends nothing when there is none. That time starts when the account does (for accounts older than message email, when the migration ran), so the first email does not list every message left unread before. The email shows the newest 20 messages, each body cut at 1,000 characters, and counts the rest.
4. The email job and the new `messages_emailed_until` commit in one transaction. The time is compared and set in SQL: a JavaScript Date drops the timestamp's microseconds, so the last emailed message would compare as newer.

## Unsubscribe without sign-in

- Each notice email has a footer link to `/unsubscribe` and a `List-Unsubscribe` header pointing to `POST /api/notices/unsubscribe`. Each URL carries the user, kind, channel and `app_private.user_secrets.notice_token`.
- `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058) lets a mailbox provider turn the notice off in one click. The provider posts a form body with no session or CSRF header, so the endpoint reads only the URL's query and has no CSRF middleware. The `unsubscribe` rate limit caps token guesses.
- Opening `/unsubscribe` changes nothing, because mail scanners fetch links. Its button sends the POST.
- The token can only turn notices off, so it is stored as it is, not hashed.
