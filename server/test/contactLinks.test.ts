import { describe, expect, it } from "@effect/vitest";
import {
  inboxPath,
  offeredMethods,
  replyLink,
  type ContactLead,
} from "../../shared/contactLinks.js";

const lead: ContactLead = {
  name: "Jane Doe",
  email: "jane@example.com",
  phone: "(409) 555-0100",
  instrument: "drums",
  contact_methods: ["email", "text"],
};

describe("contact links", () => {
  // Mail and SMS apps print a `+` from form encoding as is, so a space must be %20.
  it("builds replies that dial a US number and keep spaces in the draft", () => {
    expect(replyLink(lead, "email")).toBe(
      "mailto:jane@example.com?subject=Your%20drum%20lesson%20inquiry&body=Hi%20Jane%2C%0A%0AThanks%20for%20reaching%20out%20about%20drum%20lessons!%20",
    );
    expect(replyLink(lead, "call")).toBe("tel:+14095550100");
    expect(replyLink(lead, "text")).toBe(
      "sms:+14095550100?&body=Hi%20Jane!%20Thanks%20for%20reaching%20out%20about%20drum%20lessons.%20",
    );
  });

  it("offers every method a row allows when the visitor named none", () => {
    expect(offeredMethods(lead)).toEqual(["email", "text"]);
    expect(offeredMethods({ ...lead, contact_methods: [] })).toEqual(["email", "call", "text"]);
    expect(offeredMethods({ ...lead, contact_methods: [], phone: null })).toEqual(["email"]);
  });

  it("links to a row in the inbox by id alone", () => {
    expect(inboxPath("abc")).toBe("/submissions?id=abc");
    expect(inboxPath("abc", "invite")).toBe("/submissions?id=abc&action=invite");
  });
});
