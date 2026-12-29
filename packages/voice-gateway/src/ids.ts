import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const BASE32 = "0123456789abcdefghjkmnpqrstvwxyz";

function base32(bytes: Uint8Array): string {
	let out = "";
	let buffer = 0;
	let bits = 0;
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32[(buffer >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
	return out;
}

/** `vs_…`, `ev_…`, `del_…`: a prefix plus random base32. */
export function randomId(prefix: string, bytes = 16): string {
	return `${prefix}_${base32(randomBytes(bytes))}`;
}

/** `vds_…`: 32 random bytes, base64url. */
export function newDeviceSecret(): string {
	return `vds_${randomBytes(32).toString("base64url")}`;
}

/** The device-secret index key: the secret itself is never a map key. */
export function secretDigest(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}

export function secretsEqual(a: string, b: string): boolean {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}
