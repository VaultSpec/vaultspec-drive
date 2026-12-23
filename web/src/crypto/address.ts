// The two pieces of the Mail format (vsm v1) Drive uses: address keys are sealed with the account's Mail key, and a
// published address key is signed by itself. Labels must match web/src/crypto/vsm.ts in vaultspec-mail exactly.
import { concat, encodedPublic, utf8, type PublicKeys } from './vsp'

export const addressPrivateKeysLabel = (address: string) => `vsm:v1:address-private-keys:${address}`
export const addressKeyMessage = (address: string, pub: PublicKeys) =>
  concat(utf8(`vsm:v1:address-key:${address.toLowerCase()}:`), encodedPublic(pub))
