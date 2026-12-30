import type { UserRole } from "../../shared/schemas.js";

/**
 * The role policy: which capability each account holds. Navigation, route guards, pages and the
 * server functions that load them ask `userCan(user, capability)`; none of them compares a role
 * name. RLS and the API's guards stay the authority over data, so this table decides what the
 * portal shows, where it sends the visitor and which data a page asks for.
 *
 * A teacher holds every staff capability (people, messaging students, assignments) and none of
 * the admin-only ones (business data, billing, content, role changes). A free member (an account
 * whose role is null: signed in, not admitted) holds only staff messaging, so the lesson program's
 * pages are closed to them. Public content needs no capability, since every signed-in account may
 * read it.
 */
export const capabilities = [
  /** Open the people list and a person's detail page. */
  "viewPeople",
  /** Read every member's conversation with staff and write to any member. */
  "messageStudents",
  /** Assign materials to students and review all assignments. */
  "manageAssignments",
  /** Act on lessons, library, submissions, courses, billing, settings and roles. */
  "administer",
  /** Open the lesson program's pages: lessons, assignments and family. */
  "useProgram",
  /** Write to staff in one's own conversation (the active child's, for a parent acting for one). */
  "messageStaff",
  /** Track listening time and self-reviews on one's own or the active child's assignments. */
  "practice",
  /** Write the one testimonial the public site may show. */
  "writeTestimonial",
  /** Pay bills as a family payer; staff see everyone's bills elsewhere instead. */
  "payBills",
] as const;

export type Capability = (typeof capabilities)[number];

const staff: readonly Capability[] = [
  "useProgram",
  "viewPeople",
  "messageStudents",
  "manageAssignments",
];
const learner: readonly Capability[] = [
  "useProgram",
  "messageStaff",
  "practice",
  "writeTestimonial",
  "payBills",
];

const policy = {
  admin: [...staff, "administer"],
  teacher: [...staff, "writeTestimonial"],
  parent: learner,
  student: learner,
} satisfies Record<UserRole, readonly Capability[]>;

const freeMember: readonly Capability[] = ["messageStaff"];

/** An account as the policy reads it: a null role is a free member. */
export type PolicySubject = { readonly role: UserRole | null };

/** Whether `user` holds `capability`. A signed-out visitor (no user) holds none. */
export function userCan(user: PolicySubject | null | undefined, capability: Capability): boolean {
  if (!user) return false;
  return (user.role === null ? freeMember : policy[user.role]).includes(capability);
}

/** The shape pages read from `useAuth().can`. */
export type CanFn = (capability: Capability) => boolean;
