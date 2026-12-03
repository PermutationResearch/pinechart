import { describe, expect, it } from "vitest";
import { fingerprint, syncWithLibrary, takeLibraryVersion, type LibraryScript } from "../src/library";

const v1 = `//@version=6\nindicator("Funding")\nplot(close)\n`;
const v2 = `//@version=6\nindicator("Funding")\nplot(close, "new")\n`;
const lib = (code: string): LibraryScript[] => [{ id: "./pine/library/funding.pine", name: "Funding", code }];

describe("syncWithLibrary", () => {
  it("updates an indicator nobody edited when the library changes", () => {
    const ind = { code: v1, library: "./pine/library/funding.pine", libraryHash: fingerprint(v1) };
    expect(syncWithLibrary(ind, lib(v2))).toBe("updated");
    expect(ind.code).toBe(v2);
    expect(ind.libraryHash).toBe(fingerprint(v2));
  });

  it("leaves an edited indicator alone and reports the update", () => {
    const edited = v1.replace("plot(close)", "plot(open)");
    const ind = { code: edited, library: "./pine/library/funding.pine", libraryHash: fingerprint(v1) };
    expect(syncWithLibrary(ind, lib(v2))).toBe("update-available");
    expect(ind.code).toBe(edited);
    expect(takeLibraryVersion(ind, lib(v2))).toBe(true);
    expect(ind.code).toBe(v2);
  });

  it("links an indicator added before tracking by its title, without overwriting it", () => {
    const ind: { code: string; library?: string; libraryHash?: string } = { code: v1 };
    expect(syncWithLibrary(ind, lib(v2))).toBe("update-available");
    expect(ind.library).toBe("./pine/library/funding.pine");
    expect(ind.code).toBe(v1);
  });

  it("marks a matching indicator current, and ignores scripts not from the library", () => {
    expect(syncWithLibrary({ code: v2 }, lib(v2))).toBe("current");
    expect(syncWithLibrary({ code: `indicator("Mine")` }, lib(v2))).toBe("none");
  });
});
