# Paid booking and invoices

A person books a lesson from the teacher's open times, pays a $20 deposit through Stripe, and gets the lesson on the calendar. When the lesson is complete, the payer gets an invoice they can pay online. The design is a self-hosted alternative to a scheduling service such as Calendly.

## Who books

Anyone books at `/book-lesson`, which is open to a visitor with no account. The visitor sees the open times and the studio's prices, chooses a time, and signs in with Google (or logs in to an account they have). Google sign-in creates a free user (role empty; see the free-members design in the task store). The chosen place, length and time stay in the page's URL, so sign-in returns to them.

A free user says who the lesson is for: themselves, or a child, added on the page with the same form parent onboarding uses. A parent chooses one of their children, or adds another. The lesson belongs to the student. The payer pays.

A free user becomes a member at one of two steps:

- Adding a child makes them a parent at once (`app_public.add_my_child`), and creates their family.
- A confirmed paid booking for themselves admits them as a student: the confirmation writes their lesson rate, and setting a rate admits its student through `app_private.admit_user`.

A new student or parent does onboarding once, on their next visit to a signed-in page. For a parent who has just added a child, that is the return from Stripe Checkout.

Staff and a parent book at rates of their own only.

## Price

- A rate is a student's price for one place (`app_public.student_rates`, one row per student and location type) and its base length.
- The person chooses 30, 45, 60 or 90 minutes (`LessonLength` in `shared/schemas.ts`). The lesson price is the rate's price per minute times the chosen length, rounded to the nearest cent, half a cent up. `app_public.lesson_price_cents` is the one place that rule lives: the booking page's prices and the bill both come from it.
- For a monthly plan the rate's base length is the plan's length. The extra minutes of a longer lesson are its length minus that base, so they are not stored; the completion invoice prices them with the rate in effect on the lesson's date.
- Open times are cut at the chosen length: a 45-minute search offers starts 45 minutes apart.
- A student or free user with no rate for a place gets the studio default rate for that place from admin settings. The first booking copies it into their own pay-per-lesson rate, which staff can change later.
- The booking page offers only the places that have a rate for the student (their own or the studio default). A visitor who has not signed in sees the studio's places and prices.
- The defaults are one `default_rates` array in `app_private.admin_settings`. `app_public.booking_rates` is the one rule for which rates a student books at.
- A hold priced by a default records the quoted rate, and its confirmation copies that quote, so a later change of the default does not change a booking already being paid.

## Mileage

A home visit (`in_person_teacher_travels`) adds mileage:

    mileage = max(0, round-trip miles − free radius miles) × rate per mile

- The home base address, the free radius and the rate per mile are admin settings (`app_private.admin_settings`). The home base is a fact of one deployment and never appears in the repository.
- A student's home address is entered by the family or by staff. The app sends the address text, with no name or email, to OpenRouteService once when it is saved, and stores the driving miles from the home base. Staff can correct the stored miles.
- A booking copies the mileage onto the lesson. A later address change does not change booked lessons or their bills.
- Mileage applies to every billing model: a monthly-plan student pays it on the completion invoice.

How it is stored and computed:

- The three settings are one `mileage_settings` object in `app_private.admin_settings` (`home_base_address`, `free_radius_miles`, `rate_per_mile_cents`), edited on the admin settings page. An empty home base turns mileage off: addresses stay `pending`.
- `app_public.home_addresses` holds one row per student: the address, `round_trip_miles` (set by the job), `miles_override` (staff) and `miles_status` (`pending`, `ready`, `failed`). Row-level security admits the student, a parent in the student's family, and staff. The visitor can write only `address`; staff set the override through `app_public.set_home_address_miles`. A changed address clears the computed miles and the override.
- A row trigger queues `home_addresses__miles` when an address is inserted or changed. Saving a new home base address queues `home_addresses__miles_all`, which queues one `home_addresses__miles` job per stored address.
- The job geocodes the home base and the address (`/geocode/search`), asks for the driving route (`/v2/directions/driving-car`), and stores twice the one-way miles, to a tenth of a mile. An address OpenRouteService cannot find becomes `failed`. A transport error or an unexpected status fails the job, and graphile-worker retries it.
- The API key is `OPENROUTESERVICE_API_KEY`, read on each call. Without it the job fails with a "not configured" error and the address stays `pending`.
- `app_public.mileage_cents` holds the charge: it works in whole tenths of a mile and rounds the cents half up. `app_public.home_address_miles` picks staff's override over the computed miles.

How a lesson gets its mileage:

- `lessons.mileage_cents` and `booking_holds.mileage_cents` are set by a trigger when the row is made, and again when a lesson's place or student changes: 0 away from the student's home or while mileage is off, else the student's current mileage. A paid booking's lesson keeps the price its hold was given.
- A booking or a staff lesson at home is refused while the student's miles are not known (no address, the job has not finished, or the address was not found and staff have entered no miles). The booking page shows the address form in place of the open times until the miles are known, then shows the mileage.
- A recurring lesson is made by a monthly job, with no one there to answer a refusal. When the miles are not known it stores null mileage; setting the address's miles (the job, or staff's override) fills in that student's scheduled home visits still null. Completing a lesson with null mileage is refused until staff set the miles.
- Lessons that existed before mileage carry 0, except scheduled home visits, which took the student's mileage when the migration ran (null where the miles were not known).
- Only the database's own code writes `mileage_cents`; the visitor role has no grant on the column.

## Deposit

- A pay-per-lesson (`single_booking`) booking takes a flat $20 deposit (`bookingDepositCents` in `shared/pricing.ts`), whatever the lesson total. Any part of the deposit that the bill does not use becomes credit.
- Account credit pays the deposit first, when the payer's unexpired credit covers the whole deposit. The booking is then confirmed at once, with no payment page. Otherwise Stripe Checkout charges the whole deposit and the credit stays for bills. A deposit is paid by one source only, so a cancel returns it to one place.
- The deposit takes only payment methods that settle at once (card, Cash App Pay), because the hold below must end in a known state.
- A monthly-plan (`monthly_prepaid`) booking takes no deposit and books the lesson at once. When the lesson is longer than the plan's length, the extra minutes, at the prorated rate, go on the completion invoice.

### The hold

A booking that needs a deposit writes a row in `app_public.booking_holds`, not a lesson. No lesson list, bill or calendar event shows an unpaid booking. The hold keeps its slot for 31 minutes; the service then creates a Checkout Session that expires at the same time (Stripe's shortest is 30 minutes from creation) and carries the hold id in its metadata.

- `app_public.booking_slot_is_free` checks a slot against scheduled lessons and live holds of every student. It takes a transaction-scoped advisory lock first, so two bookings of one slot run one after the other and the second sees the first. A database constraint cannot do this job: staff may book overlapping lessons, and older data may hold overlaps.
- There is one booking lock for all slots, held until commit. Call `booking_slot_is_free` before the transaction locks any row: the holder of the booking lock may be about to write that row, and the two would deadlock. The studio books for one teacher, so a key per teacher would not split the lock, and a key per day would need ordered locks for a move between days or a slot across midnight.
- Available slots subtract `app_public.booked_times` (scheduled lessons and live holds) as well as calendar events, because a hold has no event and a new lesson's event is written by a job after commit.
- `checkout.session.completed` with `payment_status=paid` calls `app_private.confirm_booking_hold`: it removes the hold and writes the scheduled lesson, its held deposit (with the Stripe payment intent) and its bill, in one transaction. A job then writes the calendar event. No other booking can take the time while the hold is live. A payment that arrives after the hold expired may find the time taken; the deposit then becomes the payer's account credit and no lesson is written.
- Checkout returns to `/dashboard?booked=1`, which says the deposit is paid. The payer goes to the dashboard because every account may open it: a free member booking for themselves can arrive before the webhook admits them, and My Lessons is closed to free members.
- `checkout.session.expired` removes the hold. A hold past `expires_at` frees its slot at once, whether or not the event has arrived.
- A payment for a hold that is already gone (a redelivered event) changes nothing.
- The hold keeps its Checkout Session's id and page. A payer who leaves Checkout sees their live holds on the booking page, with "Finish paying" (the same page) and "Release". Release expires the session at Stripe first, so it can no longer be paid, then removes the hold. Stripe refuses to expire a session already paid; the hold then stays, and the webhook confirms it.

### Credit pays the deposit

A credit is spent on a bill (`app_public.credit_applications`) or on a deposit (`app_public.credit_deposit_spends`). `app_public.credit_remaining_cents` gives what is left of a credit after both, and every balance and spend check uses it. A credit is consumed when nothing is left.

The booking writes its hold, then calls `app_public.book_hold_with_credit` in the same transaction. The function runs as its owner, because the person who books (a child, say) may not be the payer and cannot read the payer's credits. It locks the payer's credits, and when the unexpired remainder covers the deposit, it confirms the hold through `app_private.confirm_booking_hold` (as a paid Checkout would, with no payment intent) and spends the credits that expire first. A deposit paid from credit then behaves as a card deposit does: a cancel returns it as credit or the teacher keeps it, completion applies it to the bill, and a refund to card is refused because no card paid it.

No Stripe, OpenRouteService or Google Calendar call runs inside a visitor transaction. The service creates the Checkout Session after the hold commits, and removes the hold when Stripe refuses the session.

## Cancel and reschedule

| Who and when | Deposit | Rest of lesson |
| --- | --- | --- |
| Student, 24 h or more before | Becomes account credit | Nothing owed |
| Student, less than 24 h before | Teacher keeps it | Forgiven |
| Student reschedules, 24 h or more before | Moves to the new time | — |
| Student reschedules, less than 24 h before | Refused: the student cancels (the teacher keeps the deposit) and books again, which takes a new deposit | — |
| Staff cancel | Staff choose each time: refund to card, or credit | Nothing owed |

A refund to card uses the Stripe Refunds API on the deposit's payment. The cancel commits first and marks the deposit refunded to the card; the refund call follows, keyed on the deposit's id so a retry never refunds twice. If Stripe fails, cancelling again retries it.

A reschedule, a staff booking and a staff edit of the time or length check the slot with `app_public.booking_slot_is_free`, naming the lesson being moved, so none can land on a scheduled lesson or a live hold. A move and an edit fill in the values they were not given from the lesson as read before the booking lock, so after the check they lock the lesson row and refuse as a conflict if those values have changed. Staff cannot delete a lesson that holds a deposit; they cancel it.

## Bill and invoice

A lesson's bill is made when staff mark it complete, not when it is booked. `completeLesson` marks the lesson completed and calls `app_public.bill_completed_lesson` in the same transaction, under the lesson's row lock:

- pay-per-lesson: lesson price + mileage − deposit;
- monthly plan: extra minutes + mileage, when either is above zero. The extra minutes are the lesson's length less the plan's length, priced with `app_public.lesson_price_cents` at the plan rate in effect on the lesson's date (`student_rate_history`).

The bill's lines are the price (`single_booking`, one per lesson) and the mileage (`fee`). Its total is the full charge; the deposit is a credit applied to it, so the open balance is price + mileage − deposit. The held deposit is captured at this step: it becomes a credit for the payer, applied up to the bill's total, and the rest stays as credit. A bill the deposit covers is paid, and nothing is owed or emailed. A lesson with null mileage (a home visit booked while the miles were unknown) is refused until staff set the miles, and the lesson stays scheduled. A second completion finds the first one's bill, so a lesson never has two.

A lesson booked before bills moved to completion already has an issued bill for its price alone, made at booking. Completion keeps that bill (an issued bill's amounts cannot change) and applies the deposit to it; the bill does not gain a mileage line. Cancelling such a lesson cancels the bill.

A bill with an open balance queues a `bills__email` job. The job (`server/services/billEmails.ts`) emails the payer the lines and the amount due, and records a `bill_notifications` row. Bill emails always go: payers cannot switch them off, and they are not in the notice settings.

The email's button opens `/magic-login`, a page whose button signs the payer in once and opens the bill at `/bills/<id>`. Opening the page spends nothing, because mail scanners open links; pressing the button posts the token. The token lives in `app_private.sign_in_links`, which keeps only the token's SHA-256 hash, the bill it belongs to and an expiry of 8 days: a day longer than the 7 days between reminders, so the newest email's link is always live. A trigger on `app_public.bills` deletes a bill's links when its status leaves `issued` (paid or voided), whatever paid it; another open bill's links stay. The 15-minute magic link keeps one token per user, and several bill emails can be unread together, so the two do not share a slot. `app_private.verify_magic_link` consumes either kind, so `/magic-login` serves both. An address the payer has not verified gets a plain link to the bill instead: it opens after a normal sign-in.

## Paying a bill

- Only an account that holds the `payBills` capability (`app/lib/capabilities.ts`: a parent or student) can start a payment; staff get a 403. A Pay button opens Stripe Checkout in payment mode for an amount the payer chooses, from half the open balance up to the whole balance (`shared/billPayment.ts`). Stripe cannot charge under 50 cents, so half of a small balance is raised to 50 cents, and a balance under 50 cents has no online payment. The server refuses any other amount before it calls Stripe. Card, Cash App Pay and US bank account are offered. A bank payment settles days later, through `checkout.session.async_payment_succeeded` or `checkout.session.async_payment_failed`.
- The session carries the bill's id in its metadata. The webhook records a settled payment, once, through `app_private.record_checkout_payment`: on `checkout.session.completed` with `payment_status=paid`, and on `async_payment_succeeded`. A completed session that is still unpaid (a bank payment) and an expired session record nothing. The payment intent id is the payment's reference, and a unique index on it makes a replay, or the same payment arriving under two events, change nothing.
- The webhook has no signed-in user, so it cannot use `BillingLedger.recordPayment`, which runs as one. The SQL function does the same work: it records the whole amount Stripe charged, allocates up to the bill's open balance, and marks the bill paid when nothing is open. What the bill cannot take becomes the payer's credit (the way `recordPayment` treats an excess). That happens when the balance shrank before a bank payment settled, or when the bill was voided or paid meanwhile.
- A failed bank payment (`async_payment_failed`) records nothing and emails the payer (`bills__email`, kind `payment_failed`), who can pay again.
- The studio absorbs the Stripe fee. Card surcharges are banned on debit cards and banned or limited in some US states, and the Checkout page cannot tell a debit card from a credit card before it charges.
- The bill page also shows the studio's Venmo, Zelle and PayPal handles and asks the payer to put the bill number in the note. Staff save the handles in admin settings (`payment_handles` in `app_private.admin_settings`) and record those payments by hand.

## Reminders

A daily worker job (`bills__remind`, in `worker/crontab`) emails a reminder for each issued bill with an open balance that nobody has emailed about for 7 days, until it is paid or voided. `app_private.bills_due_reminder` names those bills. A bill is due only when all of these hold:

- It was issued after reminders started. `app_private.bill_reminder_settings` holds that moment, set when the migration first runs on a database, so the bills open when the feature ships get no first-run mail.
- Its lesson, if it has one, is completed. A bill made at booking, before bills moved to completion, is issued for a lesson that has not happened; a monthly bill has no lesson.
- Its payer has an email address, so the job never queues mail it cannot send.
- Its last email is at least 7 days old. A bill never emailed counts from the day it was issued, so a monthly bill gets its first email 7 days after issue.

Each bill's reminder is one `bills__email` job (kind `reminder`), so a sweep that runs twice queues one email; the email carries a fresh sign-in link. Each email sent about a bill, whatever its kind, is a row in `app_public.bill_notifications`, so a failed-payment notice also delays the next reminder.
