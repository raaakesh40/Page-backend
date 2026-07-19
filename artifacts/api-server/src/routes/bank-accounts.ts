/**
 * Bank account routes.
 *
 * All endpoints require an authenticated session. The account number is
 * never returned in full — responses expose only the last 4 digits (masked)
 * to protect the user's financial data while still allowing identification.
 */

import { Router, type IRouter } from "express";
import { z } from "zod";
import { requireSession } from "../middlewares/requireSession";
import {
  addBankAccount,
  getUserBankAccounts,
  getBankAccount,
  softDeleteBankAccount,
  BankAccountNotFoundError,
  BankAccountInUseError,
} from "../lib/bank-account";
import type { UserBankAccount } from "@workspace/db";

const router: IRouter = Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

function maskAccountNumber(accountNumber: string): string {
  if (accountNumber.length <= 4) return accountNumber;
  return `****${accountNumber.slice(-4)}`;
}

function toBankAccountResponse(account: UserBankAccount) {
  return {
    id: account.id,
    userId: account.userId,
    accountHolderName: account.accountHolderName,
    /** Full account number is never returned; only last 4 digits exposed. */
    bankAccountNumberMasked: maskAccountNumber(account.bankAccountNumber),
    bankIfscCode: account.bankIfscCode,
    bankName: account.bankName ?? null,
    isVerified: account.isVerified,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

// ── Validation ────────────────────────────────────────────────────────────────

const AddBankAccountBody = z.object({
  accountHolderName: z.string().min(1).max(100).trim(),
  /** Must be 5–30 characters. Stored as-is; masked in all responses. */
  bankAccountNumber: z.string().min(5).max(30).trim(),
  /**
   * Standard Indian IFSC code: 4 uppercase letters + literal '0' + 6
   * uppercase alphanumeric characters.
   */
  bankIfscCode: z
    .string()
    .regex(
      /^[A-Z]{4}0[A-Z0-9]{6}$/,
      "Invalid IFSC code. Format: 4 uppercase letters, '0', then 6 alphanumeric characters (e.g. HDFC0001234).",
    ),
  bankName: z.string().min(1).max(100).trim().optional(),
});

const IdParam = z.string().uuid("Invalid bank account ID format.");

// ── POST /bank-accounts ───────────────────────────────────────────────────────

/**
 * Saves a new bank account for the authenticated user.
 *
 * The account is created with `is_verified = false`. Bank verification is a
 * future KYC step that does not require schema changes.
 *
 * DB CHECK constraints validate IFSC format and non-blank fields as a
 * backstop behind the Zod validation applied here.
 *
 * 201 — Account saved.
 * 400 — Validation error.
 * 401 — Not authenticated.
 */
router.post("/bank-accounts", requireSession, async (req, res): Promise<void> => {
  const parsed = AddBankAccountBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: parsed.error.message });
    return;
  }

  const { accountHolderName, bankAccountNumber, bankIfscCode, bankName } = parsed.data;

  const account = await addBankAccount({
    userId: req.user!.id,
    accountHolderName,
    bankAccountNumber,
    bankIfscCode,
    bankName,
  });

  res.status(201).json(toBankAccountResponse(account));
});

// ── GET /bank-accounts ────────────────────────────────────────────────────────

/**
 * Returns all non-deleted bank accounts for the authenticated user.
 *
 * 200 — Array of accounts (possibly empty).
 * 401 — Not authenticated.
 */
router.get("/bank-accounts", requireSession, async (req, res): Promise<void> => {
  const accounts = await getUserBankAccounts(req.user!.id);
  res.status(200).json({ bankAccounts: accounts.map(toBankAccountResponse) });
});

// ── GET /bank-accounts/:id ────────────────────────────────────────────────────

/**
 * Returns a single bank account by ID, with ownership validation.
 *
 * 200 — Account found.
 * 400 — Invalid UUID.
 * 401 — Not authenticated.
 * 404 — Not found or does not belong to this user.
 */
router.get("/bank-accounts/:id", requireSession, async (req, res): Promise<void> => {
  const idParsed = IdParam.safeParse(req.params["id"]);
  if (!idParsed.success) {
    res.status(400).json({ message: "Invalid bank account ID." });
    return;
  }

  const account = await getBankAccount(idParsed.data, req.user!.id);
  if (!account) {
    res.status(404).json({ message: "Bank account not found or does not belong to this user." });
    return;
  }

  res.status(200).json(toBankAccountResponse(account));
});

// ── DELETE /bank-accounts/:id ─────────────────────────────────────────────────

/**
 * Soft-deletes a bank account.
 *
 * Physical deletion is blocked by the DB (ON DELETE RESTRICT from
 * withdrawals.bank_account_id). Soft delete hides the account from the
 * user's active list while keeping the FK chain intact for historical records.
 *
 * Fails with 409 if the account is referenced by a reserved or processing
 * withdrawal — the user must wait for the withdrawal to reach a terminal
 * state before removing the account.
 *
 * 204 — Account soft-deleted.
 * 400 — Invalid UUID.
 * 401 — Not authenticated.
 * 404 — Not found or does not belong to this user.
 * 409 — Account is in use by an active withdrawal.
 */
router.delete("/bank-accounts/:id", requireSession, async (req, res): Promise<void> => {
  const idParsed = IdParam.safeParse(req.params["id"]);
  if (!idParsed.success) {
    res.status(400).json({ message: "Invalid bank account ID." });
    return;
  }

  try {
    await softDeleteBankAccount(idParsed.data, req.user!.id);
    res.status(204).end();
  } catch (err) {
    if (err instanceof BankAccountNotFoundError) {
      res.status(404).json({ message: err.message });
      return;
    }
    if (err instanceof BankAccountInUseError) {
      res.status(409).json({ message: err.message });
      return;
    }
    throw err;
  }
});

export default router;
