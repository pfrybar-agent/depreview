// The few Gitea and GitHub API calls the publisher needs. Both platforms use
// the same paths for pull requests and issue comments, so one client serves
// both; only the base URL differs.

export class ForgeError extends Error {}

export function createForge({ apiUrl, token, repo }) {
	const base = `${apiUrl.replace(/\/+$/, "")}/repos/${repo}`;

	async function call(method, path, body) {
		let res;
		try {
			res = await fetch(`${base}${path}`, {
				method,
				headers: {
					authorization: `token ${token}`,
					accept: "application/json",
					"content-type": "application/json",
					"user-agent": "depreview",
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(30_000),
			});
		} catch (e) {
			throw new ForgeError(`${method} ${path} failed: ${e.message}`);
		}
		if (!res.ok) {
			const text = (await res.text().catch(() => "")).slice(0, 300);
			throw new ForgeError(`${method} ${path} answered ${res.status}: ${text}`);
		}
		return res.status === 204 ? null : res.json();
	}

	return {
		/** Current head SHA of a pull request. */
		async headSha(number) {
			const pr = await call("GET", `/pulls/${number}`);
			return pr?.head?.sha ?? null;
		},

		/** The first comment on the pull request whose body contains marker, or null. */
		async findComment(number, marker) {
			for (let page = 1; page <= 20; page++) {
				// "limit" is Gitea's page size, "per_page" GitHub's; each ignores the other.
				const batch = await call("GET", `/issues/${number}/comments?page=${page}&limit=50&per_page=50`);
				if (!Array.isArray(batch) || batch.length === 0) return null;
				const hit = batch.find((c) => typeof c.body === "string" && c.body.includes(marker));
				if (hit) return hit;
				if (batch.length < 50) return null;
			}
			return null;
		},

		createComment(number, body) {
			return call("POST", `/issues/${number}/comments`, { body });
		},

		updateComment(id, body) {
			return call("PATCH", `/issues/comments/${id}`, { body });
		},
	};
}
