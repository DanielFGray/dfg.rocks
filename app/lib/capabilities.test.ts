import { describe, expect, it } from "vitest";
import type { UserRole } from "../../shared/schemas.js";
import { userCan, capabilities } from "./capabilities.js";

describe("role matrix", () => {
  const held = (role: UserRole | null) => capabilities.filter((c) => userCan({ role }, c));

  it("gives an admin the staff capabilities and administer", () => {
    expect(held("admin")).toEqual([
      "viewPeople",
      "messageStudents",
      "manageAssignments",
      "administer",
      "useProgram",
    ]);
  });

  it("gives a teacher the staff capabilities and a testimonial, and not administer", () => {
    expect(held("teacher")).toEqual([
      "viewPeople",
      "messageStudents",
      "manageAssignments",
      "useProgram",
      "writeTestimonial",
    ]);
  });

  it.each(["parent", "student"] as const)("gives a %s the learner capabilities", (role) => {
    expect(held(role)).toEqual([
      "useProgram",
      "messageStaff",
      "practice",
      "writeTestimonial",
      "payBills",
    ]);
  });

  it("gives a free member (null role) only staff messaging", () => {
    expect(held(null)).toEqual(["messageStaff"]);
  });

  it("gives a signed-out visitor no capability", () => {
    expect(capabilities.filter((c) => userCan(null, c))).toEqual([]);
  });
});
