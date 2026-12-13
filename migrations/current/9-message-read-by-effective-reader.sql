-- A message is read by the person it is addressed to. A parent acting for a child reads the child's
-- messages, so the recipient test uses the effective user: the child while the parent acts for them
-- (and only a child in the parent's family), the signed-in user otherwise. A sibling the parent is
-- not acting for stays out of reach, and only `is_read` is writable (see the column grant).
drop policy if exists update_recipient on app_public.messages;
create policy update_recipient on app_public.messages for update
  using (recipient_id = app_public.current_effective_user_id());

-- Reading is the only change a visitor makes to a message. A table-wide update grant let the
-- recipient, and now a parent acting for them, rewrite the body, the sender or the recipient.
revoke update on app_public.messages from :DATABASE_VISITOR;
grant update (is_read) on app_public.messages to :DATABASE_VISITOR;
