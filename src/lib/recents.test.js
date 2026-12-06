import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_RECENTS, readRecents, recentsToResults, rememberRecent } from "./recents.js";

function memoryStore(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (key) => (Object.hasOwn(data, key) ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
  };
}

const jfk = { kind: "airport", id: "KJFK", code: "JFK", name: "John F. Kennedy International Airport" };
const ual = { kind: "flight", id: "abc123", callsign: "UAL123", airline: "United", country: "United States" };

describe("recents", () => {
  it("returns an empty list when nothing is stored", () => {
    assert.deepEqual(readRecents(memoryStore()), []);
    assert.deepEqual(readRecents(memoryStore({ "meridian.recents": "nope" })), []);
  });

  it("remembers airports and flights, newest first, without duplicates", () => {
    const storage = memoryStore();
    rememberRecent(jfk, storage);
    rememberRecent(ual, storage);
    rememberRecent({ ...jfk, name: "JFK" }, storage);
    assert.deepEqual(readRecents(storage), [
      { kind: "airport", id: "KJFK", code: "JFK", name: "JFK" },
      { kind: "flight", id: "abc123", callsign: "UAL123", airline: "United", country: "United States" },
    ]);
  });

  it("keeps only the last few picks", () => {
    const storage = memoryStore();
    for (let i = 0; i < MAX_RECENTS + 2; i += 1) {
      rememberRecent({ kind: "airport", id: `K${i}`, code: `A${i}`, name: `Airport ${i}` }, storage);
    }
    const recents = readRecents(storage);
    assert.equal(recents.length, MAX_RECENTS);
    assert.equal(recents[0].id, `K${MAX_RECENTS + 1}`);
    assert.equal(recents.at(-1).id, "K2");
  });

  it("turns stored picks into search rows with a heading", () => {
    assert.deepEqual(recentsToResults([]), []);
    assert.deepEqual(recentsToResults([jfk]), [{ kind: "heading", text: "Recent" }, jfk]);
  });
});
