/** "Amara Wijesinghe" -> "Amara W." — a reviewer's full name is never exposed. */
export function reviewerLabel(name: string): string {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'Customer';
    const [first, ...rest] = parts;
    const last = rest.at(-1);
    return last ? `${first} ${last[0]!.toUpperCase()}.` : first!;
}
