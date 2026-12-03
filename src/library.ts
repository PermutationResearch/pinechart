// Keeps indicators added from the bundled library in step with library updates,
// without overwriting a script the person edited.

export interface LibraryScript {
  /** Stable id: the library file path. */
  id: string;
  name: string;
  code: string;
}

export interface LinkedIndicator {
  code: string;
  /** Library id this indicator came from. */
  library?: string;
  /** Fingerprint of the library code it was last given; differs from its code once edited. */
  libraryHash?: string;
}

export type SyncState = "none" | "current" | "updated" | "update-available";

/** djb2 over the code, base 36: a fingerprint, not a security hash. */
export function fingerprint(code: string): string {
  let h = 5381;
  for (let i = 0; i < code.length; i++) h = ((h << 5) + h + code.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export const titleOf = (code: string) => /(?:indicator|study|strategy)\(\s*["']([^"']+)/.exec(code)?.[1];

/**
 * Updates `ind` in place:
 *  - unedited since it was added (its code still matches the fingerprint): take the new library code;
 *  - edited, or added before tracking existed (linked by title): leave it and report an update.
 */
export function syncWithLibrary(ind: LinkedIndicator, library: LibraryScript[]): SyncState {
  if (!ind.library) {
    const byTitle = library.find((l) => l.name === titleOf(ind.code));
    if (!byTitle) return "none";
    ind.library = byTitle.id;
  }
  const script = library.find((l) => l.id === ind.library);
  if (!script) return "none";
  const latest = fingerprint(script.code);
  const mine = fingerprint(ind.code);
  if (mine === latest) {
    ind.libraryHash = latest;
    return "current";
  }
  if (ind.libraryHash !== undefined && mine === ind.libraryHash) {
    ind.code = script.code;
    ind.libraryHash = latest;
    return "updated";
  }
  return "update-available";
}

/** Replace with the current library version (the person asked for it). */
export function takeLibraryVersion(ind: LinkedIndicator, library: LibraryScript[]): boolean {
  const script = library.find((l) => l.id === ind.library);
  if (!script) return false;
  ind.code = script.code;
  ind.libraryHash = fingerprint(script.code);
  return true;
}
