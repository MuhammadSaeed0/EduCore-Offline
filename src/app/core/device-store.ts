/** What the browser keeps about this device: IndexedDB, as only it takes keys that stay unreadable. */

const databaseName = 'educore-device';
const storeName = 'keys';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const request = work(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export const deviceStore = {
  read: <T>(name: string) =>
    withStore('readonly', (store) => store.get(name)) as Promise<T | undefined>,
  write: async (name: string, value: unknown): Promise<void> => {
    await withStore('readwrite', (store) => store.put(value, name));
  },
};
