// Disposable originals have no access to the stores for drafts or the delivery queue.
interface Original { id: number; owner: string; game: string; time: number; file: Blob }
const lifetime = 7 * 24 * 60 * 60 * 1000;

export async function originals(owner: string, game: string, file?: Blob, now = Date.now()): Promise<Original[]> {
  if (!owner || !game) return [];
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('sapientum-photo-originals', 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<Original[]>((resolve, reject) => {
      const tx = db.transaction('photos', 'readwrite');
      const photos = tx.objectStore('photos');
      const result: Original[] = [];
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      if (file) photos.add({ owner, game, time: now, file });
      // Serialize insertion and eviction across tabs. Limit total retained data on a shared device.
      let count = 0;
      const request = photos.openCursor(null, 'prev');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const row = cursor.value as Original;
        if (row.time <= now - lifetime || ++count > 3) cursor.delete();
        else if (row.owner === owner && row.game === game) result.push(row);
        cursor.continue();
      };
    });
  } finally { db.close(); }
}

export function downloadOriginal(row: Original) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(row.file);
  link.download = 'original-' + row.id + (row.file.type === 'image/png' ? '.png' : '.jpg');
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
