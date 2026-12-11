/**
 * The role policy: which capability each role holds. Navigation, route guards, loaders and pages
 * ask `roleCan(role, capability)`; none of them compares a role name. The server enforces the same
 * rules with RLS and its own guards, so this table only decides what the client shows and
 * where it sends the visitor.
 *
 * A teacher holds every staff capability (people, messaging students, assignments) and none
 * of the admin-only ones (business data, billing, content, role changes). A visitor with no role,
 * such as a free member, holds no capability.
 */
export const capabilities = [
  /** Open the people list and a person's detail page. */
  "viewPeople",
  /** See every student's conversation and write to any student. Others write to staff only. */
  "messageStudents",
  /** Assign materials to students and review all assignments. */
  "manageAssignments",
  /** Act on lessons, library, submissions, courses, billing and roles. */
  "administer",
  /** Pay bills as a family payer; staff see everyone's bills elsewhere instead. */
  "payBills",
] as const;

export type Capability = (typeof capabilities)[number];

const staff: readonly Capability[] = ["viewPeople", "messageStudents", "manageAssignments"];

const policy: Record<string, readonly Capability[]> = {
  admin: [...staff, "administer"],
  teacher: staff,
  parent: ["payBills"],
  student: ["payBills"],
};

/** Whether `role` (null for a signed-out visitor or one with no role) holds `capability`. */
export function roleCan(role: string | null | undefined, capability: Capability): boolean {
  return role != null && (policy[role]?.includes(capability) ?? false);
}

/** The shape pages read from `useAuth().can`. */
export type CanFn = (capability: Capability) => boolean;
