// Set env vars before any module that reads process.env is imported.
process.env["PAYU_KEY"] = "ba-test-key";
process.env["PAYU_SALT"] = "ba-test-salt";
process.env["PAYU_ENV"] = "test";
process.env["PAYU_SURL"] = "https://example.com/success";
process.env["PAYU_FURL"] = "https://example.com/failure";
process.env["PAYU_PAYOUT_KEY"] = "ba-payout-test-key";
process.env["PAYU_PAYOUT_SALT"] = "ba-payout-test-salt";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import app from "../app";
import {
  db,
  usersTable,
  walletAccountsTable,
  walletTransactionsTable,
  walletReservationsTable,
  withdrawalsTable,
  userBankAccountsTable,
  userSessionsTable,
} from "@workspace/db";
import { hashPassword, PASSWORD_ALGO } from "../lib/password";
import { createSession, SESSION_COOKIE_NAME } from "../lib/session";
import { createWalletAccountsForUser, recordCompletedTransaction } from "../lib/wallet";
import { initiateWithdrawal, MINIMUM_WITHDRAWAL_AMOUNT } from "../lib/withdrawal";

// ── Fixtures ──────────────────────────────────────────────────────────────────

const prefix = `tba${Date.now()}`;

let userId = "";
let userId2 = ""; // second user to test ownership enforcement
let sessionToken = "";
let sessionToken2 = "";
let walletAccountIds: string[] = [];

// ── Setup / teardown ──────────────────────────────────────────────────────────

beforeAll(async () => {
  const pwHash = await hashPassword("TestPass123!");

  // User 1 — primary test user.
  const [u1] = await db
    .insert(usersTable)
    .values({
      username: `${prefix}-u1`,
      name: "Bank Account Tester",
      age: 25,
      passwordHash: pwHash,
      passwordAlgo: PASSWORD_ALGO,
      email: `${prefix}u1@test.example`,
      mobileNumber: `+91600${prefix.slice(-7)}`,
      mobileVerificationStatus: "verified",
    })
    .returning({ id: usersTable.id });
  userId = u1!.id;

  // User 2 — for ownership enforcement tests.
  const [u2] = await db
    .insert(usersTable)
    .values({
      username: `${prefix}-u2`,
      name: "Other Tester",
      age: 25,
      passwordHash: pwHash,
      passwordAlgo: PASSWORD_ALGO,
      email: `${prefix}u2@test.example`,
      mobileNumber: `+91601${prefix.slice(-7)}`,
      mobileVerificationStatus: "verified",
    })
    .returning({ id: usersTable.id });
  userId2 = u2!.id;

  // Create sessions.
  const s1 = await createSession(userId);
  const s2 = await createSession(userId2);
  sessionToken = s1.token;
  sessionToken2 = s2.token;

  // Wallet accounts for user 1 (needed for the in-use test).
  const accounts = await createWalletAccountsForUser(db, userId);
  walletAccountIds = accounts.map((a) => a.id);
  const winning = accounts.find((a) => a.walletType === "winning_coins")!;

  await db.transaction(async (tx) => {
    await recordCompletedTransaction(tx, {
      walletAccountId: winning.id,
      amount: MINIMUM_WITHDRAWAL_AMOUNT * 5,
      idempotencyKey: `${prefix}:seed`,
      referenceType: "test_seed",
      description: "Seed for bank-accounts route test",
    });
  });
});

afterAll(async () => {
  if (!userId) return;
  const allUserIds = [userId, userId2].filter(Boolean);

  await db.delete(withdrawalsTable).where(inArray(withdrawalsTable.userId, allUserIds));
  await db
    .delete(walletReservationsTable)
    .where(inArray(walletReservationsTable.walletAccountId, walletAccountIds));
  await db
    .delete(walletTransactionsTable)
    .where(inArray(walletTransactionsTable.walletAccountId, walletAccountIds));
  await db
    .delete(userBankAccountsTable)
    .where(inArray(userBankAccountsTable.userId, allUserIds));
  await db.delete(walletAccountsTable).where(inArray(walletAccountsTable.id, walletAccountIds));
  await db.delete(userSessionsTable).where(inArray(userSessionsTable.userId, allUserIds));
  await db.delete(usersTable).where(inArray(usersTable.id, allUserIds));
});

// ── Helpers ────────────────────────────────────────────────────────────────────

function authed(token: string) {
  // request.agent() returns a persistent agent that supports .set() before
  // calling a method, unlike request(app) which requires a method first.
  return request.agent(app).set("Cookie", `${SESSION_COOKIE_NAME}=${token}`);
}

// ── POST /bank-accounts ───────────────────────────────────────────────────────

describe("POST /api/bank-accounts", () => {
  it("returns 401 when unauthenticated", async () => {
    const res = await request(app)
      .post("/api/bank-accounts")
      .send({ accountHolderName: "Test", bankAccountNumber: "12345678901", bankIfscCode: "HDFC0001234" });
    expect(res.status).toBe(401);
  });

  it("creates a bank account and returns 201", async () => {
    const res = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "Bank Account Tester",
        bankAccountNumber: "11223344556",
        bankIfscCode: "HDFC0009999",
        bankName: "HDFC Bank",
      });

    expect(res.status).toBe(201);
    expect(res.body.accountHolderName).toBe("Bank Account Tester");
    // Account number must be masked — never return full number.
    expect(res.body.bankAccountNumberMasked).toBe("****4556");
    expect(res.body.bankIfscCode).toBe("HDFC0009999");
    expect(res.body.bankName).toBe("HDFC Bank");
    expect(res.body.isVerified).toBe(false);
    expect(res.body.userId).toBe(userId);
    // No raw account number in the response.
    expect(res.body.bankAccountNumber).toBeUndefined();
  });

  it("returns 400 for an invalid IFSC code format", async () => {
    const res = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "Test",
        bankAccountNumber: "12345678901",
        bankIfscCode: "INVALID",
      });
    expect(res.status).toBe(400);
  });

  it("returns 400 when required fields are missing", async () => {
    const res = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({ bankAccountNumber: "12345678901", bankIfscCode: "HDFC0001234" });
    expect(res.status).toBe(400);
  });

  it("returns 400 when account number is too short", async () => {
    const res = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "Test",
        bankAccountNumber: "123", // too short (min 5)
        bankIfscCode: "HDFC0001234",
      });
    expect(res.status).toBe(400);
  });
});

// ── GET /bank-accounts ────────────────────────────────────────────────────────

describe("GET /api/bank-accounts", () => {
  it("returns 401 when unauthenticated", async () => {
    const res = await request(app).get("/api/bank-accounts");
    expect(res.status).toBe(401);
  });

  it("returns an array of bank accounts (may include those created above)", async () => {
    const res = await authed(sessionToken).get("/api/bank-accounts");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.bankAccounts)).toBe(true);
    // At least one account created in the POST test above.
    expect(res.body.bankAccounts.length).toBeGreaterThanOrEqual(1);
    // No raw account numbers.
    for (const account of res.body.bankAccounts) {
      expect(account.bankAccountNumber).toBeUndefined();
      expect(account.bankAccountNumberMasked).toMatch(/^\*{0,}\d{1,4}$/);
    }
  });

  it("does not return accounts belonging to another user", async () => {
    const res = await authed(sessionToken2).get("/api/bank-accounts");
    expect(res.status).toBe(200);
    // User 2 has no accounts.
    expect(res.body.bankAccounts).toHaveLength(0);
  });
});

// ── GET /bank-accounts/:id ────────────────────────────────────────────────────

describe("GET /api/bank-accounts/:id", () => {
  let accountId = "";

  beforeAll(async () => {
    // Create a fresh account to test GET by ID.
    const res = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "ID Tester",
        bankAccountNumber: "55566677788",
        bankIfscCode: "ICIC0005566",
      });
    accountId = res.body.id as string;
  });

  it("returns 401 when unauthenticated", async () => {
    const res = await request(app).get(`/api/bank-accounts/${accountId}`);
    expect(res.status).toBe(401);
  });

  it("returns 200 with the masked account for the owner", async () => {
    const res = await authed(sessionToken).get(`/api/bank-accounts/${accountId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(accountId);
    expect(res.body.bankAccountNumberMasked).toBe("****7788");
    expect(res.body.bankAccountNumber).toBeUndefined();
  });

  it("returns 404 for a non-existent ID", async () => {
    const res = await authed(sessionToken).get(
      "/api/bank-accounts/00000000-0000-0000-0000-000000000000",
    );
    expect(res.status).toBe(404);
  });

  it("returns 404 when another user tries to access the account", async () => {
    const res = await authed(sessionToken2).get(`/api/bank-accounts/${accountId}`);
    expect(res.status).toBe(404);
  });

  it("returns 400 for an invalid UUID", async () => {
    const res = await authed(sessionToken).get("/api/bank-accounts/not-a-uuid");
    expect(res.status).toBe(400);
  });
});

// ── DELETE /bank-accounts/:id ─────────────────────────────────────────────────

describe("DELETE /api/bank-accounts/:id", () => {
  let deleteAccountId = "";
  let inUseAccountId = "";

  beforeAll(async () => {
    // Account to be deleted.
    const r1 = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "Delete Tester",
        bankAccountNumber: "99988877766",
        bankIfscCode: "SBIN0009988",
      });
    deleteAccountId = r1.body.id as string;

    // Account that will have an active withdrawal.
    const r2 = await authed(sessionToken)
      .post("/api/bank-accounts")
      .send({
        accountHolderName: "In Use Account",
        bankAccountNumber: "44433322211",
        bankIfscCode: "AXIS0004433",
      });
    inUseAccountId = r2.body.id as string;

    // Create a withdrawal to make inUseAccountId "in use".
    await db.transaction(async (tx) =>
      initiateWithdrawal(tx, {
        userId,
        amount: MINIMUM_WITHDRAWAL_AMOUNT,
        bankAccountId: inUseAccountId,
        idempotencyKey: `${prefix}:inuse`,
      }),
    );
  });

  it("returns 401 when unauthenticated", async () => {
    const res = await request(app).delete(`/api/bank-accounts/${deleteAccountId}`);
    expect(res.status).toBe(401);
  });

  it("returns 409 when the account is referenced by an active withdrawal", async () => {
    const res = await authed(sessionToken).delete(`/api/bank-accounts/${inUseAccountId}`);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("active withdrawal");
  });

  it("returns 404 when another user tries to delete the account", async () => {
    const res = await authed(sessionToken2).delete(`/api/bank-accounts/${deleteAccountId}`);
    expect(res.status).toBe(404);
  });

  it("soft-deletes the account and returns 204", async () => {
    const res = await authed(sessionToken).delete(`/api/bank-accounts/${deleteAccountId}`);
    expect(res.status).toBe(204);

    // Account no longer appears in the user's list.
    const listRes = await authed(sessionToken).get("/api/bank-accounts");
    const ids = (listRes.body.bankAccounts as Array<{ id: string }>).map((a) => a.id);
    expect(ids).not.toContain(deleteAccountId);
  });

  it("returns 404 on a second delete of the same account (soft-deleted)", async () => {
    const res = await authed(sessionToken).delete(`/api/bank-accounts/${deleteAccountId}`);
    expect(res.status).toBe(404);
  });

  it("returns 400 for an invalid UUID", async () => {
    const res = await authed(sessionToken).delete("/api/bank-accounts/not-a-uuid");
    expect(res.status).toBe(400);
  });
});
