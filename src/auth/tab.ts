// A duplicated tab gets a copy of sessionStorage, and with it the refresh token. A token works once:
// the second tab to use it would end the session of both. Each tab therefore holds a lock under its
// own name. A tab that finds its name already held is a copy, and drops the copied token.

export type Locks = Pick<LockManager, 'request'>;

function hold(page: Window, locks: Locks, name: string): Promise<boolean> {
  return new Promise((resolve) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        if (!lock) return undefined;
        // Held until the page is left, so that a reload of this tab gets the name back.
        return new Promise<void>((release) => {
          page.addEventListener('pagehide', () => release(), { once: true });
          page.addEventListener('pageshow', () => void hold(page, locks, name), { once: true });
        });
      })
      // Without locks there is no protection, and no reason to sign anyone out.
      .catch(() => resolve(true));
  });
}

/** `key` is the name in sessionStorage under which the tab keeps its own name. */
export async function claimTab(page: Window, key: string, dropCopy: () => void): Promise<void> {
  const locks: Locks | undefined = page.navigator?.locks;
  if (!locks) return;
  const storage = page.sessionStorage;
  const id = storage.getItem(key);
  if (id && (await hold(page, locks, `${key}.${id}`))) return;
  if (id) dropCopy();
  const own = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  storage.setItem(key, own);
  await hold(page, locks, `${key}.${own}`);
}
