/**
 * Delivez Vault's emergency stop for refunds. When finance suspends refunds in Vault (Security and controls), Vault
 * publishes it at GET {VAULT_URL}/control/suspensions/status; this asks before new refunds go to Razorpay. Refunds
 * already sent are still polled to their result. The answer is cached for a minute.
 *
 * If Vault cannot be reached, refunds go ahead (VAULT_REFUND_STOP_ON_ERROR=block holds them instead), and without a
 * Vault connection (no VAULT_URL or key) there is nothing to ask.
 */
import { vaultConfig } from './vault-sync.service';

const CACHE_MS = 60_000;
export type StopAnswer = { held: boolean; reason: string; checkedAt: Date };
type Fetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; json: () => Promise<unknown> }>;

let cached: { at: number; answer: StopAnswer } | null = null;

/** Read Vault's answer (pure apart from the fetch; for tests). */
export async function askVault(env: NodeJS.ProcessEnv, fetchImpl: Fetch, now = new Date()): Promise<StopAnswer> {
  const cfg = vaultConfig(env);
  if (!cfg) return { held: false, reason: 'no Vault connection', checkedAt: now };
  const key = cfg.keys.now ?? cfg.keys.go!;
  const onError = (why: string): StopAnswer =>
    (env.VAULT_REFUND_STOP_ON_ERROR ?? '').trim().toLowerCase() === 'block'
      ? { held: true, reason: `Vault could not be asked (${why}); holding refunds (VAULT_REFUND_STOP_ON_ERROR=block)`, checkedAt: now }
      : { held: false, reason: `Vault could not be asked (${why}); refunds go ahead`, checkedAt: now };
  try {
    const res = await fetchImpl(`${cfg.url}/control/suspensions/status`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) return onError(`HTTP ${res.status}`);
    const body = (await res.json()) as { suspended?: Record<string, boolean> };
    if (!body || typeof body.suspended !== 'object') return onError('unexpected answer');
    return body.suspended.REFUNDS
      ? { held: true, reason: 'refunds are suspended in Delivez Vault', checkedAt: now }
      : { held: false, reason: 'refunds are allowed', checkedAt: now };
  } catch (e) {
    return onError((e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message);
  }
}

/** Whether new refunds are held now (cached for a minute). */
export async function refundsHeld(env: NodeJS.ProcessEnv = process.env, fetchImpl: Fetch = fetch as unknown as Fetch, now = new Date()): Promise<StopAnswer> {
  if (cached && now.getTime() - cached.at < CACHE_MS) return cached.answer;
  const answer = await askVault(env, fetchImpl, now);
  cached = { at: now.getTime(), answer };
  return answer;
}

/** Forget the cached answer (tests). */
export function resetRefundStop() {
  cached = null;
}
