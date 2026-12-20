/**
 * The copy and terms of the /for-teachers page. The operator edits this one file.
 *
 * `beta.spots` is the only count the page holds. The server counts accepted applications, and the
 * page shows "full" once that count reaches `spots`. Changing `spots` changes the page; the server
 * never refuses an application, so the operator decides who gets a spot.
 */
export const forTeachers = {
  headline: "Your studio, your site, your students' music, playable.",
  sub: "A studio website and student portal for independent music teachers and small studios, set up for you. Built by a working drum teacher.",
  featuresHeading: "What you get",
  features: [
    "Your own studio site with lessons, rates and a contact form",
    "A student and family portal with lessons, notes and assignments",
    "Stripe billing with invoices, family discounts, credits and reminders",
    "Sheet music and drum tabs students can play in the browser: follow along, slow down, loop. From your own arrangements.",
    "Assignments with practice progress",
    "Online courses",
  ],
  demo: { label: "See the live demo", href: "/" },
  beta: {
    spots: 5,
    heading: "Beta",
    offer:
      "Free for the first 2 months, then the founding price: $9 a month for 12 months (regular $14 a month or $140 a year).",
    multiTeacher: "Studios with several teachers: ask me.",
    spotsOpen: (open: number, total: number) => `${open} of ${total} spots open.`,
    allTaken: "All spots are taken.",
    fullHeading: "The beta is full.",
    fullBody: "Leave your details and I'll put you on the waitlist for the next round.",
    applyHeading: "Apply for the beta",
    waitlistHeading: "Join the waitlist",
    applyButton: "Send application",
    waitlistButton: "Join the waitlist",
    thanks: "Thanks. Your application is in. I reply within a few days.",
    waitlistThanks: "Thanks. You're on the waitlist for the next round. I reply within a few days.",
  },
  openSource: {
    text: "Open source (AGPL): the code is free to run yourself. You pay for the hosting, setup and support.",
    repo: { label: "View the repository", href: "https://github.com/DanielFGray/dfg.rocks" },
  },
  formNote: "I set up each beta studio myself, so spots are limited. I'll reply within a few days.",
};
