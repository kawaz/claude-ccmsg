// The ids the daemon gives what it sends into a peer socket.
import { describe, expect, test } from "bun:test";
import { parseDirectDeliveries, renderAddressedDelivery } from "@ccmsg/protocol";
import { createMidIssuer } from "../src/mid-issuer.ts";

const MID_RE = /^[0-9a-f]{32}\/\d+$/;

describe("createMidIssuer", () => {
  test("counts from 1 under one instance id; each issuer draws its own id", () => {
    const issue = createMidIssuer();
    const first = issue();
    const second = issue();
    expect(first).toMatch(MID_RE);
    expect(first.endsWith("/1")).toBe(true);
    expect(second).toBe(`${first.slice(0, 32)}/2`);
    expect(createMidIssuer()().slice(0, 32)).not.toBe(first.slice(0, 32));
  });
});

// The transcript readers take an envelope for a direct one only when its mid
// has the shape this issuer gives (ccmsg-direct-transcript.ts): what the
// daemon delivers must read back as the message it is.
describe("an envelope the daemon renders with an issued mid", () => {
  test("reads back as a direct message", () => {
    const sid = "11111111-2222-4333-8444-555555555555";
    const mid = createMidIssuer()();
    const envelope = renderAddressedDelivery({ mid, from: sid, text: "届いた" });
    expect(parseDirectDeliveries(envelope)).toEqual([
      { mid, from: sid, fromLabel: `ccmsg:${sid}`, text: "届いた" },
    ]);
  });
});
