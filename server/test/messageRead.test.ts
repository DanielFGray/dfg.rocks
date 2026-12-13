import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { Messages } from "../services/messages.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";
import { sqlSession, unique } from "./sqlSession.js";

// Who may mark a message read: the member it is addressed to, or a parent acting for that member.

const db = sqlSession();
let teacherId = "";
let child: { id: string; session: string };
let sibling: { id: string; session: string };
let parent: Parent;
let strangerParent: Parent;

type Parent = { id: string; sessionActingFor: (studentId: string | null) => Promise<string> };

async function member(role: string, label: string) {
  const id = await db.createUser(role, label);
  return { id, session: await db.sessionFor(id) };
}

/** A parent in a family with `children`; a session of theirs can act for any child. */
async function parentOf(label: string, children: string[]): Promise<Parent> {
  const id = await db.createUser("parent", label);
  const family = await db.owner.query(
    `insert into app_public.families (slug, name) values ($1::text, $1::text) returning id`,
    [unique(`family-${label}`)],
  );
  // The billing contact joins first: a family cannot hold students without one.
  await db.owner.query(
    `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
     values ($1, $2, true, true)`,
    [family.rows[0].id, id],
  );
  for (const childId of children) {
    await db.owner.query(
      `insert into app_public.family_memberships (family_id, user_id) values ($1, $2)`,
      [family.rows[0].id, childId],
    );
  }
  return {
    id,
    sessionActingFor: async (studentId) => {
      const session = await db.owner.query(
        `insert into app_private.sessions (user_id, active_student_id) values ($1, $2) returning id`,
        [id, studentId],
      );
      return session.rows[0].id;
    },
  };
}

/** An unread message from the teacher to `recipientId`. */
async function messageTo(recipientId: string): Promise<string> {
  const message = await db.owner.query(
    `insert into app_public.messages (sender_id, recipient_id, body)
     values ($1, $2, 'See you Tuesday') returning id`,
    [teacherId, recipientId],
  );
  return message.rows[0].id;
}

const markRead = (session: string, messageId: string) =>
  runApiEffect(
    Messages.use((messages) => messages.markMessageRead(messageId)).pipe(
      withAuthContext(session),
      Effect.result,
    ),
  );

async function isRead(messageId: string): Promise<boolean> {
  const row = await db.owner.query(`select is_read from app_public.messages where id = $1`, [
    messageId,
  ]);
  return row.rows[0].is_read;
}

beforeAll(async () => {
  teacherId = await db.createUser("teacher");
  child = await member("student", "child");
  sibling = await member("student", "sibling");
  parent = await parentOf("parent", [child.id, sibling.id]);
  strangerParent = await parentOf("stranger", []);
}, 120_000);

afterAll(async () => {
  await db.end();
});

describe("marking a message read", () => {
  it("lets a parent acting for the child mark the child's message read", async () => {
    const id = await messageTo(child.id);

    await markRead(await parent.sessionActingFor(child.id), id);

    expect(await isRead(id)).toBe(true);
  });

  it("lets a child with their own login mark their own message read", async () => {
    const id = await messageTo(child.id);

    await markRead(child.session, id);

    expect(await isRead(id)).toBe(true);
  });

  it("leaves the child's message unread for a parent who is not acting for anyone", async () => {
    const id = await messageTo(child.id);

    await markRead(await parent.sessionActingFor(null), id);

    expect(await isRead(id)).toBe(false);
  });

  it("leaves a sibling's message unread while the parent acts for the other child", async () => {
    const siblingMessage = await messageTo(sibling.id);

    await markRead(await parent.sessionActingFor(child.id), siblingMessage);

    expect(await isRead(siblingMessage)).toBe(false);
  });

  it("leaves a message unread for a parent acting for a child outside their family", async () => {
    const id = await messageTo(child.id);

    await markRead(await strangerParent.sessionActingFor(child.id), id);

    expect(await isRead(id)).toBe(false);
  });

  it("does not let one child mark another child's message read", async () => {
    const id = await messageTo(child.id);

    await markRead(sibling.session, id);

    expect(await isRead(id)).toBe(false);
  });

  it("lets a recipient, or the parent acting for one, change nothing but is_read", async () => {
    const id = await messageTo(child.id);
    const acting = await parent.sessionActingFor(child.id);

    for (const session of [acting, child.session]) {
      await expect(
        db.asVisitor(session, `update app_public.messages set body = 'rewritten' where id = $1`, [
          id,
        ]),
      ).rejects.toThrow(/permission denied/);
      await expect(
        db.asVisitor(session, `update app_public.messages set sender_id = $2 where id = $1`, [
          id,
          child.id,
        ]),
      ).rejects.toThrow(/permission denied/);
    }
  });
});
