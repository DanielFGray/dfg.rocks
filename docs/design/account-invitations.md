# Account invitations

Staff invite an existing student or parent by name and email, and a family's owner invites a co-parent the same way. The account exists as soon as the form is sent, so staff can add lessons, rates and bills before the person logs in. The invitation email carries a link that logs the person in once.

## Data

An invitation is up to two `app_public.family_invitations` rows, one for each thing it did.

- An **account invitation** (`family_id` null, `user_id` the new account) says the invite created this account. It holds `invited_by`, the optional `message`, `created_at` and `expires_at` (30 days). A partial unique index allows one per account. The login link, the unclaimed rule and the staff pending list read this row.
- A **family offer** (`family_id`, `user_id` and the invited `email`) asks the account to join that family. It is the same row for a new account and an existing one.

Both are separate because an account can have an offer without having been created by an invite, and only an account an invite created may be entered by the link.

When staff pick a family, the account joins it in the same transaction (`app_private.join_family`, with its rules: a family needs a parent billing contact before it takes a student). Staff make no offer.

## Family offers

`app_public.invite_to_family(family_id, name, email)` is for the family's owner. An email with no account gets one, as a parent. An email that has one gets the offer only, and the account keeps its role when it joins. The API answers the same way in both cases. Inviting the same person again replaces the offer, and sends an unclaimed account its login link again. Because each invite sends email, the endpoint is rate limited (`family-invite` in `server/rateLimit.ts`). The family page shows an offer past its expiry as Expired; inviting again replaces it.

The person joins only when they choose Join (`app_public.accept_invitation_to_family`). Decline (`app_public.decline_family_invitation`) deletes the offer. Both read the offer through `app_public.my_join_requests()`, which gives the family's name and the inviter's name and nothing else about the family. The card is at the welcome step of onboarding, which waits for an answer (a parent who added a child first would get a second family), and on the dashboard.

Join needs the invited address verified on the joining account: anyone can sign up with another person's address. Following a login link verifies it.

A new account gets one email, the login link. An existing account gets `invitation.mjml`, which asks them to log in and answer.

## QR invitations

A QR invitation (`family_id` and `code`, no account and no email) is the only kind `/accept-invite` serves: the person creates an account there, and joins at once. Email invitations made before accounts were created on send have expired.

## The secret

The link's secret is the invited address's `app_private.user_email_secrets.verification_token`, set to 32 random bytes. It stays in `app_private`, which no visitor can read, so staff who can read invitation rows cannot read the token. Following the link proves the address. That verifies the address, and an account's first verified address makes the account verified.

**Unclaimed** means an account invitation exists, the account is not verified, and it has no password and no linked login. So nobody has ever logged in to it. It is derived, not stored (`app_private.is_unclaimed`). A new way to log in must be added to that function.

## Flow

1. `app_public.invite_account(name, email, role, family_id, message)` (staff only) refuses an email that any account holds, verified or not (`EMTKN`). The API looks the holder up first and returns `EmailTaken` with that account, so the form links to it. The function makes a username with `app_private.unique_username`, which also serves OAuth signup. It creates the account, inserts the invitation and then the address. The address trigger sees the invitation and queues no verification email. The invitation insert trigger queues `family_invitations__send_invite`.
2. The worker task (`Invitations.sendInvitation`) sends `account_invitation.mjml` with a link to `/invite?id=…&token=…`. It sends nothing for an account that is already claimed.
3. `/invite` reads the invitation in its loader and uses nothing up, because mail scanners fetch links. The Continue button posts to `POST /api/invitations/:id/claim`, which runs `app_private.claim_account_invitation`. That function clears the token, verifies the address and makes it primary when the account has no primary address, and returns the account. The endpoint sets the session cookie. A wrong, expired or used token gets 400.
4. `app_public.resend_account_invitation(id)` (staff only) works on an unclaimed account. It replaces the token, extends the expiry of the account's invitations by 30 days and queues the email again. The old link stops working.

Staff see unclaimed accounts under "Pending invites" on the People page.

## Claiming

Proof of the invited address also claims an unclaimed account: it logs in, verifies the address and so starts onboarding. The invitation's 30 days limit its own link, not these, because each is a fresh proof.

- **Login link.** The login page mails one to the invited address.
- **Google or Apple.** A sign-in whose provider marked that email verified links the identity to the account. An unverified provider email claims nothing.
- **Password reset.** Setting a password from the mailed link claims the account.
- **Signup** (`/accept-invite`, the only form that makes an account with a typed address). It makes no account: it says an invitation exists and mails a login link. The form's family is not joined.

`app_private.email_proof_address` picks the account a proof signs in to: the holder of the verified address, else an unclaimed account. A claimed account, or one with a password or linked login, is never claimed this way. A password reset for an address with neither still goes to an unverified holder. A login link or an unclaimed account's reset link is refused once another account has verified its address.

## Login links

The login page mails a link only to a verified address or an unclaimed account's. The token is one per account, in `app_private.user_secrets`, and lasts 15 minutes. `magic_link_email_id` names the address it was mailed to. Following the link (`app_private.verify_magic_link`) verifies that address, makes it primary when the account has no primary address, and leaves the other addresses alone. Removing the address ends the link. A bill email's sign-in link ([paid booking](paid-booking.md)) is a separate token and verifies nothing.

## The free-members list

An account that signed itself up (Google, Apple or password) starts with no role. The People page's "Free members" filter lists those accounts (`app_public.list_free_members`, staff only): sign-up date, the newest linked login or 'password', the newest session row still held (logout deletes it, so null means no session is held now, not that the member never signed in), and the contact-form submissions the member's verified email matches, computed by `lower(email)` and stored nowhere — the submission's address is free text, so the match is context for the admin, never a basis for access. A submission marked spam stays matched and carries its `spam_reason`, the way the inbox labels it. Admin actions on a row: `app_public.admit_free_member` (admit as student or parent, through `app_private.admit_user`), setting a student rate or enrolling (each admits its student), and `app_public.add_family_member` (put the account into a family at once, through `app_private.join_family`, without asking the member, as an admin's own decision; adding an account to a family it is already in is refused as a conflict). The submissions view links a matched submission to its account.

The list's page data is gated by the capability policy to "administer", because the matched submissions are submissions data: only an admin receives the free-member rows, and a teacher who opens the People page reads the plain account list instead.

## Student profile

Onboarding asks what the student wants to learn. A student edits the answers later in Settings (`PUT /api/me/profile`, the signed-in account only), and staff read them on the person page (`/people/$id`). Saving replaces the whole profile, so an instrument left out is removed. `app_public.student_profiles` holds one row per account with the free-text `background`. `app_public.student_instruments` holds one row per instrument, using the contact form's values (`shared/contactOptions.ts`). An `other` row names the instrument in `other_instrument`. Each row has an experience range: `none`, `under_1_year`, `1_to_3_years`, `3_to_5_years`, `5_to_10_years` or `over_10_years`. The student and staff read and write both tables. Family members only read them, as they read a student's practice.

## Onboarding

A student or parent sees onboarding once, at first login. `app_public.users.onboarded_at` is null until they finish it; the migration that added the column set it for every account that existed then. `/api/me` returns `needsOnboarding` (`server/services/onboarding.ts`): `onboarded_at` is null and the role is student or parent. Staff never see onboarding. A free member (null role) sees it at the first page load after something admits them as a student or a parent.

The `_authed` layout sends a person who needs onboarding to `/onboarding` from every portal page, and sends everyone else from `/onboarding` to the dashboard. The page hides the portal navigation.

- Student steps: welcome with the inviter's message, account, instruments with experience, background.
- Parent steps: welcome, account, students. Each student is saved when the parent adds it, through `POST /api/create-child`.

The account step edits name and username and offers a first password when the account has none. A password needs at least 8 characters.

`POST /api/onboarding/finish` saves the answers in one visitor transaction: the name and username, the first password (`app_public.set_initial_password`, which never replaces a password), the student profile, then `app_public.finish_onboarding()`. A refused answer, such as a taken username, saves nothing. The endpoint refuses an account that has finished onboarding; such an account edits itself in Settings. The welcome step reads the account invitation as the visitor: the invited person may read their own. It also shows any family offer (see Family offers).

`app_public.add_my_child(name, instruments)` adds a student to the parent's family together with the student's instruments. A parent with no family gets one named after them, with the parent as owner and billing contact. A parent in more than one family is refused, because the family the child joins is not clear. A child account starts with `onboarded_at` null, so a child who later logs in sees the student steps.

Planned next (epic `ep-a247db`): a student inviting the paying parent; deleting unclaimed accounts that parents or students made.
