// Minimal Google Sheets access with a service account key (GOOGLE_SA_JSON secret).
// The service account can only touch sheets shared with its email.

const b64url = (bytes: ArrayBuffer | Uint8Array | string) => {
	const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes)
	let s = ""
	for (const b of raw) s += String.fromCharCode(b)
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

async function accessToken(saJson: string): Promise<string> {
	const sa = JSON.parse(saJson) as { client_email: string; private_key: string }
	const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0))
	const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
	const now = Math.floor(Date.now() / 1000)
	const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
		JSON.stringify({
			iss: sa.client_email,
			scope: "https://www.googleapis.com/auth/spreadsheets",
			aud: "https://oauth2.googleapis.com/token",
			iat: now,
			exp: now + 3600,
		}),
	)}`
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned))
	const res = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion: `${unsigned}.${b64url(sig)}`,
		}),
	})
	const body = (await res.json()) as { access_token?: string; error?: string }
	if (!body.access_token) throw new Error(`google token: ${body.error ?? res.status}`)
	return body.access_token
}

export async function sheetValues(saJson: string, sheetId: string, range: string) {
	const token = await accessToken(saJson)
	const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values`
	return {
		async read(): Promise<string[][]> {
			const res = await fetch(`${base}/${encodeURIComponent(range)}`, { headers: { authorization: `Bearer ${token}` } })
			if (!res.ok) throw new Error(`sheets read ${res.status}`)
			return ((await res.json()) as { values?: string[][] }).values ?? []
		},
		async write(start: string, values: string[][]): Promise<void> {
			const res = await fetch(`${base}/${encodeURIComponent(start)}?valueInputOption=RAW`, {
				method: "PUT",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ values }),
			})
			if (!res.ok) throw new Error(`sheets write ${res.status}`)
		},
	}
}
