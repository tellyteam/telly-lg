import { createCipheriv, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveKeys, formatCode, newCode, normaliseCode, open, providerTag, seal, sealBox } from "./crypto";
import { bundleJson, mergeBundles, parseBundle } from "./bundle";
import { normaliseServer, syncIdentity, type Provider } from "../model";
import { merge, parse, parseSection, sectionObject, trim, TOMBSTONE_MS, type Parcel } from "./parcel";
import { pull, push, type RelayRequest, type Transport } from "./client";
import { joinLink, newJoin, openJoin, parseJoinLink, sealJoin } from "./join";

/** Shared with the Fire TV and iPad tests: every client must produce exactly these. */
export const VECTOR = {
  code: "0123456789ABCDEF",
  mailbox: "",
  auth: "",
  key: "",
  device: "00112233aabbccdd",
  nonce: "000102030405060708090a0b",
  plaintext: '{"v":1}',
  sealed: "",
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fromHex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

describe("codes", () => {
  it("makes 16-character codes from the unambiguous alphabet", () => {
    const code = newCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    expect(normaliseCode(code)).toBe(code);
  });

  it("forgives dashes, spaces, lowercase and look-alike letters", () => {
    expect(normaliseCode("abcd-efgh jkmn-pqrs")).toBe("ABCDEFGHJKMNPQRS");
    expect(normaliseCode("OIL0-0000-0000-0000")).toBe("0110000000000000");
    expect(normaliseCode("ABCD")).toBeNull();
    expect(normaliseCode("ABCD-EFGH-JKMN-PQRU")).toBeNull(); // U isn't in the alphabet
  });

  it("formats in groups of four", () => {
    expect(formatCode("ABCDEFGHJKMNPQRS")).toBe("ABCD-EFGH-JKMN-PQRS");
  });
});

describe("keys and sealing", () => {
  const keys = deriveKeys(VECTOR.code);

  it("derive with HKDF-SHA256 exactly as the protocol says", () => {
    const node = (info: string) => new Uint8Array(hkdfSync("sha256", VECTOR.code, "telly-sync v1", info, 32));
    expect(keys.mailbox).toBe(hex(node("mailbox").subarray(0, 16)));
    expect(hex(keys.key)).toBe(hex(node("key")));
    expect(keys.auth).toBe(Buffer.from(node("auth")).toString("base64url"));
  });

  it("seal to the protocol's envelope, matching an independent AES-GCM", () => {
    const sealed = seal(keys, VECTOR.device, VECTOR.plaintext, fromHex(VECTOR.nonce));
    const cipher = createCipheriv("aes-256-gcm", keys.key, fromHex(VECTOR.nonce));
    cipher.setAAD(Buffer.from(`telly-sync v1|${keys.mailbox}|${VECTOR.device}`));
    const expected = Buffer.concat([Buffer.from([1]), fromHex(VECTOR.nonce), cipher.update(VECTOR.plaintext), cipher.final(), cipher.getAuthTag()]);
    expect(hex(sealed)).toBe(expected.toString("hex"));
  });

  it("open only with the right key and device", () => {
    const sealed = seal(keys, VECTOR.device, VECTOR.plaintext);
    expect(open(keys, VECTOR.device, sealed)).toBe(VECTOR.plaintext);
    expect(open(keys, "ffffffffffffffff", sealed)).toBeNull();
    expect(open(deriveKeys("1123456789ABCDEF"), VECTOR.device, sealed)).toBeNull();
    const tampered = sealed.slice();
    tampered[20] ^= 1;
    expect(open(keys, VECTOR.device, tampered)).toBeNull();
  });

  it("matches the shared test vector", () => {
    // Printed so the Kotlin and Swift tests can pin the same values.
    const sealed = hex(seal(keys, VECTOR.device, VECTOR.plaintext, fromHex(VECTOR.nonce)));
    expect({ mailbox: keys.mailbox, auth: keys.auth, key: hex(keys.key), sealed }).toMatchSnapshot();
  });
});

const parcel = (p: Partial<Parcel>): Parcel => ({ v: 1, at: 0, progress: {}, history: [], list: {}, cleared: 0, watched: {}, ...p });

describe("parcels", () => {
  it("drop anything that could carry a login", () => {
    const p = parse(JSON.stringify({
      v: 1, at: 5,
      progress: { "series/12.mkv": [1, 2, 3], "http://host/user/pass/12.ts": [1, 2, 3], "movie/5.mp4": [1, 0, 3] },
      history: [
        { kind: "film", id: "5", at: 1 },
        { kind: "live", id: "http://host/user/pass/1.ts", at: 1 },
        { kind: "series", id: "9", at: 1 },
        { kind: "series", id: "9", series: "4", at: 2, removed: true, extra: "x" },
      ],
      list: { "film:5": [1, true], "live:http://x": [1, true], "series:4": [1, "yes"] },
    }))!;
    expect(Object.keys(p.progress)).toEqual(["series/12.mkv"]);
    expect(p.history).toEqual([{ kind: "film", id: "5", at: 1 }, { kind: "series", id: "9", series: "4", at: 2, removed: true }]);
    expect(p.list).toEqual({ "film:5": [1, true] });
  });

  it("reject other versions and junk", () => {
    expect(parse('{"v":2}')).toBeNull();
    expect(parse("not json")).toBeNull();
  });

  it("merge newest-wins per key, with removals winning when newer", () => {
    const own = parcel({
      progress: { "series/1.mkv": [100, 1000, 10], "series/2.mkv": [500, 1000, 50] },
      history: [{ kind: "film", id: "7", at: 20 }, { kind: "live", id: "3", at: 5 }],
      list: { "film:7": [10, true] },
    });
    const other = parcel({
      progress: { "series/1.mkv": [900, 1000, 30], "series/2.mkv": [10, 1000, 40], "series/3.mkv": [5, 9, 1] },
      history: [{ kind: "film", id: "7", at: 30, removed: true }, { kind: "live", id: "4", at: 6 }],
      list: { "film:7": [20, false], "series:8": [5, true] },
    });
    const m = merge(own, [other], 100);
    expect(m.progress).toEqual({ "series/1.mkv": [900, 1000, 30], "series/2.mkv": [500, 1000, 50], "series/3.mkv": [5, 9, 1] });
    expect(m.history).toEqual([{ kind: "film", id: "7", at: 30, removed: true }, { kind: "live", id: "4", at: 6 }]);
    expect(m.list).toEqual({ "film:7": [20, false], "series:8": [5, true] });
    expect(m.at).toBe(100);
  });

  it("keep their own entry on a tie", () => {
    const own = parcel({ progress: { "series/1.mkv": [1, 9, 10] } });
    const other = parcel({ progress: { "series/1.mkv": [2, 9, 10] } });
    expect(merge(own, [other], 0).progress["series/1.mkv"]).toEqual([1, 9, 10]);
  });

  it("forget removals after 90 days, but never things still watched or listed", () => {
    const now = TOMBSTONE_MS + 1000;
    const t = trim(parcel({
      history: [{ kind: "film", id: "1", at: 0, removed: true }, { kind: "film", id: "2", at: 0 }],
      list: { "film:1": [0, false], "film:2": [0, true] },
    }), now);
    expect(t.history).toEqual([{ kind: "film", id: "2", at: 0 }]);
    expect(t.list).toEqual({ "film:2": [0, true] });
  });

  it("carry the watched record: newest wins, and an older app's section removes nothing", () => {
    const own = parcel({ watched: { "series:88": [10, true, "1234"], "film:5": [5, true, ""] } });
    expect(parse(JSON.stringify({ v: 1, at: 1, ...sectionObject(own) }))!.watched).toEqual(own.watched);
    const m = merge(own, [parcel({ watched: { "series:88": [20, false, ""], "film:6": [30, true, ""] } })], 100);
    expect(m.watched["series:88"]).toEqual([20, false, ""]);
    expect(Object.keys(m.watched).sort()).toEqual(["film:5", "film:6", "series:88"]);
    expect(merge(own, [parseSection({}, 50)], 100).watched).toEqual(own.watched);
    expect(Object.keys(merge(own, [parcel({ cleared: 7 })], 100).watched)).toEqual(["series:88"]);
  });

  it("carry category arrangements whole per kind: newest wins, a tie keeps its own, an older app removes nothing", () => {
    const own = parcel({ categories: { films: { pinned: ["Cinema"], hidden: ["Karaoke"], at: 10 }, live: { pinned: ["News"], hidden: [], at: 0 } } });
    expect(parse(JSON.stringify({ v: 1, at: 1, ...sectionObject(own) }))!.categories).toEqual(own.categories);
    const m = merge(own, [parcel({ categories: {
      films: { pinned: ["Action", "Cinema"], hidden: [], at: 20 },
      live: { pinned: ["Sport"], hidden: [], at: 0 },
      series: { pinned: ["Crime"], hidden: [], at: 0 },
    } })], 100).categories!;
    expect(m.films.pinned).toEqual(["Action", "Cinema"]);
    expect(m.live.pinned).toEqual(["News"]);
    expect(m.series.pinned).toEqual(["Crime"]);
    expect(merge(own, [parseSection({}, 50)], 100).categories).toEqual(own.categories);
  });

  it("drop unknown kinds and odd category names, and write nothing without an arrangement", () => {
    const p = parseSection({ categories: { films: { pinned: ["Cinema", 3, "", "Cinema"], hidden: ["x".repeat(201)], at: 5 }, radio: { pinned: ["A"], at: 1 }, series: { pinned: ["B"] } } }, 0);
    expect(p.categories).toEqual({ films: { pinned: ["Cinema"], hidden: [], at: 5 } });
    expect("categories" in sectionObject(parcel({}))).toBe(false);
  });
});

describe("relay round trip", () => {
  it("pushes sealed parcels and pulls only other devices' that open", async () => {
    const stored = new Map<string, Uint8Array>();
    const requests: RelayRequest[] = [];
    const transport: Transport = async (r) => {
      requests.push(r);
      const device = r.url.split("/").pop()!;
      if (r.method === "PUT") { stored.set(device, r.body!); return { status: 204, text: "" }; }
      const parcels = [...stored].map(([d, b]) => ({ device: d, body: Buffer.from(b).toString("base64") }));
      return { status: 200, text: JSON.stringify({ parcels }) };
    };
    const keys = deriveKeys(VECTOR.code);
    const tag = "aaaaaaaaaaaaaaaa";
    await push(transport, "https://relay.test/", keys, "aaaaaaaaaaaaaaaa", { at: 1, sections: { [tag]: parcel({ at: 1, list: { "film:1": [1, true] } }) } });
    await push(transport, "https://relay.test", keys, "bbbbbbbbbbbbbbbb", { at: 2, sections: {} });
    stored.set("cccccccccccccccc", new Uint8Array([1, 2, 3])); // junk is skipped
    const others = await pull(transport, "https://relay.test", keys, "bbbbbbbbbbbbbbbb", null);
    expect(others).toEqual([{ at: 1, sections: { [tag]: parcel({ at: 1, list: { "film:1": [1, true] } }) } }]);
    expect(requests[0].url).toBe(`https://relay.test/v1/${keys.mailbox}/aaaaaaaaaaaaaaaa`);
    expect(requests[0].auth).toBe(keys.auth);
    // Nothing readable leaves the device.
    expect(Buffer.from(stored.get("aaaaaaaaaaaaaaaa")!).toString("latin1")).not.toContain("film");
  });
});

describe("link", () => {
  it("carries only the code, and ignores an older app's relay", async () => {
    const { syncLink, parseSyncLink } = await import("./link");
    expect(syncLink("ABCDEFGHJKMNPQRS")).toBe("telly://sync?code=ABCDEFGHJKMNPQRS");
    expect(parseSyncLink("telly://sync?code=abcd-efgh-jkmn-pqrs")).toBe("ABCDEFGHJKMNPQRS");
    expect(parseSyncLink("telly://sync?code=ABCDEFGHJKMNPQRS&relay=https%3A%2F%2Frelay.example%2F")).toBe("ABCDEFGHJKMNPQRS");
    expect(parseSyncLink("https://evil.example/?code=ABCDEFGHJKMNPQRS")).toBeNull();
  });
});

describe("version 2", () => {
  const keys = deriveKeys("0123456789ABCDEF");

  it("makes the shared provider tags", () => {
    expect(normaliseServer(" Example.com:8080/ ")).toBe("http://example.com:8080");
    expect(normaliseServer("https://tv.example:443/")).toBe("https://tv.example");
    expect(normaliseServer("HTTP://tv.example:80")).toBe("http://tv.example");
    const xtream: Provider = { kind: "xtream", name: "A", server: " Example.com:8080/ ", username: "me", password: "secret", allowCleartext: true };
    const m3u: Provider = { kind: "m3u", name: "B", url: " https://example.com/list.m3u ", allowCleartext: false };
    expect(providerTag(keys, syncIdentity(xtream))).toBe("7a6c86b8dde4ea72");
    expect(providerTag(keys, syncIdentity(m3u))).toBe("ff2163ea5d23fc01");
    expect(syncIdentity(xtream)).not.toContain("secret");
    expect(providerTag(deriveKeys("1123456789ABCDEF"), syncIdentity(xtream))).not.toBe("7a6c86b8dde4ea72");
  });

  it("keeps each provider apart, and reads version 1 only as the only provider", () => {
    const a = parcel({ at: 10, progress: { "movie/1.mkv": [5, 10, 10] } });
    const b = parcel({ at: 10, progress: { "movie/1.mkv": [7, 10, 20] } });
    const back = parseBundle(bundleJson({ at: 30, sections: { aaaaaaaaaaaaaaaa: a, bbbbbbbbbbbbbbbb: b } }), "cccccccccccccccc")!;
    expect(back.sections.aaaaaaaaaaaaaaaa.progress["movie/1.mkv"][0]).toBe(5);
    expect(back.sections.bbbbbbbbbbbbbbbb.progress["movie/1.mkv"][0]).toBe(7);
    expect(back.sections.cccccccccccccccc).toBeUndefined();
    expect(Object.keys(parseBundle('{"v":2,"at":1,"providers":{"http://x":{"progress":{}}}}', null)!.sections)).toEqual([]);
    const v1 = '{"v":1,"at":5,"progress":{"movie/9.mp4":[1,2,5]},"history":[],"list":{},"cleared":0}';
    expect(Object.keys(parseBundle(v1, "dddddddddddddddd")!.sections)).toEqual(["dddddddddddddddd"]);
    expect(parseBundle(v1, null)!.sections).toEqual({});
    expect(parseBundle('{"v":3}', "dddddddddddddddd")).toBeNull();
  });

  it("merges only the providers this device has", () => {
    const theirs = parcel({ at: 2, progress: { "movie/1.mkv": [6, 10, 2] } });
    const m = mergeBundles({ at: 1, sections: { aaaaaaaaaaaaaaaa: parcel({ at: 1, progress: { "movie/1.mkv": [1, 10, 1] } }) } },
      [{ at: 2, sections: { aaaaaaaaaaaaaaaa: theirs, eeeeeeeeeeeeeeee: theirs } }], 3);
    expect(Object.keys(m.sections)).toEqual(["aaaaaaaaaaaaaaaa"]);
    expect(m.sections.aaaaaaaaaaaaaaaa.progress["movie/1.mkv"][0]).toBe(6);
  });

  it("ignores an older app's logins and never writes them back", () => {
    const old = '{"v":2,"at":5,"providers":{"aaaaaaaaaaaaaaaa":{"progress":{"movie/9.mp4":[1,2,5]}}},"logins":"AQABAgMEBQYHCAkKC7jlJIwRytFBbqbV37GRZNfWfA"}';
    const b = parseBundle(old, null)!;
    expect(b.sections.aaaaaaaaaaaaaaaa.progress["movie/9.mp4"][0]).toBe(1);
    const m = mergeBundles({ at: 6, sections: { aaaaaaaaaaaaaaaa: parcel({ at: 6 }) } }, [b], 7);
    expect(bundleJson(m)).not.toContain("logins");
  });
});

describe("joining by QR code", () => {
  const LINK = "https://tv.gettelly.app/#id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
  const NONCE = Uint8Array.from({ length: 12 }, (_, i) => i + 1);
  const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

  it("matches the shared join vector", () => {
    const j = parseJoinLink("telly://join?id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")!;
    const box = sealJoin(j, { code: "0123456789ABCDEF" }, NONCE);
    expect(Buffer.from(box).toString("hex")).toBe("010102030405060708090a0b0c7ec839ba88f1d2bc6e9252752327df1e757bd8bfd52e1480e77d847a23a8054b9746a38ee4fdc41370785a");
    expect(openJoin(j, box)).toEqual({ code: "0123456789ABCDEF" });
  });

  it("reads both forms of link, and shows the new one", () => {
    const old = parseJoinLink("telly://join?id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")!;
    const j = parseJoinLink(LINK)!;
    expect(j.id).toBe("00112233445566778899aabbccddeeff");
    expect(j.key).toEqual(old.key);
    expect(joinLink(j)).toBe(LINK);
    // Either order, unknown parameters, an upper-case id and host.
    expect(parseJoinLink("HTTPS://TV.GETTELLY.APP/#v=2&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8&id=00112233445566778899AABBCCDDEEFF")?.id).toBe(j.id);
    expect(parseJoinLink("https://tv.gettelly.app/join#id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")).toBeNull();
    expect(parseJoinLink("https://evil.example/#id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")).toBeNull();
    expect(parseJoinLink("http://tv.gettelly.app/#id=00112233445566778899aabbccddeeff&key=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")).toBeNull();
  });

  it("opens vector A, a provider alone", () => {
    const box = fromHex("010102030405060708090a0b0c7ec82aa783e299e229d0417d6b3181412c27c3c4b51524b7c43e9406b29418a4e981b9e54cf895bfe4fa98c9e7a89d2fe8933dc2eebb530957107ca10a2f57631a47331387c17fcc6967c31f895662cab8120a0a8f4cdcec58e6f77853894f51f3e4565fcf047d16d5a15293d9923ae0bae54bb4be0ed202164c83b2d9e959163a1370d08fa409c4f0c60f71f75a4cbbac013310a3aa08");
    const message = { provider: { kind: "xtream", name: "My TV", server: "example.com:8080", username: "me", password: "p@ss wörd", allowCleartext: true } } as const;
    expect(openJoin(parseJoinLink(LINK)!, box)).toEqual(message);
    expect(sealJoin(parseJoinLink(LINK)!, message, NONCE)).toEqual(box);
  });

  it("opens vector B, a code and a playlist", () => {
    const box = fromHex("010102030405060708090a0b0c7ec839ba88f1d2bc6e9252752327df1e757bd8bfd52e1480e77dd506eec419b3ed80fead4c8f97bddbc5d481e7e1da30ad836dccf6f7571c535f36ef4d2d1679051129199d9929943b618a55d45d7bc6b0405c4dcc4a91ad55faff7854d04d10e2e4405fde28620a8295fd40ca846ca9e0f005e2b718fd1d16508cffebfa6ed7ea178a5377d65ad6f4018d");
    expect(openJoin(parseJoinLink(LINK)!, box)).toEqual({
      code: "0123456789ABCDEF",
      provider: { kind: "m3u", name: "", url: "https://example.com/list.m3u", allowCleartext: false },
    });
  });

  it("reads a message only within its limits", () => {
    const j = newJoin();
    const raw = (o: unknown) => openJoin(j, sealBox(j.key, new TextEncoder().encode(`telly-join v1|${j.id}`), JSON.stringify(o), NONCE));
    const xtream = (p: Record<string, unknown>) => raw({ provider: { kind: "xtream", server: "example.com", username: "me", password: "pw", ...p } });
    // Trimmed, a missing name and switch read as empty and off, unknown fields ignored.
    expect(xtream({ server: " example.com:8080 ", username: " me ", password: " pw ", extra: 1 })).toEqual({
      provider: { kind: "xtream", name: "", server: "example.com:8080", username: "me", password: " pw ", allowCleartext: false },
    });
    expect(xtream({ server: "s".repeat(255), username: "u".repeat(255), password: "p".repeat(255), name: "n".repeat(60) })?.provider).toBeTruthy();
    expect(xtream({ server: "s".repeat(256) })).toBeNull();
    expect(xtream({ username: "u".repeat(256) })).toBeNull();
    expect(xtream({ password: "p".repeat(256) })).toBeNull();
    expect(xtream({ name: "n".repeat(61) })).toBeNull();
    expect(xtream({ password: "" })).toBeNull();
    expect(xtream({ allowCleartext: "yes" })).toBeNull();
    expect(raw({ provider: { kind: "m3u", url: `https://example.com/${"x".repeat(2048 - 20)}` } })?.provider).toBeTruthy();
    expect(raw({ provider: { kind: "m3u", url: `https://example.com/${"x".repeat(2048 - 19)}` } })).toBeNull();
    expect(raw({ provider: { kind: "stalker", url: "https://example.com" } })).toBeNull();
    // A bad code makes the whole message unreadable, even with a good provider.
    expect(raw({ code: "nope", provider: { kind: "m3u", url: "https://example.com/a.m3u" } })).toBeNull();
    // Codes are normalised, as when typed.
    expect(raw({ code: "0123-4567-89ab-cdef", extra: true })).toEqual({ code: "0123456789ABCDEF" });
  });

  it("reads nothing from a message with neither a code nor a provider", () => {
    const j = newJoin();
    expect(openJoin(j, sealJoin(j, {}))).toBeNull();
    expect(openJoin(j, sealBox(j.key, new TextEncoder().encode(`telly-join v1|${j.id}`), "[]", NONCE))).toBeNull();
  });

  it("opens only its own box", () => {
    const j = newJoin();
    const box = sealJoin(j, { code: "0123456789ABCDEF" });
    expect(openJoin(newJoin(), box)).toBeNull();
    expect(openJoin({ id: newJoin().id, key: j.key }, box)).toBeNull();
    expect(parseJoinLink(joinLink(j))?.id).toBe(j.id);
    expect(parseJoinLink("telly://sync?code=0123456789ABCDEF")).toBeNull();
  });
});
