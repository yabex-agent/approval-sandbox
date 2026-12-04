// A minimal GitHub REST client. `fetchImpl` is injectable so tests never touch the network.

const API = "https://api.github.com";

export function client(token, fetchImpl = fetch) {
  async function call(method, path, body) {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "pr-reviewer-app",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  /** GETs every page (100 per page) up to `maxPages`; `truncated` when more remain. */
  async function all(path, pick = (x) => x, maxPages = 3) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const batch = pick(await call("GET", `${path}${sep}per_page=100&page=${page}`));
      items.push(...batch);
      if (batch.length < 100) return { items, truncated: false };
    }
    return { items, truncated: true };
  }

  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
    put: (path, body) => call("PUT", path, body),
    all,
  };
}

/** Exchanges an App JWT for an installation token for `owner/repo`. */
export async function installationToken(jwt, repoFullName, fetchImpl = fetch) {
  const app = client(jwt, fetchImpl);
  const inst = await app.get(`/repos/${repoFullName}/installation`);
  const tok = await app.post(`/app/installations/${inst.id}/access_tokens`, {});
  return tok.token;
}
