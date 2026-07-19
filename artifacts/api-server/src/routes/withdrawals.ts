/**
 * Withdrawal routes.
 *
 * All endpoints require an authenticated session. Initiating a withdrawal also
 * requires a verified mobile number (product requirement #9).
 *
 * The account number snapshot on the withdrawal row is masked in all responses —
 * only the last 4 digits are exposed.
 *
 * ── Rate limiting ─────────────────────────────────────────────────────────────
 *
 *   POST /withdrawals applies a per-user rate limit to prevent abuse. The limit
 *   is enforced using an in-memory sliding window (simple, no external deps).
 *
 *   Configuration via environment variables:
 *     WITHDRAWAL_RATE_LIMIT_MAX     — max requests per window (default: 10)
 *     WITHDRAWAL_RATE_LIMIT_WINDOW_MS — window duration in ms (default: 60 000)
 *
 *   The limiter is bypassed when NODE_ENV === 'test' to prevent rate-limiting
 *   interference in the integration test suite.
 */

import { type NextFunction, type Request, type Response, Router, type IRouter } from "express";
import { z } from "zod";
import { db } from "@workspace/db";
import { requireSession } from "../middlewares/requireSession";
import {
  initiateWithdrawal,
  cancelWithdrawal,
  getWithdrawal,
  getUserWithdrawals,
  MINIMUM_WITHDRAWAL_AMOUNT,
  WithdrawalAmountBelowMinimumError,
  ActiveWithdrawalExistsError,
  WithdrawalBankAccountNotFoundError,
  DuplicateWithdrawalIdempotencyKeyError,
  WithdrawalNotFoundError,
  WithdrawalCannotBeCancelledError,
  InsufficientAvailableBalanceError,
} from "../lib/withdrawal";
import type { Withdrawal } from "@workspace/db";

const router: IRouter = Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

function maskAccountNumber(accountNumber: string): string {
  if (accountNumber.length <= 4) return accountNumber;
  return `****${accountNumber.slice(-4)}`;
}

/**
 * Maps a Withdrawal DB row to the HTTP response shape.
 * Never exposes the full account number — only last 4 digits are returned.
 */
function toWithdrawalResponse(w: Withdrawal) {
  return {
    id: w.id,
    userId: w.userId,
    amount: w.amount,
    status: w.status,
    bankAccountId: w.bankAccountId,
    snapshotAccountHolderName: w.snapshotAccountHolderName,
    /** Masked: only last 4 digits of the bank account number. */
    snapshotBankAccountNumberMasked: maskAccountNumber(w.snapshotBankAccountNumber),
    snapshotBankIfscCode: w.snapshotBankIfscCode,
    snapshotBankName: w.snapshotBankName ?? null,
    provider: w.provider ?? null,
    providerReference: w.providerReference ?? null,
    failureReason: w.failureReason ?? null,
    cancellationReason: w.cancellationReason ?? null,
    completedAt: w.completedAt ?? null,
    failedAt: w.failedAt ?? null,
    cancelledAt: w.cancelledAt ?? null,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

// ── Per-user rate limiter ─────────────────────────────────────────────────────

interface RateWindow {
  count: number;
  resetAt: number;
}

// In-memory store — suitable for single-process deployments. For multi-process,
// replace with Redis or a shared counter. The Map is keyed by user ID.
const _rateLimitStore = new Map<string, RateWindow>();

/**
 * Creates a per-user rate-limiting middleware using a fixed window counter.
 *
 * @param maxRequests - Maximum requests allowed per window.
 * @param windowMs    - Window duration in milliseconds.
 */
export function createUserRateLimiter(
  maxRequests: number,
  windowMs: number,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Bypass in test environment to prevent interference with integration tests.
    if (process.env.NODE_ENV === "test") {
      next();
      return;
    }

    // At this point requireSession has already run, so req.user is set.
    const userId = req.user?.id;
    if (!userId) {
      // No user — let requireSession handle the 401.
      next();
      return;
    }

    const now = Date.now();
    const entry = _rateLimitStore.get(userId);

    if (!entry || now >= entry.resetAt) {
      // First request in this window.
      _rateLimitStore.set(userId, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    if (entry.count >= maxRequests) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        code: "RATE_LIMIT_EXCEEDED",
        message: `Too many withdrawal requests. Please wait ${retryAfterSec} second(s) before trying again.`,
      });
      return;
    }

    entry.count += 1;
    next();
  };
}

const withdrawalRateLimiter = createUserRateLimiter(
  Number(process.env["WITHDRAWAL_RATE_LIMIT_MAX"]) || 10,
  Number(process.env["WITHDRAWAL_RATE_LIMIT_WINDOW_MS"]) || 60_000,
);

// ── Validation ────────────────────────────────────────────────────────────────

const InitiateWithdrawalBody = z.object({
  amount: z
    .number()
    .int(`Withdrawal amount must be a whole number of Winning Coins.`)
    .min(
      MINIMUM_WITHDRAWAL_AMOUNT,
      `Minimum withdrawal amount is ${MINIMUM_WITHDRAWAL_AMOUNT} Winning Coins (₹${MINIMUM_WITHDRAWAL_AMOUNT}).`,
    ),
  bankAccountId: z.string().uuid("bankAccountId must be a valid UUID."),
  /** Client-generated. Retry with the same key + same params returns existing record. */
  idempotencyKey: z.string().min(1).max(128),
});

const GetWithdrawalsQuery = z.object({
  limit: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 20))
    .pipe(z.number().int().min(1).max(100)),
  before: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? new Date(v) : undefined))
    .pipe(z.date().optional()),
});

const WithdrawalIdParam = z.string().uuid("Withdrawal ID must be a valid UUID.");

// ── POST /withdrawals ─────────────────────────────────────────────────────────

/**
 * Initiates a new withdrawal.
 *
 * Requires: authenticated session + verified mobile number.
 * Rate limited: max 10 requests per 60 seconds per user.
 *
 * 201 — Withdrawal created.
 * 200 — Idempotent: same key + same params returns existing withdrawal.
 * 400 — Validation error, amount below minimum, or mobile not verified.
 * 401 — Not authenticated.
 * 404 — Bank account not found.
 * 409 — Active withdrawal already exists, or conflicting idempotency key.
 * 429 — Rate limit exceeded.
 */
router.post(
  "/withdrawals",
  requireSession,
  withdrawalRateLimiter,
  async (req, res): Promise<void> => {
    const user = req.user!;

    // Mobile number verification gate.
    if (!user.mobileNumber) {
      res.status(400).json({
        code: "MOBILE_NUMBER_REQUIRED",
        message: "A verified mobile number is required to withdraw funds.",
      });
      return;
    }

    if (user.mobileVerificationStatus !== "verified") {
      res.status(400).json({
        code: "MOBILE_VERIFICATION_REQUIRED",
        message: "Your mobile number must be verified before you can withdraw funds.",
      });
      return;
    }

    // Terms & Conditions must have been accepted.
    if (!user.termsAcceptedAt) {
      res.status(400).json({
        code: "TERMS_NOT_ACCEPTED",
        message: "You must accept the Terms & Conditions before initiating a withdrawal.",
      });
      return;
    }

    const parsed = InitiateWithdrawalBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: parsed.error.message });
      return;
    }

    const { amount, bankAccountId, idempotencyKey } = parsed.data;

    try {
      const { withdrawal, created } = await db.transaction(async (tx) =>
        initiateWithdrawal(tx, {
          userId: user.id,
          amount,
          bankAccountId,
          idempotencyKey,
        }),
      );

      res.status(created ? 201 : 200).json(toWithdrawalResponse(withdrawal));
    } catch (err) {
      if (err instanceof WithdrawalAmountBelowMinimumError) {
        res.status(400).json({ message: err.message });
        return;
      }
      if (err instanceof WithdrawalBankAccountNotFoundError) {
        res.status(404).json({ message: err.message });
        return;
      }
      if (
        err instanceof ActiveWithdrawalExistsError ||
        err instanceof DuplicateWithdrawalIdempotencyKeyError
      ) {
        res.status(409).json({ message: err.message });
        return;
      }
      if (err instanceof InsufficientAvailableBalanceError) {
        res.status(422).json({ message: err.message });
        return;
      }
      throw err;
    }
  },
);

// ── GET /withdrawals ──────────────────────────────────────────────────────────

/**
 * Returns a paginated list of the authenticated user's withdrawals.
 *
 * Query params:
 *   limit  — max results (1–100, default 20)
 *   before — ISO 8601 timestamp cursor (returns records older than this)
 *
 * 200 — Array of withdrawals (possibly empty).
 * 400 — Invalid query params.
 * 401 — Not authenticated.
 */
router.get("/withdrawals", requireSession, async (req, res): Promise<void> => {
  const parsed = GetWithdrawalsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ message: parsed.error.message });
    return;
  }

  const { limit, before } = parsed.data;

  const withdrawals = await getUserWithdrawals({
    userId: req.user!.id,
    limit,
    before,
  });

  res.status(200).json({ withdrawals: withdrawals.map(toWithdrawalResponse) });
});

// ── GET /withdrawals/:id ──────────────────────────────────────────────────────

/**
 * Returns a single withdrawal by ID.
 *
 * Returns 404 (not 403) if the withdrawal does not belong to the authenticated
 * user, to avoid revealing whether the withdrawal ID exists.
 *
 * 200 — Withdrawal found.
 * 400 — Invalid UUID.
 * 401 — Not authenticated.
 * 404 — Not found or wrong user.
 */
router.get("/withdrawals/:id", requireSession, async (req, res): Promise<void> => {
  const idParsed = WithdrawalIdParam.safeParse(req.params["id"]);
  if (!idParsed.success) {
    res.status(400).json({ message: "Invalid withdrawal ID." });
    return;
  }

  const withdrawal = await getWithdrawal(idParsed.data, req.user!.id);
  if (!withdrawal) {
    res.status(404).json({ message: "Withdrawal not found or does not belong to this user." });
    return;
  }

  res.status(200).json(toWithdrawalResponse(withdrawal));
});

// ── POST /withdrawals/:id/cancel ──────────────────────────────────────────────

/**
 * Cancels a withdrawal. Only valid for withdrawals in `reserved` state.
 * Idempotent: returns 200 if already cancelled.
 *
 * 200 — Cancelled (or was already cancelled).
 * 400 — Invalid UUID.
 * 401 — Not authenticated.
 * 404 — Not found or wrong user.
 * 409 — Cannot cancel (status is not `reserved`).
 */
router.post("/withdrawals/:id/cancel", requireSession, async (req, res): Promise<void> => {
  const idParsed = WithdrawalIdParam.safeParse(req.params["id"]);
  if (!idParsed.success) {
    res.status(400).json({ message: "Invalid withdrawal ID." });
    return;
  }

  try {
    const cancelled = await db.transaction(async (tx) =>
      cancelWithdrawal(tx, idParsed.data, req.user!.id),
    );

    res.status(200).json(toWithdrawalResponse(cancelled));
  } catch (err) {
    if (err instanceof WithdrawalNotFoundError) {
      res.status(404).json({ message: err.message });
      return;
    }
    if (err instanceof WithdrawalCannotBeCancelledError) {
      res.status(409).json({ message: err.message });
      return;
    }
    throw err;
  }
});

export default router;
