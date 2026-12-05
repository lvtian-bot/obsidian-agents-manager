/*!
 * yauzl (MIT), Copyright (c) 2014 Josh Wolfe
 * pend (MIT), Copyright (c) 2014 Andrew Kelley
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const { fromBufferPromise } = require("yauzl");
const { downloadSkillFiles, parseGitHubUrl } = require("./github");
const { applyUpstreamUpdate, createImportedSkill, createUpstreamChecks, includeUpstreamPath,
    readUpdateSource, upstreamSource } = require("./upstream");

const CLAWHUB_URL = "https://clawhub.ai";
const VERSION = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
const COMMIT = /^[a-f0-9]{40}$/i;
const MAX_PACKAGE_SIZE = 16 * 1024 * 1024;
const MAX_EXPANDED_SIZE = 32 * 1024 * 1024;

function parseClawHubUrl(input) {
    const match = /^https:\/\/clawhub\.ai\/([a-z0-9][a-z0-9_-]*)\/(?:skills\/)?([a-z0-9][a-z0-9-]*)\/?(?:[?#].*)?$/i.exec(input.trim());
    if (!match) throw new Error("请填写 ClawHub 技能链接。");
    const owner = match[1].toLowerCase();
    const slug = match[2].toLowerCase();
    return { owner, slug, url: `${CLAWHUB_URL}/${owner}/skills/${slug}` };
}

async function requestClawHub(endpoint, params) {
    const url = new URL("/api/v1/" + endpoint, CLAWHUB_URL);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url.href, { cache: "no-cache", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`ClawHub 请求失败（HTTP ${response.status}）。`);
    return response;
}

function requestDownload(parsed, version) {
    return requestClawHub("download", {
        ownerHandle: parsed.owner, slug: parsed.slug, ...(version ? { version } : {}),
    });
}

function isJson(response) {
    return response.headers.get("content-type")?.includes("application/json");
}

async function readGitHubSource(response) {
    const source = await response.json();
    const repo = typeof source?.repo === "string" && /^(?:https:\/\/github\.com\/)?([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(source.repo);
    if (source?.sourceRef !== "public-github" || !repo || !COMMIT.test(source.commit) || typeof source.path !== "string") {
        throw new Error("ClawHub 返回的 GitHub 来源无法识别。");
    }
    const path = source.path === "." ? "" : source.path.replace(/\/$/, "");
    if (path) includeUpstreamPath(path, false);
    const subpath = path ? "/" + path.split("/").map(encodeURIComponent).join("/") : "";
    return parseGitHubUrl(`https://github.com/${repo[1]}/tree/${source.commit}${subpath}`);
}

async function fetchLatestClawHubVersion(url) {
    const parsed = parseClawHubUrl(url);
    const response = await requestClawHub("skills/" + parsed.slug, { ownerHandle: parsed.owner });
    const details = await response.json();
    if (details.owner?.handle?.toLowerCase() !== parsed.owner) throw new Error("ClawHub 返回的发布者与链接不一致。");
    const version = details.latestVersion?.version;
    if (typeof version === "string" && VERSION.test(version)) {
        return { parsed, latestVersion: version, commitMessage: String(details.latestVersion.changelog || "").split("\n")[0] };
    }
    const download = await requestDownload(parsed);
    if (!isJson(download)) {
        await download.body?.cancel();
        throw new Error("ClawHub 未返回可用的技能版本。");
    }
    const githubSource = await readGitHubSource(download);
    return { parsed, githubSource, latestVersion: githubSource.pinnedRef };
}

async function readClawHubArchive(response) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_PACKAGE_SIZE) throw new Error("ClawHub 下载包过大。");
        chunks.push(chunk);
    }
    const archive = await fromBufferPromise(Buffer.concat(chunks, size), { strictFileNames: true });
    const files = [];
    let expandedSize = 0;
    try {
        for await (const entry of archive.eachEntry()) {
            const rel = entry.fileName;
            const mode = entry.externalFileAttributes >>> 16;
            const type = mode & 0o170000;
            if (type && type !== 0o100000 && type !== 0o040000) {
                throw new Error("技能目录内包含不支持的文件类型：" + rel);
            }
            if (rel.endsWith("/") || type === 0o040000 || rel === "_meta.json" || !includeUpstreamPath(rel, false)) continue;
            expandedSize += entry.uncompressedSize;
            if (expandedSize > MAX_EXPANDED_SIZE) throw new Error("ClawHub 下载包过大。");
            const stream = await archive.openReadStreamPromise(entry);
            const parts = [];
            for await (const part of stream) parts.push(part);
            files.push({ rel, base64: Buffer.concat(parts).toString("base64"), mode: mode & 0o111 ? 0o755 : 0o644 });
        }
    } finally {
        archive.close();
    }
    if (!files.some(file => file.rel === "SKILL.md")) throw new Error("ClawHub 下载包中未找到 SKILL.md。");
    return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function downloadClawHubFiles({ parsed, latestVersion, githubSource }) {
    if (githubSource) return downloadSkillFiles(githubSource, githubSource.pinnedRef);
    const download = await requestDownload(parsed, latestVersion);
    if (isJson(download)) {
        const source = await readGitHubSource(download);
        return downloadSkillFiles(source, source.pinnedRef);
    }
    return readClawHubArchive(download);
}

function versionLabel(version) {
    return COMMIT.test(version) ? version.slice(0, 7) : version;
}

function createClawHubUpdateChecks(app) {
    return createUpstreamChecks(app, "clawhub", "latestVersion", fetchLatestClawHubVersion,
        (source, version) => !source.version ? "unknown-baseline" :
            source.version === version ? "up-to-date" : "update-available");
}

async function importClawHubSkill(history, stateRoot, scope, url, checks) {
    const latest = await checks.fetchLatest(url);
    const files = await downloadClawHubFiles(latest);
    const source = upstreamSource({ kind: "clawhub", url, version: latest.latestVersion }, files);
    return createImportedSkill(history, stateRoot, scope, source, files, latest.parsed.slug);
}

async function updateClawHubSkill(history, stateRoot, skill, checks) {
    const previous = readUpdateSource(stateRoot, skill, "version");
    const latest = await checks.fetchLatest(previous.url);
    if (previous.version === latest.latestVersion) return null;
    const files = await downloadClawHubFiles(latest);
    const source = upstreamSource({ kind: "clawhub", url: previous.url, version: latest.latestVersion }, files);
    const label = versionLabel(latest.latestVersion);
    await applyUpstreamUpdate(history, stateRoot, skill, previous, source, Object.keys(previous.baseline || {}), files, label);
    return { label };
}

module.exports = { parseClawHubUrl, createClawHubUpdateChecks, importClawHubSkill, updateClawHubSkill, versionLabel };
