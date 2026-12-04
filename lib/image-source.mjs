// Find where a container image comes from by reading its OCI labels from the
// registry (no pull, no Docker). Most projects set
// org.opencontainers.image.source to their source repository.

const ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export class ImageError extends Error {}

/** Split "ghcr.io/org/app:1.2@sha256:…" into registry, repository and reference. */
export function parseImage(image) {
	let rest = String(image ?? "").trim();
	if (!rest || /\s/.test(rest)) throw new ImageError(`"${image}" is not an image reference`);
	let digest;
	const at = rest.indexOf("@");
	if (at !== -1) {
		digest = rest.slice(at + 1);
		rest = rest.slice(0, at);
	}
	let registry = "docker.io";
	const slash = rest.indexOf("/");
	const first = slash === -1 ? "" : rest.slice(0, slash);
	if (first && (first.includes(".") || first.includes(":") || first === "localhost")) {
		registry = first;
		rest = rest.slice(slash + 1);
	}
	let tag = "latest";
	const colon = rest.lastIndexOf(":");
	if (colon !== -1 && !rest.slice(colon).includes("/")) {
		tag = rest.slice(colon + 1);
		rest = rest.slice(0, colon);
	}
	if (registry === "docker.io" && !rest.includes("/")) rest = `library/${rest}`;
	if (!/^[a-z0-9._/-]+$/.test(rest)) throw new ImageError(`"${image}" is not an image reference`);
	return { registry, repository: rest, reference: digest || tag };
}

function registryHost(registry) {
	return registry === "docker.io" ? "registry-1.docker.io" : registry;
}

async function registryFetch(url, accept, state) {
	const headers = { accept, "user-agent": "depreview" };
	if (state.token) headers.authorization = `Bearer ${state.token}`;
	let res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
	if (res.status === 401 && !state.token) {
		const challenge = res.headers.get("www-authenticate") || "";
		const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
		if (!realm || !realm.startsWith("https://")) throw new ImageError("the registry needs credentials this tool does not have");
		const tokenUrl = new URL(realm);
		for (const key of ["service", "scope"]) {
			const value = new RegExp(`${key}="([^"]+)"`).exec(challenge)?.[1];
			if (value) tokenUrl.searchParams.set(key, value);
		}
		const tokenRes = await fetch(tokenUrl, { headers: { "user-agent": "depreview" }, signal: AbortSignal.timeout(20_000) });
		if (!tokenRes.ok) throw new ImageError(`the registry's token service answered ${tokenRes.status}`);
		const body = await tokenRes.json();
		state.token = body.token || body.access_token;
		headers.authorization = `Bearer ${state.token}`;
		res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
	}
	if (res.status === 404) throw new ImageError("the registry has no such image or tag");
	if (!res.ok) throw new ImageError(`the registry answered ${res.status}`);
	return res.json();
}

/** Labels and source repository of an image, read anonymously from its registry. */
export async function imageSource(image) {
	const ref = parseImage(image);
	const base = `https://${registryHost(ref.registry)}/v2/${ref.repository}`;
	const state = {};
	let manifest = await registryFetch(`${base}/manifests/${ref.reference}`, ACCEPT, state);
	if (Array.isArray(manifest.manifests)) {
		const pick =
			manifest.manifests.find((m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64") ||
			manifest.manifests.find((m) => m.platform?.os !== "unknown") ||
			manifest.manifests[0];
		if (!pick) throw new ImageError("the image index lists no manifests");
		manifest = await registryFetch(`${base}/manifests/${pick.digest}`, ACCEPT, state);
	}
	const configDigest = manifest.config?.digest;
	if (!configDigest) throw new ImageError("the image manifest has no config");
	const config = await registryFetch(`${base}/blobs/${configDigest}`, "application/json", state);
	const labels = config.config?.Labels || {};
	const wanted = ["source", "url", "version", "revision", "title", "documentation", "vendor"];
	const oci = {};
	for (const key of wanted) {
		const value = labels[`org.opencontainers.image.${key}`];
		if (value) oci[key] = String(value).slice(0, 300);
	}
	return {
		image: `${ref.registry}/${ref.repository}:${ref.reference}`,
		source: oci.source || oci.url || null,
		labels: oci,
		entrypoint: config.config?.Entrypoint || null,
		cmd: config.config?.Cmd || null,
		workdir: config.config?.WorkingDir || null,
		user: config.config?.User || null,
	};
}
