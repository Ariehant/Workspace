import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { OfflineStore } from './offline';

const doc = (text: string) => new TextEncoder().encode(text);
const names = async () => (await indexedDB.databases()).map((d) => d.name).sort();

/** A database as versions before per-account ones left it. */
async function legacyDatabase(entries: Record<string, Uint8Array>) {
  const req = indexedDB.open('workspace-offline', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('docs');
    req.result.createObjectStore('kept');
  };
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction('docs', 'readwrite');
  for (const [key, value] of Object.entries(entries)) tx.objectStore('docs').put(value, key);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

beforeEach(async () => {
  for (const name of await names()) {
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(name!);
      req.onsuccess = req.onerror = resolve;
    });
  }
});

describe('the offline copy', () => {
  it('keeps each account apart', async () => {
    const ada = (await OfflineStore.open('ada', 'ws'))!;
    await ada.putDoc('secret', doc('Ada only'));
    const bob = (await OfflineStore.open('bob', 'ws'))!;
    expect(await bob.getDoc('secret')).toBeNull();
    expect(await ada.getDoc('secret')).toEqual(doc('Ada only'));
    expect(await names()).toEqual(['workspace-offline:ada', 'workspace-offline:bob']);
  });

  it('moves the copy from before to the account it was kept for, and only that one', async () => {
    await legacyDatabase({ 'ws/page': doc('kept before') });
    const bob = (await OfflineStore.open('bob', 'ws', 'ada'))!;
    expect(await bob.getDoc('page')).toBeNull();
    expect(await names()).toEqual(['workspace-offline:bob']);

    await legacyDatabase({ 'ws/page': doc('kept before') });
    const ada = (await OfflineStore.open('ada', 'ws', 'ada'))!;
    expect(await ada.getDoc('page')).toEqual(doc('kept before'));
    expect(await names()).toEqual(['workspace-offline:ada', 'workspace-offline:bob']);
  });

  it('signing out deletes the account’s copy, even while another tab has it open', async () => {
    const otherTab = (await OfflineStore.open('ada', 'ws'))!;
    await otherTab.putDoc('page', doc('text'));
    await OfflineStore.open('bob', 'ws');

    await OfflineStore.clear('ada');
    // The other tab let go (so the deletion wasn't blocked) and keeps nothing more.
    expect(await names()).toEqual(['workspace-offline:bob']);
    await expect(otherTab.putDoc('page', doc('after'))).rejects.toThrow(/closed/);
    expect(await names()).toEqual(['workspace-offline:bob']);
  });
});
