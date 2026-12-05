const { posix } = require("path");
const { applyUpstreamUpdate, createImportedSkill, createUpstreamChecks, includeUpstreamPath,
    OPTIONAL_DOCUMENT, readUpdateSource, referencedDocuments, upstreamSource } = require("./upstream");

const RAW_HEADERS = { "User-Agent": "agents-manager-obsidian-plugin" };
const API_HEADERS = { ...RAW_HEADERS, Accept: "application/vnd.github+json" };

function decodeSegment(segment) {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw new Error("无效的 GitHub URL 编码片段：" + segment);
    }
}

function parseGitHubUrl(rawUrl) {
    const cleaned = String(rawUrl || "").trim().replace(/\/+$/, "");
    const match = cleaned.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/(.+))?$/i);
    if (!match) {
        throw new Error("无效的 GitHub 仓库地址（须使用 https://github.com/...）：" + rawUrl);
    }
    const owner = decodeSegment(match[1]);
    const repo = decodeSegment(match[2]);
    const rawTree = (match[3] || "").replace(/^\/+|\/+$/g, "");
    if (!rawTree) {
        return { owner, repo, branch: null, subpath: "", pinnedRef: null, treeSegments: [] };
    }
    const treeSegments = rawTree.split("/").filter(Boolean).map(decodeSegment);
    const first = treeSegments[0];
    const isCommitSha = Boolean(first && /^[0-9a-f]{7,40}$/i.test(first));
    return {
        owner,
        repo,
        branch: isCommitSha ? null : first,
        subpath: treeSegments.slice(1).join("/"),
        pinnedRef: first,
        treeSegments: isCommitSha ? [] : treeSegments,
    };
}

async function checkResponseError(response, url) {
    if (response.ok) return;
    let bodyText = "";
    try {
        bodyText = await response.text();
    } catch {
        // Ignore unread body errors.
    }
    const remaining = response.headers?.get?.("x-ratelimit-remaining");
    if (response.status === 429 || (response.status === 403 && (remaining === "0" || /rate limit/i.test(bodyText)))) {
        throw new Error("GitHub 请求过于频繁，请稍后再试。");
    }
    throw new Error("GitHub 请求失败（HTTP " + response.status + "）：" + url);
}

async function fetchJson(url, cache = "default") {
    const response = await fetch(url, { headers: API_HEADERS, cache });
    await checkResponseError(response, url);
    return response.json();
}

async function fetchBuffer(url) {
    const response = await fetch(url, { headers: RAW_HEADERS });
    await checkResponseError(response, url);
    return Buffer.from(await response.arrayBuffer());
}

function encodeUriPath(repoPath) {
    return repoPath.split("/").map(encodeURIComponent).join("/");
}

async function fetchCommits(parsed) {
    const params = new URLSearchParams({ per_page: "1" });
    if (parsed.branch) params.set("sha", parsed.branch);
    if (parsed.subpath) params.set("path", parsed.subpath);
    const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits?${params.toString()}`;
    return fetchJson(url, "no-cache");
}

async function resolveSlashRef(parsed) {
    if (!parsed.treeSegments || parsed.treeSegments.length <= 1) return null;
    const fullRest = parsed.treeSegments.join("/");
    const firstPrefix = parsed.treeSegments[0];
    for (const kind of ["heads", "tags"]) {
        const refUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/matching-refs/${kind}/${encodeURIComponent(firstPrefix)}`;
        let refs;
        try {
            refs = await fetchJson(refUrl);
        } catch {
            continue;
        }
        if (!Array.isArray(refs)) continue;
        const prefix = `refs/${kind}/`;
        let best = null;
        for (const item of refs) {
            const name = typeof item?.ref === "string" && item.ref.startsWith(prefix) ? item.ref.slice(prefix.length) : "";
            if (!name || name === parsed.branch) continue;
            if (fullRest === name || fullRest.startsWith(name + "/")) {
                if (!best || name.length > best.length) best = name;
            }
        }
        if (best) {
            return {
                ...parsed,
                branch: best,
                subpath: fullRest.length > best.length ? fullRest.slice(best.length + 1) : "",
            };
        }
    }
    return null;
}

async function fetchLatestRevision(url) {
    let parsed = parseGitHubUrl(url);
    let commits = null;
    let firstError = null;
    try {
        commits = await fetchCommits(parsed);
    } catch (error) {
        firstError = error;
    }
    if ((!Array.isArray(commits) || !commits.length) && parsed.treeSegments.length > 1) {
        const resolved = await resolveSlashRef(parsed);
        if (resolved) {
            parsed = resolved;
            commits = await fetchCommits(parsed);
            firstError = null;
        }
    }
    if (firstError) throw firstError;
    if (!Array.isArray(commits) || !commits.length) {
        throw new Error("未在 GitHub 上游找到提交记录。");
    }
    const latest = commits[0];
    const latestCommit = latest?.sha || "";
    if (!latestCommit) {
        throw new Error("GitHub 返回的提交记录缺少 SHA。");
    }

    return {
        latestCommit,
        commitMessage: String(latest?.commit?.message || "").split("\n")[0],
        parsed,
    };
}

function revisionStatus(commit, latestCommit) {
    if (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/i.test(commit)) return "unknown-baseline";
    return latestCommit.toLowerCase().startsWith(commit.toLowerCase()) ? "up-to-date" : "update-available";
}

function createUpdateChecks(app) {
    return createUpstreamChecks(app, "github", "latestCommit", fetchLatestRevision,
        (source, latestCommit) => revisionStatus(source.commit, latestCommit));
}

async function listTreeEntries(parsed, targetSha, legacy) {
    const treeUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/`;
    const fetchTree = async (ref, recursive = false) => {
        const result = await fetchJson(treeUrl + encodeURIComponent(ref) + (recursive ? "?recursive=1" : ""));
        if (!Array.isArray(result.tree) || (!recursive && result.truncated)) {
            throw new Error("无法完整读取 GitHub 技能目录。");
        }
        return result;
    };

    const entries = [];
    const prefix = parsed.subpath ? parsed.subpath + "/" : "";
    function addFile(item, rel) {
        if (item.type === "blob" || item.type === "commit") {
            entries.push({ rel, repoPath: prefix + rel, mode: item.mode, type: item.type });
        }
    }

    const treeData = await fetchTree(targetSha, true);
    if (treeData.truncated) {
        let tree = await fetchTree(targetSha);
        for (const segment of parsed.subpath.split("/").filter(Boolean)) {
            const child = tree.tree.find(item => item.path === segment && item.type === "tree");
            if (!child) throw new Error("未在 GitHub 上游找到指定技能目录。");
            tree = await fetchTree(child.sha);
        }
        async function walk(items, directory) {
            for (const item of items) {
                const rel = directory + item.path;
                if (!includeUpstreamPath(rel, legacy)) continue;
                if (item.type === "tree") await walk((await fetchTree(item.sha)).tree, rel + "/");
                else addFile(item, rel);
            }
        }
        await walk(tree.tree, "");
    } else {
        for (const item of treeData.tree) {
            if (item.type === "tree" || !item.path.startsWith(prefix)) continue;
            const rel = item.path.slice(prefix.length);
            if (includeUpstreamPath(rel, legacy)) addFile(item, rel);
        }
    }

    if (!entries.some(entry => entry.rel === "SKILL.md")) {
        throw new Error("上游目录中未找到 SKILL.md，已取消更新。");
    }
    return entries;
}

async function downloadEntries(parsed, targetSha, entries) {
    for (const entry of entries) {
        if (entry.mode === "120000") {
            throw new Error("上游技能包含不支持的软链接条目（" + entry.rel + "），已取消更新。");
        }
        if (entry.type === "commit" || entry.mode === "160000") {
            throw new Error("上游技能包含不支持的子模块条目（" + entry.rel + "），已取消更新。");
        }
    }
    const files = [];
    for (const entry of entries) {
        const url = `https://raw.githubusercontent.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/${encodeURIComponent(targetSha)}/${encodeUriPath(entry.repoPath)}`;
        const buf = await fetchBuffer(url);
        files.push({ rel: entry.rel, base64: buf.toString("base64"), mode: entry.mode === "100755" ? 0o755 : 0o644 });
    }
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    return files;
}

async function downloadSkillFiles(parsed, commit) {
    const entries = await listTreeEntries(parsed, commit, false);
    let optional = entries.filter(entry => OPTIONAL_DOCUMENT.test(posix.basename(entry.rel)));
    const files = await downloadEntries(parsed, commit, entries.filter(entry => !OPTIONAL_DOCUMENT.test(posix.basename(entry.rel))));
    let references = files;
    while (optional.length && references.length) {
        const required = referencedDocuments(references, optional);
        references = await downloadEntries(parsed, commit, optional.filter(entry => required.has(entry.rel)));
        files.push(...references);
        optional = optional.filter(entry => !required.has(entry.rel));
    }
    return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function previouslyCopiedPaths(source, parsed) {
    if (source.baseline && Object.hasOwn(source.baseline, "SKILL.md")) return Object.keys(source.baseline);
    if (!/^[0-9a-f]{7,40}$/i.test(source.commit || "")) return [];
    try {
        const entries = await listTreeEntries(parsed, source.commit, true);
        return entries.filter(entry => entry.type === "blob" && entry.mode !== "120000").map(entry => entry.rel);
    } catch {
        // Without the old file list, keep local-only paths during this update.
        return [];
    }
}

async function updateGitHubSkill(history, stateRoot, skill, checks) {
    const previous = readUpdateSource(stateRoot, skill, "commit");
    const { parsed, latestCommit } = await checks.fetchLatest(previous.url);
    if (revisionStatus(previous.commit, latestCommit) === "up-to-date") return null;
    const files = await downloadSkillFiles(parsed, latestCommit);
    const previousPaths = await previouslyCopiedPaths(previous, parsed);
    const source = upstreamSource({ kind: "github", url: previous.url, commit: latestCommit }, files);
    const label = latestCommit.slice(0, 7);
    await applyUpstreamUpdate(history, stateRoot, skill, previous, source, previousPaths, files, label);
    return { label };
}

async function importGitHubSkill(history, stateRoot, scope, url, checks) {
    const { parsed, latestCommit } = await checks.fetchLatest(url);
    const files = await downloadSkillFiles(parsed, latestCommit);
    const source = upstreamSource({ kind: "github", url, commit: latestCommit }, files);
    const fallback = parsed.subpath.split("/").at(-1) || parsed.repo;
    return createImportedSkill(history, stateRoot, scope, source, files, fallback);
}

module.exports = {
    parseGitHubUrl,
    downloadSkillFiles,
    createUpdateChecks,
    updateGitHubSkill,
    importGitHubSkill,
};
