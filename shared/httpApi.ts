import * as HttpApi from "effect/http-api/HttpApi";
import { FailureBoundary } from "./api/failureBoundary.js";
import { healthGroup } from "./api/health.js";
import { noticesGroup, noticesPublicGroup } from "./api/notices.js";
import { pushGroup } from "./api/push.js";
import { publicGroup } from "./api/public.js";
import { authGroup } from "./api/auth.js";
import { realtimeGroup } from "./api/realtime.js";
import { coursesGroup, coursesAdminGroup } from "./api/courses.js";
import { materialsGroup, materialsAdminGroup } from "./api/materials.js";
import { practiceGroup, practiceAdminGroup } from "./api/practice.js";
import { messagesGroup } from "./api/messages.js";
import { lessonsGroup, lessonsAdminGroup } from "./api/lessons.js";
import { accountsGroup } from "./api/accounts.js";
import { testimonialsGroup, testimonialsAdminGroup } from "./api/testimonials.js";
import { familiesGroup, familiesAdminGroup } from "./api/families.js";
import { calendarConnectAdminGroup, calendarAdminGroup } from "./api/calendar.js";
import { studentsAdminGroup } from "./api/students.js";
import { peopleStaffGroup, peopleAdminGroup } from "./api/people.js";
import { invitationsStaffGroup, invitationsPublicGroup, joinRequestsGroup } from "./api/invitations.js";
import { onboardingGroup } from "./api/onboarding.js";
import { monthlyBillingAdminGroup } from "./api/monthlyBilling.js";
import { payersAdminGroup } from "./api/payers.js";
import { billsAdminGroup } from "./api/bills.js";
import { paymentsAdminGroup } from "./api/payments.js";
import { creditsAdminGroup } from "./api/credits.js";
import { billingRatesAdminGroup } from "./api/billingRates.js";
import { myBillsGroup } from "./api/myBills.js";
import { subscriptionsGroup } from "./api/subscriptions.js";
import {
  homeAddressesGroup,
  homeAddressesStaffGroup,
  mileageSettingsAdminGroup,
} from "./api/homeAddresses.js";
import { paymentHandlesAdminGroup } from "./api/paymentHandles.js";
import { studioRatesAdminGroup } from "./api/studioRates.js";
import { betaApplicationsAdminGroup, betaApplicationsGroup } from "./api/betaApplications.js";

/** Every endpoint the server serves, except the testing routes. The browser client uses it too. */
export const Contract = HttpApi.make("dfg")
  .add(healthGroup)
  .add(publicGroup)
  .add(authGroup)
  .add(realtimeGroup)
  .add(coursesGroup)
  .add(materialsGroup)
  .add(practiceGroup)
  .add(messagesGroup)
  .add(lessonsGroup)
  .add(accountsGroup)
  .add(testimonialsGroup)
  .add(familiesGroup)
  .add(calendarConnectAdminGroup)
  .add(calendarAdminGroup)
  .add(practiceAdminGroup)
  .add(peopleStaffGroup)
  .add(peopleAdminGroup)
  .add(invitationsStaffGroup)
  .add(invitationsPublicGroup)
  .add(joinRequestsGroup)
  .add(onboardingGroup)
  .add(studentsAdminGroup)
  .add(coursesAdminGroup)
  .add(materialsAdminGroup)
  .add(familiesAdminGroup)
  .add(monthlyBillingAdminGroup)
  .add(lessonsAdminGroup)
  .add(testimonialsAdminGroup)
  .add(payersAdminGroup)
  .add(billsAdminGroup)
  .add(paymentsAdminGroup)
  .add(creditsAdminGroup)
  .add(billingRatesAdminGroup)
  .add(myBillsGroup)
  .add(subscriptionsGroup)
  .add(homeAddressesGroup)
  .add(noticesGroup)
  .add(noticesPublicGroup)
  .add(pushGroup)
  .add(homeAddressesStaffGroup)
  .add(mileageSettingsAdminGroup)
  .add(paymentHandlesAdminGroup)
  .add(studioRatesAdminGroup)
  .add(betaApplicationsGroup)
  .add(betaApplicationsAdminGroup)
  // Added last, so it wraps every other middleware of the endpoints too.
  .middleware(FailureBoundary);
