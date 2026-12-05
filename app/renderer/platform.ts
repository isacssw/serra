// The computer the app runs on (`process.platform` in main, from `app.info`), for choices only macOS has, such as the
// Keychain. Null until main answers, or outside Electron.
import { useEffect, useState } from 'react';
import { serra } from './bridge.ts';

export const usePlatform = (): string | null => {
  const [platform, setPlatform] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void serra()?.app.info().then((info) => { if (live) setPlatform(info.platform); }, () => {});
    return () => { live = false; };
  }, []);
  return platform;
};
