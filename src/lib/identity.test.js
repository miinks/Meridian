import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { categoryLabel, formatAircraft, lookupAirline } from "./identity.js";

const AIRLINES = { AAL: "American Airlines", AA: "American Airlines", UAL: "United Airlines", B6: "JetBlue" };

describe("formatAircraft", () => {
  it("prefers manufacturer, model, and typecode", () => {
    assert.equal(
      formatAircraft({ manufacturer: "Boeing", model: "737-800", typecode: "B738" }, 0),
      "Boeing 737-800 (B738)",
    );
  });

  it("does not repeat the manufacturer when the model already includes it", () => {
    assert.equal(
      formatAircraft({ manufacturer: "Cessna", model: "Cessna Citation III", typecode: "C650" }, 0),
      "Cessna Citation III (C650)",
    );
  });

  it("falls back to model, then typecode", () => {
    assert.equal(formatAircraft({ model: "A320", typecode: "A320" }, 4), "A320 (A320)");
    assert.equal(formatAircraft({ model: "A320" }, 4), "A320");
    assert.equal(formatAircraft({ typecode: "B77W" }, 6), "B77W");
  });

  it("uses the OpenSky category when the type is unknown", () => {
    assert.equal(formatAircraft({}, 6), "Heavy aircraft");
    assert.equal(formatAircraft(null, 8), "Rotorcraft");
    assert.equal(formatAircraft(undefined, 14), "UAV");
  });

  it("never prints Unknown type", () => {
    for (const category of [0, 1, 13, 15, "", null, undefined, "Aircraft"]) {
      const label = formatAircraft({}, category);
      assert.notEqual(label, "Unknown type");
      assert.equal(label, "Aircraft");
    }
  });
});

describe("lookupAirline", () => {
  it("reads ICAO and IATA callsigns from one table", () => {
    assert.deepEqual(lookupAirline("AAL123", AIRLINES), {
      code: "AAL",
      name: "American Airlines",
      flight: "American Airlines 123",
    });
    assert.equal(lookupAirline("aal012", AIRLINES).flight, "American Airlines 12");
    assert.equal(lookupAirline("AA456", AIRLINES).name, "American Airlines");
    assert.equal(lookupAirline("B6123", AIRLINES).name, "JetBlue");
    assert.equal(lookupAirline("UAL", AIRLINES).flight, "United Airlines");
  });

  it("skips registrations and unknown codes", () => {
    assert.equal(lookupAirline("N12345", AIRLINES), null);
    assert.equal(lookupAirline("C-GABC", AIRLINES), null);
    assert.equal(lookupAirline("ZZZ100", AIRLINES), null);
    assert.equal(lookupAirline("", AIRLINES), null);
    assert.equal(lookupAirline("AAL123"), null);
  });
});

describe("categoryLabel", () => {
  it("names the usual OpenSky categories", () => {
    assert.equal(categoryLabel(2), "Light aircraft");
    assert.equal(categoryLabel(4), "Large aircraft");
    assert.equal(categoryLabel(6), "Heavy aircraft");
    assert.equal(categoryLabel(8), "Rotorcraft");
  });
});
