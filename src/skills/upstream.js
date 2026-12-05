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

function replaceUpstreamFiles(beforeFiles, previousPaths, upstreamFiles) {
    const local = new Map(beforeFiles.map(file => [file.rel, file]));
    const upstreamPaths = new Set(upstreamFiles.map(file => file.rel));
    let removedDocuments = [];
    for (const rel of previousPaths) {
        if (upstreamPaths.has(rel)) continue;
        const current = local.get(rel);
        if (current && OPTIONAL_DOCUMENT.test(posix.basename(rel))) removedDocuments.push(current);
        local.delete(rel);
    }
    for (const file of upstreamFiles) local.set(file.rel, file);

    let references = [...local.values()];
    while (removedDocuments.length && references.length) {
        const required = referencedDocuments(references, removedDocuments);
        references = removedDocuments.filter(file => required.has(file.rel));
        for (const file of references) local.set(file.rel, file);
        removedDocuments = removedDocuments.filter(file => !required.has(file.rel));
    }
    return [...local.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

function upstreamSource(source, files) {
    const baseline = Object.fromEntries(files.map(file => [file.rel, {
        hash: createHash("sha256").update(file.base64, "base64").digest("hex"), mode: file.mode,
    }]));
    return { ...source, updatedAt: new Date().toISOString(), baseline };
}

function readUpdateSource(stateRoot, skill, revisionField) {
    const source = readSkillSources(stateRoot).skills[skill.sourceKey];
    if (source?.kind !== skill.source.kind || source.url !== skill.source.url ||
        (source[revisionField] || "") !== skill.source[revisionField]) {
        throw new Error("技能来源记录已发生变化，请刷新后重试。");
    }
    return source;
}

async function applyUpstreamUpdate(history, stateRoot, skill, previous, source, previousPaths, files, versionLabel) {
    const beforeEmptyDirs = [];
    const beforeFiles = snapshotDirectoryFiles(skill.dir, beforeEmptyDirs);
    const afterFiles = replaceUpstreamFiles(beforeFiles, previousPaths, files);
    await history.apply({
        type: source.kind === "github" ? "github-update" : "clawhub-update",
        preserveLocalFiles: true,
        label: "更新 " + skill.name + "（" + versionLabel + "）",
        skillDir: skill.dir,
        sourceKey: skill.sourceKey,
        beforeEmptyDirs,
        beforeFiles,
        afterFiles,
        ...skillSourceChange(stateRoot, skill.sourceKey, source, previous),
    });
}

function createImportedSkill(history, stateRoot, scope, source, files, fallbackName) {
    const md = files.find(file => file.rel === "SKILL.md");
    const frontmatter = parseSkillFrontmatter(Buffer.from(md.base64, "base64").toString("utf8"));
    const skill = skillCreationTarget(scope, frontmatter.name || fallbackName);
    return createSkill(history, skill, files, skillSourceChange(stateRoot, skill.sourceKey, source));
}

const CHECK_MAX_AGE = 24 * 60 * 60 * 1000;

function createUpstreamChecks(app, kind, revisionField, fetchRevision, revisionStatus) {
    const results = new Map();
    const pending = new Map();
    const storageKey = url => `agents-manager:${kind}-check:${url}`;

    function status(source) {
        if (!results.has(source.url)) results.set(source.url, app.loadLocalStorage(storageKey(source.url)));
        const entry = results.get(source.url);
        if (entry?.error) return entry;
        const latestRevision = entry?.[revisionField];
        if (typeof latestRevision !== "string" || !latestRevision) return null;
        const age = Date.now() - entry.checkedAt;
        if (!Number.isFinite(age) || age < 0 || age >= CHECK_MAX_AGE) return null;
        return { ...entry, latestRevision, status: revisionStatus(source, latestRevision) };
    }

    function fetchLatest(url) {
        if (pending.has(url)) return pending.get(url);
        const request = fetchRevision(url).then(result => {
            if (pending.get(url) === request) {
                const entry = { [revisionField]: result[revisionField], commitMessage: result.commitMessage, checkedAt: Date.now() };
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

module.exports = {
    OPTIONAL_DOCUMENT, applyUpstreamUpdate, createImportedSkill, createUpstreamChecks,
    includeUpstreamPath, readUpdateSource, referencedDocuments, upstreamSource,
};
