/**
 * R-2 (03-Dec-2026): the SMPP adapter's configuration types, apart from the adapter itself, so
 * the runtime document parser and the deployment plane can name them without importing the
 * adapter (`circuit-admission.architecture.spec.ts`: only the module may import it).
 */
import type { HttpReceiptProfile } from '../http-receipt/profile';
import type { SmppProfile } from './profile';
import type { SmppBindSecret } from './session';

/** One provider's configuration: the SMPP profile and, for trusted receipts, the HTTP profile. */
export interface SmppProviderConfig {
  readonly smpp: SmppProfile;
  readonly receipts?: HttpReceiptProfile;
}

/** The secrets module's bind-secret source (`ProviderCredentialCache` satisfies it). */
export interface SmppBindSecretSource {
  resolve(reference: string): Promise<SmppBindSecret>;
  invalidate(reference: string): void;
}
