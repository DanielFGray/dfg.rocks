import { describe, expect, it } from "vitest";
import { roleCan, capabilities } from "./capabilities.js";

describe("role matrix", () => {
  const held = (role: string | null) => capabilities.filter((c) => roleCan(role, c));

  it("gives an admin every capability except paying bills, which staff see in aggregate", () => {
    expect(held("admin")).toEqual(capabilities.filter((c) => c !== "payBills"));
  });

  it("gives a teacher the staff capabilities and not administer", () => {
    expect(held("teacher")).toEqual(["viewPeople", "messageStudents", "manageAssignments"]);
  });

  it.each(["parent", "student"])("gives %s only payBills", (role) => {
    expect(held(role)).toEqual(["payBills"]);
  });

  it.each([null, undefined, "unknown"])("gives %s no capability", (role) => {
    expect(held(role as string | null)).toEqual([]);
  });
});
