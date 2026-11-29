import { describe, expect, it } from "vitest";
import { APPEARED, baselined, count, isNew, looked, noSeen } from "./news";

const cinema = { name: "Cinema", items: [{ added: 100 }, { added: 300 }, {}] };
const dramas = { name: "Dramas", items: [{ added: 50 }] };

describe("what's new in a category", () => {
  it("marks everything seen as it stands the first time, so day one shows no counts", () => {
    const s = baselined(noSeen(), [cinema, dramas]);
    expect(s.seen).toEqual({ Cinema: 300, Dramas: 50 });
    expect(s.recent).toBe(300);
    expect(count(cinema.items, s.seen.Cinema)).toBe(0);
  });

  it("gives a category the provider adds later a dot, not a count of everything in it", () => {
    const s = baselined({ seen: { Cinema: 300, Dramas: 50 }, recent: 300 }, [cinema, dramas, { name: "Christmas", items: [{ added: 900 }] }]);
    expect(s.seen.Christmas).toBe(APPEARED);
    expect(count([{ added: 900 }], s.seen.Christmas)).toBe(0);
    expect(isNew(900, s.seen.Christmas)).toBe(false);
  });

  it("counts titles added after the last look, by provider time", () => {
    expect(count([...cinema.items, { added: 301 }, { added: 400 }], 300)).toBe(2);
    expect(isNew(301, 300)).toBe(true);
    expect(isNew(300, 300)).toBe(false);
    expect(isNew(500, undefined)).toBe(false);
  });

  it("saves the newest held when looked at, never going backwards", () => {
    expect(looked([{ added: 400 }], 300)).toBe(400);
    expect(looked([{ added: 100 }], 300)).toBe(300);
    expect(looked([{ added: 100 }], APPEARED)).toBe(100);
  });

  it("leaves what it knows unchanged", () => {
    const s = { seen: { Cinema: 300 }, recent: 300 };
    expect(baselined(s, [cinema])).toBe(s);
  });
});
