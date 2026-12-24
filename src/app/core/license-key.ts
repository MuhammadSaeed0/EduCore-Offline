/**
 * The public half of the seller's activation key (P-256). Made by `node scripts/license.mjs keygen`.
 * It can only check codes, not make them; the private half never leaves the seller.
 */
export const licensePublicKey: JsonWebKey = {
  kty: 'EC',
  crv: 'P-256',
  x: 'U8B7QieViilw93w9DnIsou1bN3odgl5fS6feMLmRoK8',
  y: 'wfxh5aKy3iFqFyX8cZoVmGHY5--F0co2GYFHmIWpkFA',
};
