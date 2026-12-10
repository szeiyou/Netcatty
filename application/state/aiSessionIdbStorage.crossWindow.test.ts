import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { installFakeIndexedDb } from './testSupport/fakeIndexedDb';
import { installBrowserLockFixture } from '../testSupport/browserLockFixture';
import { STORAGE_KEY_AI_SESSIONS_IDB_RECOVERY } from '../../infrastructure/config/storageKeys';

test('a peer measuring history waits for an active cross-window read instead of quarantining it', async () => {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const dom = new JSDOM('', { url: 'http://localhost' });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage });
  installBrowserLockFixture();
  const idb = installFakeIndexedDb();
  const a = await import(String('./aiSessionIdbStorage.ts?window=reader')) as typeof import('./aiSessionIdbStorage');
  const b = await import(String('./aiSessionIdbStorage.ts?window=measure')) as typeof import('./aiSessionIdbStorage');
  let releaseRead = () => {};
  let reading: ReturnType<typeof a.idbGetAllSessions> | undefined;
  let measuring: ReturnType<typeof b.measureAiSessionStorageUsage> | undefined;
  try {
    const db = await a.openAiSessionsIdb();
    const session = { id: 'healthy', title: 'healthy', agentId: 'agent', scope: { type: 'terminal', targetId: 't' }, messages: [], createdAt: 1, updatedAt: 1 };
    await a.idbPutSession(db, session as Parameters<typeof a.idbPutSession>[1]);
    let started!: () => void;
    const readStarted = new Promise<void>(resolve => { started = resolve; });
    const originalTransaction = db.transaction.bind(db);
    let delayFirstRead = true;
    db.transaction = ((...args: Parameters<typeof db.transaction>) => {
      const tx = originalTransaction(...args);
      const originalStore = tx.objectStore.bind(tx);
      tx.objectStore = ((name: string) => {
        const store = originalStore(name);
        if (name === 'sessions' && args[1] === 'readonly' && delayFirstRead) {
          const originalGet = store.get.bind(store);
          store.get = ((key: IDBValidKey) => {
            if (!delayFirstRead) return originalGet(key);
            delayFirstRead = false;
            const req = { result: session, error: null, onsuccess: null as null | (() => void), onerror: null };
            releaseRead = () => queueMicrotask(() => req.onsuccess?.());
            started();
            return req as unknown as IDBRequest;
          }) as typeof store.get;
        }
        return store;
      }) as typeof tx.objectStore;
      return tx;
    }) as typeof db.transaction;
    reading = a.idbGetAllSessions(db);
    await readStarted;
    assert.equal(JSON.parse(dom.window.localStorage.getItem(STORAGE_KEY_AI_SESSIONS_IDB_RECOVERY)!).pendingReadId, 'healthy');
    let measured = false;
    measuring = b.measureAiSessionStorageUsage(new AbortController().signal).then(value => { measured = true; return value; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(measured, false, 'peer must wait for the live reader');
    assert.deepEqual(b.getQuarantinedAiSessionIds(), []);
    releaseRead();
    assert.deepEqual((await reading).map(s => s.id), ['healthy']);
    assert.deepEqual(await measuring, { recordCount: 1, jsonBytes: Buffer.byteLength(JSON.stringify(session)), unmeasuredCount: 0 });
    assert.equal(dom.window.localStorage.getItem(STORAGE_KEY_AI_SESSIONS_IDB_RECOVERY), null);
  } finally {
    releaseRead();
    await Promise.allSettled([reading, measuring]);
    a.resetAiSessionsIdbForTests(); b.resetAiSessionsIdbForTests(); idb.restore(); dom.window.close();
    for (const [key, descriptor] of [['navigator', previousNavigator], ['localStorage', previousStorage]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
