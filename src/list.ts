/**
 * Every item of a list, page after page, following `next_cursor`.
 * `page` gets one page; `name` is the field of the page that holds the items.
 */
export async function* paginate<K extends string, T>(
  page: (cursor: string | undefined) => Promise<Record<K, readonly T[]> & { next_cursor?: string | null | undefined }>,
  name: K,
): AsyncGenerator<T, void, undefined> {
  let cursor: string | undefined;
  do {
    const answer = await page(cursor);
    yield* answer[name];
    cursor = answer.next_cursor || undefined;
  } while (cursor !== undefined);
}
