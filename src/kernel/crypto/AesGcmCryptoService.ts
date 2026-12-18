import {
  deriveEncryptionKey,
  decryptSecretValue,
  encryptSecretValue,
  hashSecret,
  hmacSecret,
  isEncryptedSecretValue,
  loadOrCreateSecret,
  timingSafeEqualStrings,
  verifySecret,
} from '../../core/crypto/secret';

export interface ICryptoService {
  hashSecret(secret: string): string;
  hmacSecret(secret: string, key: string): string;
  verifySecret(candidate: string, storedHash: string, hmacKey?: string): boolean;
  timingSafeEqual(a: string, b: string): boolean;
  deriveEncryptionKey(masterSecret: string, context?: string): Buffer;
  encrypt(plaintext: string, masterSecret: string, context?: string): string;
  decrypt(ciphertext: string, masterSecret: string, context?: string): string;
  isEncrypted(value: unknown): boolean;
}

export interface ISecretVault {
  getOrCreateMasterSecret(secretFilePath: string, envVarName?: string): string;
  encryptSecret(plaintext: string, context?: string): string;
  decryptSecret(ciphertext: string, context?: string): string;
  isEncrypted(value: unknown): boolean;
}

/**
 * Default local AES-256-GCM / scrypt implementation of ICryptoService & ISecretVault.
 * Swappable via DI (`TOKENS.SecretVault`) for external key-management backends.
 */
export class AesGcmCryptoService implements ICryptoService, ISecretVault {
  constructor(private readonly masterSecretProvider?: () => string) {}

  public hashSecret(secret: string): string {
    return hashSecret(secret);
  }

  public hmacSecret(secret: string, key: string): string {
    return hmacSecret(secret, key);
  }

  public verifySecret(candidate: string, storedHash: string, hmacKey?: string): boolean {
    return verifySecret(candidate, storedHash, hmacKey);
  }

  public timingSafeEqual(a: string, b: string): boolean {
    return timingSafeEqualStrings(a, b);
  }

  public deriveEncryptionKey(masterSecret: string, context = 'nodestack-secret-v1'): Buffer {
    return deriveEncryptionKey(masterSecret, context);
  }

  public encrypt(plaintext: string, masterSecret: string, context = 'nodestack-secret-v1'): string {
    return encryptSecretValue(plaintext, this.deriveEncryptionKey(masterSecret, context));
  }

  public decrypt(ciphertext: string, masterSecret: string, context = 'nodestack-secret-v1'): string {
    return decryptSecretValue(ciphertext, this.deriveEncryptionKey(masterSecret, context));
  }

  public isEncrypted(value: unknown): boolean {
    return typeof value === 'string' && isEncryptedSecretValue(value);
  }

  public getOrCreateMasterSecret(secretFilePath: string, envVarName = 'NODESTACK_SECRET'): string {
    const envVal = process.env[envVarName];
    if (envVal && envVal.trim().length > 0) {
      return envVal.trim();
    }
    return loadOrCreateSecret(secretFilePath);
  }

  public encryptSecret(plaintext: string, context = 'nodestack-secret-v1'): string {
    const secret = this.masterSecretProvider?.();
    if (!secret) {
      throw new Error('AesGcmCryptoService requires a masterSecretProvider to call encryptSecret()');
    }
    return this.encrypt(plaintext, secret, context);
  }

  public decryptSecret(ciphertext: string, context = 'nodestack-secret-v1'): string {
    const secret = this.masterSecretProvider?.();
    if (!secret) {
      throw new Error('AesGcmCryptoService requires a masterSecretProvider to call decryptSecret()');
    }
    return this.decrypt(ciphertext, secret, context);
  }
}
