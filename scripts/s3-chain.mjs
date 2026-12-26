#!/usr/bin/env node
// Prints the certificate chain of an S3 endpoint and says whether this machine
// trusts it.
//
// Why it exists: "Trust anchor for certification path not found" on a phone
// means the device's certificate store lacks the root the endpoint's chain ends
// at. Which root that is depends on the provider and on the hostname — the
// same storage can be reachable under several hostnames with different chains.
//
// Usage:
//   node scripts/s3-chain.mjs https://s3.example.com
//   node scripts/s3-chain.mjs https://s3.example.com:8443
import { connect } from "node:tls";

const endpoint = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (!endpoint) {
	console.error("usage: node scripts/s3-chain.mjs <https://endpoint>");
	process.exit(2);
}

const url = new URL(endpoint);
const port = Number(url.port) || 443;

const socket = connect(
	{
		host: url.hostname,
		servername: url.hostname,
		port,
		// The point of the script is to see the chain, so an untrusted chain
		// must not abort the handshake.
		rejectUnauthorized: false,
	},
	() => {
		// Node hands back the leaf with a link to its issuer, and so on up the
		// chain: leaf -> intermediate -> root. A self-signed root links to
		// itself, so the walk stops when the subject stops changing.
		const certs = [];
		let previousSubject = "";
		for (let c = socket.getPeerCertificate(true), i = 0; c && i < 10; i++) {
			const subject = c.subject?.CN ?? "";
			if (subject && subject === previousSubject) break;
			certs.push(c);
			previousSubject = subject;
			c = c.issuerCertificate;
		}

		console.log(`Chain of ${url.host}:`);
		for (const c of certs) {
			if (!c) continue;
			console.log(`  ${c.subject?.CN ?? "?"}`);
			console.log(`    issuer: ${c.issuer?.CN ?? "?"}`);
			console.log(`    valid:  ${c.valid_from ?? "?"} .. ${c.valid_to ?? "?"}`);
			if (c.fingerprint256) console.log(`    sha256: ${c.fingerprint256}`);
		}

		const root = certs[certs.length - 1];
		console.log("");
		console.log(`Root of the chain: ${root?.subject?.CN ?? "?"}`);
		console.log(`This machine trusts it: ${socket.authorized ? "yes" : "no"}`);
		if (!socket.authorized) console.log(`Reason: ${socket.authorizationError}`);
		console.log("");
		console.log(
			"A phone that refuses this chain is missing that root from its system store."
		);
		console.log(
			"Android ships GlobalSign Root R46 from Android 14, iOS from iOS 15; a chain" +
				"\nending in GlobalSign Root CA - R3 is trusted by every Android and iOS."
		);
		socket.end();
	}
);

socket.on("error", (e) => {
	console.error(`Cannot reach ${url.host}: ${e.message}`);
	process.exit(1);
});
