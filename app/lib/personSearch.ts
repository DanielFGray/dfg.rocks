/**
 * Whether a person-shaped row matches the People page's search text. Both the account list and
 * the free-members list filter with this, so the fields it reads have one owner.
 */
export function personMatchesSearch(
  person: {
    readonly name: string | null | undefined;
    readonly username: string;
    readonly email: string | null | undefined;
  },
  searchQuery: string,
): boolean {
  const query = searchQuery.toLowerCase();
  return (
    !query ||
    (person.name ?? "").toLowerCase().includes(query) ||
    person.username.toLowerCase().includes(query) ||
    (person.email ?? "").toLowerCase().includes(query)
  );
}
