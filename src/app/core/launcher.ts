/** Any page may send plain requests to this address; only the app's own page can add this header. */
export const launcherHeaders = { 'X-EduCore-Copy': '1', 'ngsw-bypass': '1' };

/** What the launcher serving this page can do; an older one lacks some of it. */
export interface LauncherMarker {
  /** Keeps copies of the data. */
  copy?: unknown;
  /** Has a key of its own that proves which computer this is, and keeps the activation note. */
  activation?: unknown;
}

/** The Windows launcher's answer; null when none serves this page (the website). */
export async function findLauncherMarker(): Promise<LauncherMarker | null> {
  if (location.hostname !== 'localhost') {
    return null;
  }
  // One failed request must not leave a whole session without the launcher.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch('/__educore', { cache: 'no-store', headers: launcherHeaders });
      return (await response.json().catch(() => null)) as LauncherMarker | null;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  return null;
}
