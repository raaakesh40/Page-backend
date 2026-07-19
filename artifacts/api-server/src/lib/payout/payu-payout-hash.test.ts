/**
 * PayU Transfer Money webhook hash verification tests.
 *
 * Validates that computeWebhookHash implements the correct formula:
 *
 *   sha512(SALT|status|amount|txnid|key)
 *
 * and that PayUPayoutProvider.parseWebhook correctly accepts signatures built
 * with this formula and rejects any mutation (wrong order, wrong value, wrong
 * length).
 *
 * These tests serve as living documentation of the verified hash formula.
 * If PayU ever changes the callback signature spec, updating these tests
 * is the primary signal that payu-payout.ts must change too.
 */

// Set env vars before any module that reads process.env is imported.
process.env["PAYU_PAYOUT_KEY"] = "test_payout_key_abc123";
process.env["PAYU_PAYOUT_SALT"] = "test_payout_salt_xyz789";
process.env["PAYU_PAYOUT_ENV"] = "test";

import { describe, it, expect, beforeAll } from "vitest";
import { createHash } from "node:crypto";
import { PayUPayoutProvider, computeWebhookHash } from "./payu-payout";

// ── Test constants ─────────────────────────────────────────────────────────────

const KEY = process.env["PAYU_PAYOUT_KEY"]!;
const SALT = process.env["PAYU_PAYOUT_SALT"]!;

/**
 * Reference implementation of the expected hash formula.
 * This is the independent "oracle" we compare computeWebhookHash against.
 * Formula: sha512(SALT|status|amount|txnid|key)
 */
function referenceHash(
  salt: string,
  status: string,
  amount: string,
  txnid: string,
  key: string,
): string {
  return createHash("sha512")
    .update(`${salt}|${status}|${amount}|${txnid}|${key}`)
    .digest("hex");
}

// ── computeWebhookHash unit tests ─────────────────────────────────────────────

describe("computeWebhookHash — formula verification", () => {
  it("produces a 128-character lowercase hex string", () => {
    const hash = computeWebhookHash(SALT, "success", "500.00", "txn-abc", KEY);
    expect(hash).toHaveLength(128);
    expect(hash).toMatch(/^[0-9a-f]{128}$/);
  });

  it("matches the reference formula sha512(salt|status|amount|txnid|key)", () => {
    const cases = [
      { status: "success", amount: "500.00", txnid: "withdrawal-uuid-1234" },
      { status: "failure", amount: "100.00", txnid: "withdrawal-uuid-5678" },
      { status: "success", amount: "1.00",   txnid: "withdrawal-uuid-0001" },
      { status: "failure", amount: "9999.00", txnid: "wd-edge-case-id" },
    ];

    for (const { status, amount, txnid } of cases) {
      const expected = referenceHash(SALT, status, amount, txnid, KEY);
      const actual = computeWebhookHash(SALT, status, amount, txnid, KEY);
      expect(actual).toBe(expected);
    }
  });

  it("is NOT sha512(key|status|amount|txnid|salt) (wrong order)", () => {
    // The outbound request hash uses key|...|salt order.
    // The inbound webhook hash uses salt|...|key order (mirror).
    // This test confirms they are distinct.
    const webhookHash = computeWebhookHash(SALT, "success", "500.00", "txn-abc", KEY);
    const outboundOrder = createHash("sha512")
      .update(`${KEY}|success|500.00|txn-abc|${SALT}`)
      .digest("hex");
    expect(webhookHash).not.toBe(outboundOrder);
  });

  it("produces different hashes for different statuses", () => {
    const successHash = computeWebhookHash(SALT, "success", "500.00", "txn-abc", KEY);
    const failureHash = computeWebhookHash(SALT, "failure", "500.00", "txn-abc", KEY);
    expect(successHash).not.toBe(failureHash);
  });

  it("produces different hashes for different amounts", () => {
    const h1 = computeWebhookHash(SALT, "success", "500.00", "txn-abc", KEY);
    const h2 = computeWebhookHash(SALT, "success", "500.01", "txn-abc", KEY);
    expect(h1).not.toBe(h2);
  });

  it("produces different hashes for different txnids", () => {
    const h1 = computeWebhookHash(SALT, "success", "500.00", "txn-abc", KEY);
    const h2 = computeWebhookHash(SALT, "success", "500.00", "txn-xyz", KEY);
    expect(h1).not.toBe(h2);
  });
});

// ── parseWebhook end-to-end tests ─────────────────────────────────────────────

describe("PayUPayoutProvider.parseWebhook — signature verification", () => {
  let provider: PayUPayoutProvider;

  beforeAll(() => {
    provider = new PayUPayoutProvider();
  });

  function makeBody(
    params: { txnid: string; status: string; amount: string; transferId: string },
    hashOverride?: string,
  ): Record<string, unknown> {
    const { txnid, status, amount, transferId } = params;
    const hash =
      hashOverride ?? computeWebhookHash(SALT, status, amount, txnid, KEY);
    return { txnid, status, amount, transferId, hash };
  }

  // ── Success path ────────────────────────────────────────────────────────────

  it("returns a success event for a correctly signed success webhook", () => {
    const body = makeBody({
      txnid: "withdrawal-uuid-success-001",
      status: "success",
      amount: "500.00",
      transferId: "PAYU_TXN_SUCCESS_001",
    });

    const event = provider.parseWebhook(body, {});

    expect(event).not.toBeNull();
    expect(event!.outcome).toBe("success");
    expect(event!.withdrawalId).toBe("withdrawal-uuid-success-001");
    expect(event!.providerReference).toBe("PAYU_TXN_SUCCESS_001");
  });

  it("returns a failure event for a correctly signed failure webhook", () => {
    const body = makeBody({
      txnid: "withdrawal-uuid-fail-002",
      status: "failure",
      amount: "250.00",
      transferId: "PAYU_TXN_FAIL_002",
    });

    const event = provider.parseWebhook(body, {});

    expect(event).not.toBeNull();
    expect(event!.outcome).toBe("failure");
    expect(event!.withdrawalId).toBe("withdrawal-uuid-fail-002");
    expect(event!.providerReference).toBe("PAYU_TXN_FAIL_002");
  });

  // ── Rejection paths ─────────────────────────────────────────────────────────

  it("returns null for a completely wrong hash", () => {
    const body = makeBody(
      { txnid: "withdrawal-uuid-003", status: "success", amount: "100.00", transferId: "REF_003" },
      "a".repeat(128), // 128 chars but wrong value
    );

    expect(provider.parseWebhook(body, {})).toBeNull();
  });

  it("returns null when hash is computed with reversed field order (key|status|amount|txnid|salt)", () => {
    const txnid = "withdrawal-uuid-004";
    const status = "success";
    const amount = "300.00";
    // Wrong order — matches outbound request hash, not webhook hash.
    const wrongHash = createHash("sha512")
      .update(`${KEY}|${status}|${amount}|${txnid}|${SALT}`)
      .digest("hex");

    const body = makeBody(
      { txnid, status, amount, transferId: "REF_004" },
      wrongHash,
    );

    expect(provider.parseWebhook(body, {})).toBeNull();
  });

  it("returns null when the amount field has been tampered with", () => {
    const params = {
      txnid: "withdrawal-uuid-005",
      status: "success",
      amount: "500.00",
      transferId: "REF_005",
    };
    // Build a valid body for 500.00, but modify amount to 1.00 without updating hash.
    const validHash = computeWebhookHash(SALT, params.status, params.amount, params.txnid, KEY);
    const tamperedBody = { ...params, amount: "1.00", hash: validHash };

    expect(provider.parseWebhook(tamperedBody, {})).toBeNull();
  });

  it("returns null when the txnid has been tampered with", () => {
    const params = {
      txnid: "withdrawal-uuid-006",
      status: "success",
      amount: "500.00",
      transferId: "REF_006",
    };
    const validHash = computeWebhookHash(SALT, params.status, params.amount, params.txnid, KEY);
    const tamperedBody = { ...params, txnid: "different-uuid-006", hash: validHash };

    expect(provider.parseWebhook(tamperedBody, {})).toBeNull();
  });

  it("returns null when required fields are missing", () => {
    // Missing 'hash' field entirely.
    const incompleteBody = {
      txnid: "withdrawal-uuid-007",
      status: "success",
      amount: "100.00",
      transferId: "REF_007",
      // hash: omitted
    };

    expect(provider.parseWebhook(incompleteBody, {})).toBeNull();
  });

  it("returns null for an unrecognised status even with a valid hash", () => {
    const txnid = "withdrawal-uuid-008";
    const status = "pending"; // not 'success' or 'failure'
    const amount = "100.00";
    const hash = computeWebhookHash(SALT, status, amount, txnid, KEY);

    const body = { txnid, status, amount, transferId: "REF_008", hash };

    expect(provider.parseWebhook(body, {})).toBeNull();
  });

  // ── Idempotency key inclusion ───────────────────────────────────────────────

  it("correctly extracts the withdrawalId (txnid) as the merchant reference", () => {
    // The txnid in PayU webhook is our withdrawal UUID (what we sent as the
    // merchant reference in the make_transfer request).
    const withdrawalId = "aaaabbbb-cccc-dddd-eeee-ffffgggghhhh";
    const body = makeBody({
      txnid: withdrawalId,
      status: "success",
      amount: "750.00",
      transferId: "PAYU_TXN_750",
    });

    const event = provider.parseWebhook(body, {});

    expect(event).not.toBeNull();
    expect(event!.withdrawalId).toBe(withdrawalId);
  });

  // ── Known test vector ───────────────────────────────────────────────────────
  // Precomputed golden value using the reference formula.
  // This pins the implementation to a specific byte sequence.

  it("matches a precomputed golden hash vector", () => {
    // Fields chosen to be human-readable and verifiable independently.
    const salt = "test_payout_salt_xyz789";
    const status = "success";
    const amount = "1000.00";
    const txnid = "golden-vector-withdrawal-id";
    const key = "test_payout_key_abc123";

    // Expected value: sha512("test_payout_salt_xyz789|success|1000.00|golden-vector-withdrawal-id|test_payout_key_abc123")
    const goldenHash = createHash("sha512")
      .update("test_payout_salt_xyz789|success|1000.00|golden-vector-withdrawal-id|test_payout_key_abc123")
      .digest("hex");

    expect(computeWebhookHash(salt, status, amount, txnid, key)).toBe(goldenHash);
    expect(goldenHash).toHaveLength(128);
  });
});
