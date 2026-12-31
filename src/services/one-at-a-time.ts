/*
 * Work that first looks how much there is and then takes some of it (v26.2, R127): two people of a group at the same moment wait for each
 * other, so both can't take the same money. One server runs the app, so a queue in memory is enough.
 */
const queues = new Map<string, Promise<unknown>>();

export async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const mine = before.then(work, work);
  const settled = mine.catch(() => undefined);
  queues.set(key, settled);
  try {
    return await mine;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}
