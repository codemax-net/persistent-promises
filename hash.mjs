/**
 * @fileoverview Browser-safe hashing and UUID helpers built on Web Crypto.
 * Uses only globalThis.crypto and TextEncoder so the same code runs in Node
 * and in secure browser contexts.
 */

const encoder = new TextEncoder();

/**
 * Computes the lowercase hex SHA-256 digest of a string.
 * @param {string} text Text to hash.
 * @returns {Promise<string>} 64-character lowercase hex digest.
 */
export async function sha256Hex(text) {
	const subtle = globalThis.crypto?.subtle;
	if (typeof subtle?.digest !== "function") {
		throw new Error(
			"Web Crypto (crypto.subtle) is unavailable. Run in a secure context " +
			"(https or localhost) or pass a custom hash function to createPersistentImporter.",
		);
	}
	const digest = await subtle.digest("SHA-256", encoder.encode(text));
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns a random UUID v4 using Web Crypto.
 * @returns {string} Random UUID.
 */
export function randomUUID() {
	return globalThis.crypto.randomUUID();
}
