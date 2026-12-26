import { useEffect, useState } from 'react';

const icons = {
  settings: 'M3 7h6m4 0h8M3 17h10m4 0h4M9 4v6h4V4zM13 14v6h4v-6z',
  menu: 'M3 6h18M3 12h18M3 18h18',
  full: 'M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5',
  exit: 'M3 8h5V3m8 0v5h5M3 16h5v5m8 0v-5h5',
  pic: 'M3 3h18v18H3zM4 18l5-5 3 3 5-6 4 5M10 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  camera: 'M2 6h5l2-3h6l2 3h5v14H2zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  flip: 'M3 10a9 9 0 0 1 16-4l2 3m0-6v6h-6M21 14a9 9 0 0 1-16 4l-2-3m0 6v-6h6',
  check: 'M4 12l5 5L20 6', x: 'M5 5l14 14M19 5 5 19',
  list: 'M9 5h12M9 12h12M9 19h12M3 5h.5M3 12h.5M3 19h.5',
  down: 'M6 9l6 6 6-6', pause: 'M8 5v14M16 5v14',
  back: 'M20 12H4m7-7-7 7 7 7', cloud: 'M6 18a5 5 0 1 1 0-10A7 7 0 0 1 19 10a4 4 0 0 1 0 8M12 21V11m-4 4 4-4 4 4',
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]}/></svg>;
}

// Preferences must never prevent work in private browsing. No photos or credentials here.
export function usePreference(owner: string, name: string, fallback = '') {
  const key = 'staff:' + owner.length + ':' + owner + ':' + name;
  const [value, set] = useState(() => {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  });
  function save(next: string) {
    set(next);
    try { localStorage.setItem(key, next); } catch { /* use in-memory preference */ }
  }
  return [value, save] as const;
}

export function useKeepAwake(active: boolean) {
  useEffect(() => {
    if (!active || !navigator.wakeLock) return;
    let lock: WakeLockSentinel | undefined;
    let epoch = 0;
    function release() {
      epoch++;
      void lock?.release().catch(() => {});
      lock = undefined;
    }
    async function request() {
      release();
      if (document.visibilityState !== 'visible') return;
      const current = epoch;
      try {
        const next = await navigator.wakeLock.request('screen');
        if (current !== epoch) await next.release();
        else lock = next;
      } catch { /* Battery policy and embedded browsers may refuse. */ }
    }
    void request();
    document.addEventListener('visibilitychange', request);
    return () => { release(); document.removeEventListener('visibilitychange', request); };
  }, [active]);
}
