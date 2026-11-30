const { createHash } = require("crypto");
const { posix } = require("path");
const { parseSkillFrontmatter, readSkillSources, skillCreationTarget, skillSourceChange } = require("./model");
const { createSkill, snapshotDirectoryFiles } = require("./links");

const EXCLUDED_SEGMENTS = new Set([".git", ".github", ".gitignore", "node_modules"]);
const PLUGIN_DIRECTORIES = new Set([".agent-plugin", ".claude-plugin", ".codex-plugin", ".cursor-plugin"]);
const PACKAGING_FILES = new Set(["plugin.json", "marketplace.json", ".mcp.json", "mcp.json", ".app.json", "hooks/hooks.json"]);
const HARNESS_PATHS = [
    /(?:^|\/)agents\/openai\.ya?ml(?:\/|$)/,
    /(?:^|\/)\.claude\/(?:settings(?:\.local)?\.json|agents|commands)(?:\/|$)/,
    /(?:^|\/)\.codex\/config\.toml(?:\/|$)/,
    /(?:^|\/)\.cursor\/rules(?:\/|$)/,
    /(?:^|\/)\.gemini\/settings\.json(?:\/|$)/,
];
const OPTIONAL_DOCUMENT = /^(?:readme|changelog|version)(?:(?:\.[\w-]+)*\.(?:md|markdown|mdx|rst|txt|adoc|asciidoc|textile|org|html?|pdf))?$/i;
const REFERENCE_TOKEN = /"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|[^\s"'`<>()[\]{}:;|=,!?&，。；：！？、]+/g;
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

function includeUpstreamPath(relPath, legacy) {
    if (typeof relPath !== "string" || !relPath || /[\\:\0-\x1f]/.test(relPath)) {
        throw new Error("上游包含不安全的文件路径：" + relPath);
    }
    const segments = relPath.split("/");
    if (segments.some(seg => !seg || seg === "." || seg === "..")) {
        throw new Error("上游包含不安全的文件路径：" + relPath);
    }
    if (segments.some(seg => EXCLUDED_SEGMENTS.has(seg.toLowerCase()))) return false;
    const lower = relPath.toLowerCase();
    if (legacy) return lower !== "agents/openai.yaml";
    return !segments.some(seg => PLUGIN_DIRECTORIES.has(seg.toLowerCase())) &&
        !PACKAGING_FILES.has(lower) && !HARNESS_PATHS.some(pattern => pattern.test(lower));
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

const CHECK_MAX_AGE = 24 * 60 * 60 * 1000;

function revisionStatus(commit, latestCommit) {
    if (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/i.test(commit)) return "unknown-baseline";
    return latestCommit.toLowerCase().startsWith(commit.toLowerCase()) ? "up-to-date" : "update-available";
}

function createUpdateChecks(app) {
    const results = new Map();
    const pending = new Map();
    const storageKey = url => "agents-manager:github-check:" + url;

    function status(source) {
        if (!results.has(source.url)) results.set(source.url, app.loadLocalStorage(storageKey(source.url)));
        const entry = results.get(source.url);
        if (entry?.error) return entry;
        if (typeof entry?.latestCommit !== "string" || !entry.latestCommit) return null;
        const age = Date.now() - entry?.checkedAt;
        if (!Number.isFinite(age) || age < 0 || age >= CHECK_MAX_AGE) return null;
        return { ...entry, status: revisionStatus(source.commit, entry.latestCommit) };
    }

    function fetchLatest(url) {
        if (pending.has(url)) return pending.get(url);
        const request = fetchLatestRevision(url).then(result => {
            if (pending.get(url) === request) {
                const entry = { latestCommit: result.latestCommit, commitMessage: result.commitMessage, checkedAt: Date.now() };
                results.set(url, entry);
                app.saveLocalStorage(storageKey(url), entry);
            }
            return result;
        }, error => {
            if (pending.get(url) === request) {
                results.set(url, { error: error.message || String(error) });
                app.saveLocalStorage(storageKey(url), null);
            }
            throw error;
        }).finally(() => pending.delete(url));
        pending.set(url, request);
        return request;
    }

    return { status, fetchLatest, dispose: () => pending.clear() };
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

function* referenceTokens(body) {
    for (const match of body.matchAll(REFERENCE_TOKEN)) {
        const quoted = match[1] ?? match[2] ?? match[3];
        yield quoted ?? match[0];
        if (quoted) {
            for (const part of quoted.matchAll(REFERENCE_TOKEN)) {
                yield part[1] ?? part[2] ?? part[3] ?? part[0];
            }
        }
    }
}

function referencedDocuments(files, candidates) {
    const knownPaths = new Set(candidates.map(entry => entry.rel));
    const found = new Set();
    for (const file of files) {
        const body = Buffer.from(file.base64, "base64").toString("utf8");
        if (body.includes("\0") || body.includes("\ufffd")) continue;
        // Check both standalone quoted paths and paths inside inline commands.
        for (const reference of referenceTokens(body)) {
            let token = reference.split("#")[0].replace(/[.,]+$/, "");
            try {
                token = decodeURIComponent(token).replace(/\\+/g, "/");
            } catch {
                continue;
            }
            if (token.startsWith("/") || token.includes("://") || !OPTIONAL_DOCUMENT.test(posix.basename(token))) continue;
            const adjacent = posix.join(posix.dirname(file.rel), token);
            const rel = knownPaths.has(adjacent) ? adjacent : posix.normalize(token);
            if (knownPaths.has(rel)) found.add(rel);
        }
    }
    return found;
}

async function downloadSkillFiles(parsed, commit, legacy = false) {
    const entries = await listTreeEntries(parsed, commit, legacy);
    if (legacy) return downloadEntries(parsed, commit, entries);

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

function fingerprint(file) {
    return { hash: createHash("sha256").update(file.base64, "base64").digest("hex"), mode: file.mode };
}

function upstreamSource(url, commit, files) {
    return {
        kind: "github", url, commit, updatedAt: new Date().toISOString(),
        baseline: Object.fromEntries(files.map(file => [file.rel, fingerprint(file)])),
    };
}

async function loadBaseline(source, parsed) {
    if (source.baseline != null) {
        if (!Object.hasOwn(source.baseline, "SKILL.md") || Object.values(source.baseline).some(file =>
            !/^[0-9a-f]{64}$/.test(file?.hash || "") || ![0o644, 0o755].includes(file?.mode))) {
            throw new Error("技能的上游文件记录无法核对，已暂停更新以保护本地文件。");
        }
        return source.baseline;
    }
    if (!/^[0-9a-f]{7,40}$/i.test(source.commit || "")) {
        throw new Error("缺少可核对的上游提交。请在来源设置中填写当前技能复制自的提交，再检查更新。");
    }
    try {
        const files = await downloadSkillFiles(parsed, source.commit, true);
        return Object.fromEntries(files.map(file => [file.rel, fingerprint(file)]));
    } catch (error) {
        throw new Error("无法读取已复制的上游提交，已暂停更新以保护本地文件。\n" + error.message);
    }
}

function mergeSkillFiles(beforeFiles, baseline, upstreamFiles, upstreamBaseline) {
    const local = new Map(beforeFiles.map(file => [file.rel, file]));
    const upstream = new Map(upstreamFiles.map(file => [file.rel, file]));
    const conflicts = [];
    let removedDocuments = [];
    for (const rel of new Set([...Object.keys(baseline), ...upstream.keys()])) {
        const previous = Object.hasOwn(baseline, rel) ? baseline[rel] : undefined;
        const next = Object.hasOwn(upstreamBaseline, rel) ? upstreamBaseline[rel] : undefined;
        if (previous?.hash === next?.hash && previous?.mode === next?.mode) continue;

        const current = local.get(rel);
        const disk = current && fingerprint(current);
        const matches = candidate => disk?.hash === candidate?.hash &&
            (process.platform === "win32" || disk?.mode === candidate?.mode);
        if (matches(next)) continue;
        if (!matches(previous)) {
            conflicts.push(rel);
            continue;
        }
        if (upstream.has(rel)) {
            local.set(rel, upstream.get(rel));
        } else {
            if (current && OPTIONAL_DOCUMENT.test(posix.basename(rel))) removedDocuments.push(current);
            local.delete(rel);
        }
    }
    if (conflicts.length) {
        throw new Error("以下文件的本地改动与上游变更冲突，已暂停本次更新。请核对差异并保留需要的内容后重试。\n" +
            conflicts.join("\n"));
    }
    let references = [...local.values()];
    while (removedDocuments.length && references.length) {
        const required = referencedDocuments(references, removedDocuments);
        references = removedDocuments.filter(file => required.has(file.rel));
        for (const file of references) local.set(file.rel, file);
        removedDocuments = removedDocuments.filter(file => !required.has(file.rel));
    }
    return [...local.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

async function updateGitHubSkill(history, stateRoot, skill, checks) {
    const previous = readSkillSources(stateRoot).skills[skill.sourceKey];
    if (previous?.kind !== "github" || previous.url !== skill.source.url ||
        (previous.commit || "") !== skill.source.commit) {
        throw new Error("技能来源记录已发生变化，请刷新后重试。");
    }
    const check = await checks.fetchLatest(previous.url);
    if (revisionStatus(previous.commit, check.latestCommit) === "up-to-date") return null;
    const files = await downloadSkillFiles(check.parsed, check.latestCommit);
    const baseline = await loadBaseline(previous, check.parsed);
    const source = upstreamSource(previous.url, check.latestCommit, files);
    const beforeEmptyDirs = [];
    const beforeFiles = snapshotDirectoryFiles(skill.dir, beforeEmptyDirs);
    const afterFiles = mergeSkillFiles(beforeFiles, baseline, files, source.baseline);
    if (!afterFiles.some(file => file.rel === "SKILL.md")) {
        throw new Error("本地技能目录已缺少 SKILL.md，请刷新后重试。");
    }
    await history.apply({
        type: "github-update",
        preserveLocalFiles: true,
        label: "更新 " + skill.name + "（" + source.commit.slice(0, 7) + "）",
        skillDir: skill.dir,
        sourceKey: skill.sourceKey,
        beforeEmptyDirs,
        beforeFiles,
        afterFiles,
        ...skillSourceChange(stateRoot, skill.sourceKey, source, previous),
    });

    return { latestCommit: source.commit };
}

async function importGitHubSkill(history, stateRoot, scope, url, checks) {
    const check = await checks.fetchLatest(url);
    const { parsed, latestCommit } = check;
    const files = await downloadSkillFiles(parsed, latestCommit);
    const source = upstreamSource(url, latestCommit, files);
    const md = files.find(file => file.rel === "SKILL.md");
    const frontmatter = parseSkillFrontmatter(Buffer.from(md.base64, "base64").toString("utf8"));
    const fallback = parsed.subpath.split("/").at(-1) || parsed.repo;
    const skill = skillCreationTarget(scope, frontmatter.name || fallback);
    return createSkill(history, skill, files, skillSourceChange(stateRoot, skill.sourceKey, source));
}

module.exports = {
    parseGitHubUrl,
    createUpdateChecks,
    updateGitHubSkill,
    importGitHubSkill,
};
