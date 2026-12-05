const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { readText, replaceText } = require("../instructions/storage");
const { canonicalPath, skillSourceChange } = require("./model");

function linkTypeForPlatform() {
    return process.platform === "win32" ? "junction" : "dir";
}

function normalizeReadlinkTarget(linkPath, rawTarget) {
    let cleaned = String(rawTarget || "");
    if (cleaned.startsWith("\\\\?\\UNC\\")) {
        cleaned = "\\\\" + cleaned.slice(8);
    } else if (cleaned.startsWith("\\\\?\\")) {
        cleaned = cleaned.slice(4);
    }
    return path.resolve(path.dirname(linkPath), cleaned);
}

function inspectPath(targetPath) {
    const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stat) return { kind: "missing" };
    if (stat.isSymbolicLink()) {
        let rawTarget = "";
        let resolvedTarget = "";
        let targetExists = false;
        let targetIsDir = false;
        try {
            rawTarget = fs.readlinkSync(targetPath);
            resolvedTarget = normalizeReadlinkTarget(targetPath, rawTarget);
        } catch {
            // Leave target empty if unreadable.
        }
        try {
            const targetStat = fs.statSync(targetPath);
            targetExists = true;
            targetIsDir = targetStat.isDirectory();
        } catch {
            // Broken symlink or dangling junction.
        }
        return { kind: "symlink", rawTarget, resolvedTarget, targetExists, targetIsDir };
    }
    if (stat.isDirectory()) return { kind: "directory" };
    return { kind: "file" };
}

function safeUnlinkSymlink(linkPath) {
    const stat = fs.lstatSync(linkPath, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isSymbolicLink()) {
        throw new Error("目标不是软链接，已停止删除：" + linkPath);
    }
    fs.unlinkSync(linkPath);
    return true;
}

function sameRealDir(dirA, dirB) {
    try {
        return canonicalPath(fs.realpathSync(dirA)) === canonicalPath(fs.realpathSync(dirB));
    } catch {
        return false;
    }
}

function inspectScopeHarnesses(scope) {
    const skillMap = new Map(scope.skills.map(skill => [skill.name, skill]));
    const sourceRootKey = canonicalPath(scope.sourceRoot);

    return scope.harnessTargets.map(harness => {
        const dirInfo = inspectPath(harness.targetDir);
        const result = {
            name: harness.name,
            rawPath: harness.rawPath,
            targetDir: harness.targetDir,
            status: "ready",
            reason: "",
            wholeTarget: "",
            skills: {},
            brokenLinks: [],
        };

        if (dirInfo.kind === "symlink") {
            if (dirInfo.resolvedTarget && canonicalPath(dirInfo.resolvedTarget) === sourceRootKey) {
                result.status = "whole-dir-linked";
                result.wholeTarget = dirInfo.resolvedTarget;
                result.reason = "当前整个技能目录已链接到源目录，不能在其中直接写入单个技能链接。";
                return result;
            }
            result.status = "dir-conflict";
            result.reason = "目标目录是指向其他位置的软链接：" + (dirInfo.resolvedTarget || dirInfo.rawTarget);
            return result;
        }
        if (dirInfo.kind === "file") {
            result.status = "dir-conflict";
            result.reason = "目标路径是普通文件，无法作为技能目录。";
            return result;
        }
        if (dirInfo.kind === "directory" && fs.existsSync(scope.sourceRoot) && sameRealDir(harness.targetDir, scope.sourceRoot)) {
            result.status = "dir-conflict";
            result.reason = "目标目录解析后与源技能目录相同，已禁止写入。";
            return result;
        }

        for (const skill of scope.skills) {
            const linkPath = path.join(harness.targetDir, skill.name);
            const entry = inspectPath(linkPath);
            if (entry.kind === "missing") {
                result.skills[skill.name] = { status: "unlinked", linkPath };
            } else if (entry.kind === "symlink") {
                if (!entry.targetExists || !entry.targetIsDir) {
                    result.skills[skill.name] = { status: "broken", linkPath, reason: "软链接失效（目标不存在或非目录）" };
                } else if (canonicalPath(entry.resolvedTarget) === canonicalPath(skill.dir)) {
                    result.skills[skill.name] = { status: "linked", linkPath };
                } else {
                    result.skills[skill.name] = { status: "conflict", linkPath, reason: "已是指向其他路径的软链接：" + entry.resolvedTarget };
                }
            } else if (entry.kind === "directory") {
                result.skills[skill.name] = { status: "conflict", linkPath, reason: "已存在同名实体目录，不覆盖" };
            } else {
                result.skills[skill.name] = { status: "conflict", linkPath, reason: "已存在同名文件，不覆盖" };
            }
        }

        if (dirInfo.kind === "directory") {
            for (const entry of fs.readdirSync(harness.targetDir, { withFileTypes: true })) {
                if (entry.name.startsWith(".") || skillMap.has(entry.name)) continue;
                if (!entry.isSymbolicLink()) continue;
                const childPath = path.join(harness.targetDir, entry.name);
                const childInfo = inspectPath(childPath);
                const pointsIntoSource = childInfo.resolvedTarget &&
                    canonicalPath(path.dirname(childInfo.resolvedTarget)) === sourceRootKey;
                if (!childInfo.targetExists || !childInfo.targetIsDir || pointsIntoSource) {
                    result.brokenLinks.push({
                        name: entry.name,
                        linkPath: childPath,
                        target: childInfo.resolvedTarget || childInfo.rawTarget,
                    });
                }
            }
        }

        return result;
    });
}

function collectMissingAncestors(dirPath) {
    const missing = [];
    let current = path.resolve(dirPath);
    while (current && !fs.existsSync(current)) {
        missing.unshift(current);
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return missing;
}

function removeEmptyDirs(dirs) {
    for (const dir of dirs.slice().reverse()) {
        try {
            if (inspectPath(dir).kind === "directory" && fs.readdirSync(dir).length === 0) {
                fs.rmdirSync(dir);
            }
        } catch {
            // Keep non-empty or protected directories intact.
        }
    }
}

function snapshotDirectoryFiles(rootDir, emptyDirs = []) {
    assertNoSymlinksForSnapshot(rootDir);
    const files = [];
    if (!fs.existsSync(rootDir)) return files;
    function walk(current, relBase) {
        const entries = fs.readdirSync(current, { withFileTypes: true });
        if (relBase && !entries.length) emptyDirs.push(relBase);
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            const rel = relBase ? relBase + "/" + entry.name : entry.name;
            if (entry.isDirectory()) {
                walk(full, rel);
            } else if (entry.isFile()) {
                const item = { rel, base64: fs.readFileSync(full).toString("base64") };
                if (process.platform !== "win32") {
                    item.mode = fs.statSync(full).mode & 0o7777;
                }
                files.push(item);
            }
        }
    }
    walk(rootDir, "");
    emptyDirs.sort();
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    return files;
}

function assertNoSymlinksForSnapshot(rootDir) {
    const rootStat = fs.lstatSync(rootDir, { throwIfNoEntry: false });
    if (!rootStat) return;
    if (rootStat.isSymbolicLink()) {
        throw new Error("技能根目录是软链接，已拒绝更新以免影响链接目标：" + rootDir);
    }
    if (!rootStat.isDirectory()) throw new Error("技能路径不是目录：" + rootDir);
    function walk(current, relBase) {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            const rel = relBase ? relBase + "/" + entry.name : entry.name;
            if (entry.isSymbolicLink()) {
                throw new Error("技能目录内包含软链接（" + rel + "），已拒绝写入以免覆盖链接目标。");
            }
            if (entry.isDirectory()) walk(full, rel);
            else if (!entry.isFile()) throw new Error("技能目录内包含不支持的文件类型：" + rel);
        }
    }
    walk(rootDir, "");
}

function resolveSafeChildPath(rootDir, rel) {
    if (typeof rel !== "string" || !rel || /[\\:\0-\x1f]/.test(rel)) {
        throw new Error("不安全的相对文件路径：" + rel);
    }
    const segments = rel.split("/");
    if (segments.some(seg => !seg || seg === "." || seg === "..")) {
        throw new Error("不安全的相对文件路径：" + rel);
    }
    if (process.platform === "win32" && segments.some(seg =>
        /[<>"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(seg))) {
        throw new Error("文件路径不能在 Windows 上安全写入：" + rel);
    }
    const rootAbs = path.resolve(rootDir);
    const destAbs = path.resolve(rootAbs, ...segments);
    const relative = path.relative(rootAbs, destAbs);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("文件路径超出技能根目录范围：" + rel);
    }
    return { parts: segments, destAbs };
}

function writeSnapshotFiles(rootDir, files, expectedOldFiles, createdFiles) {
    const resolvedFiles = files.map(item => ({ item, resolved: resolveSafeChildPath(rootDir, item.rel) }));
    const resolvedOld = expectedOldFiles.map(old => ({ old, resolved: resolveSafeChildPath(rootDir, old.rel) }));
    if (createdFiles) validateSkillLayout(rootDir, files, []);
    assertNoSymlinksForSnapshot(rootDir);
    const nextRels = new Set(files.map(item => item.rel));
    for (const { old, resolved } of resolvedOld) {
        if (!nextRels.has(old.rel)) {
            const stat = fs.lstatSync(resolved.destAbs, { throwIfNoEntry: false });
            if (stat && stat.isFile()) fs.unlinkSync(resolved.destAbs);
        }
    }
    cleanEmptySubdirs(rootDir);

    const rootAbs = path.resolve(rootDir);
    fs.mkdirSync(rootAbs, { recursive: true });
    for (const { item, resolved } of resolvedFiles) {
        let current = rootAbs;
        for (let i = 0; i < resolved.parts.length - 1; i++) {
            current = path.join(current, resolved.parts[i]);
            const ancStat = fs.lstatSync(current, { throwIfNoEntry: false });
            if (ancStat && !ancStat.isDirectory()) {
                if (createdFiles) throw new Error("目标路径已存在内容，已停止：" + current);
                fs.unlinkSync(current);
            }
        }
        const destStat = fs.lstatSync(resolved.destAbs, { throwIfNoEntry: false });
        if (destStat && destStat.isDirectory()) {
            if (createdFiles) throw new Error("目标路径已存在内容，已停止：" + resolved.destAbs);
            fs.rmSync(resolved.destAbs, { recursive: true, force: true });
        }
        fs.mkdirSync(path.dirname(resolved.destAbs), { recursive: true });
        const buf = Buffer.from(item.base64, "base64");
        if (createdFiles) {
            const fd = fs.openSync(resolved.destAbs, "wx");
            createdFiles.push(item.rel);
            try {
                fs.writeFileSync(fd, buf);
            } finally {
                fs.closeSync(fd);
            }
        } else {
            fs.writeFileSync(resolved.destAbs, buf);
        }
        if (typeof item.mode === "number") {
            fs.chmodSync(resolved.destAbs, item.mode);
        }
    }
    cleanEmptySubdirs(rootAbs);
}

function cleanEmptySubdirs(rootDir) {
    if (!fs.existsSync(rootDir)) return;
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const sub = path.join(rootDir, entry.name);
        cleanEmptySubdirs(sub);
        if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
    }
}

function sameFile(left, right) {
    return left?.base64 === right?.base64 &&
        (process.platform === "win32" || left?.mode === right?.mode);
}

function validateSkillLayout(rootDir, files, emptyDirs) {
    const paths = new Map();
    function register(rel, directory) {
        const { parts, destAbs } = resolveSafeChildPath(rootDir, rel);
        const key = process.platform === "darwin" ? destAbs.toLowerCase().normalize("NFC") : canonicalPath(destAbs);
        const other = paths.get(key);
        if (other && (!directory || !other.directory || rel !== other.rel)) {
            throw new Error("技能文件路径冲突，已停止写入：" + other.rel + "、" + rel);
        }
        if (other) return;
        paths.set(key, { rel, directory });
        if (parts.length > 1) register(parts.slice(0, -1).join("/"), true);
    }
    for (const rel of emptyDirs) register(rel, true);
    for (const file of files) register(file.rel, false);
}

function writeSkillChanges(rootDir, before, after, { rollbackLog, keepDirectories = [] } = {}) {
    const kept = new Set(keepDirectories.map(rel => canonicalPath(resolveSafeChildPath(rootDir, rel).destAbs)));
    const oldByPath = new Map(before.map(file => [file.rel, file]));
    const newByPath = new Map(after.map(file => [file.rel, file]));
    function checkCurrent(dest, expected) {
        const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (!stat?.isFile() || !sameFile(expected, { base64: fs.readFileSync(dest).toString("base64"), mode: stat.mode & 0o7777 })) {
            throw new Error("技能文件已发生变化，请刷新后重试：" + dest);
        }
    }

    for (const file of before) {
        if (newByPath.has(file.rel)) continue;
        const { parts, destAbs } = resolveSafeChildPath(rootDir, file.rel);
        checkCurrent(destAbs, file);
        fs.unlinkSync(destAbs);
        rollbackLog?.touched.add(file.rel);
        const parents = parts.slice(0, -1).map((_, index) => path.join(rootDir, ...parts.slice(0, index + 1)));
        removeEmptyDirs(parents.filter(dir => !kept.has(canonicalPath(dir))));
    }
    for (const file of after) {
        const old = oldByPath.get(file.rel);
        if (sameFile(old, file)) continue;
        const { destAbs } = resolveSafeChildPath(rootDir, file.rel);
        const parent = path.dirname(destAbs);
        if (rollbackLog) rollbackLog.createdDirs.push(...collectMissingAncestors(parent));
        fs.mkdirSync(parent, { recursive: true });
        const bytes = Buffer.from(file.base64, "base64");
        if (old) {
            const temp = path.join(parent, ".agents-manager-" + randomUUID() + ".tmp");
            try {
                fs.writeFileSync(temp, bytes, { mode: old.mode, flag: "wx" });
                checkCurrent(destAbs, old);
                fs.renameSync(temp, destAbs);
                rollbackLog?.touched.add(file.rel);
            } finally {
                if (fs.existsSync(temp)) fs.unlinkSync(temp);
            }
        } else {
            const fd = fs.openSync(destAbs, "wx");
            rollbackLog?.touched.add(file.rel);
            try {
                fs.writeFileSync(fd, bytes);
            } finally {
                fs.closeSync(fd);
            }
        }
        if (typeof file.mode === "number") fs.chmodSync(destAbs, file.mode);
    }
}

function restoreSkillChanges(op, touchedPaths) {
    const emptyDirs = [];
    const current = snapshotDirectoryFiles(op.skillDir, emptyDirs);
    const before = new Map(op.beforeFiles.map(file => [file.rel, file]));
    const after = new Map(op.afterFiles.map(file => [file.rel, file]));
    const touched = touchedPaths ?? new Set([...before.keys(), ...after.keys()].filter(rel => !sameFile(before.get(rel), after.get(rel))));
    const restored = current.filter(file => !touched.has(file.rel));
    restored.push(...op.beforeFiles.filter(file => touched.has(file.rel)));
    validateSkillLayout(op.skillDir, restored, emptyDirs);
    writeSkillChanges(op.skillDir, current, restored, { keepDirectories: op.beforeEmptyDirs });
}

function isUpstreamUpdate(op) {
    return op.type === "github-update" || op.type === "clawhub-update";
}

function createSkillsHistory(stateRoot) {
    const lastPath = path.join(stateRoot, "skills-last-operation.json");
    const pendingPath = path.join(stateRoot, "skills-pending-operation.json");
    const readOp = file => {
        const raw = readText(file);
        return raw ? JSON.parse(raw) : null;
    };
    const latest = () => readOp(pendingPath) || readOp(lastPath);

    async function runForward(op, rollbackLog) {
        if (op.type === "edit-skill") {
            if (readText(op.path) !== op.before) {
                throw new Error("文件已发生变化，请刷新后重试：" + op.path);
            }
            rollbackLog.mutated = true;
            replaceText(op.path, op.after);
            return;
        }
        if (op.type === "link-batch") {
            const linkType = linkTypeForPlatform();
            for (const item of op.actions) {
                const info = inspectPath(item.linkPath);
                if (item.kind === "create" && info.kind !== "missing") {
                    throw new Error("目标路径已存在内容，已停止：" + item.linkPath);
                }
                if (item.kind === "remove" && info.kind !== "symlink") {
                    throw new Error("目标不是软链接，已停止删除：" + item.linkPath);
                }
            }
            const createdDirs = [];
            for (const item of op.actions) {
                if (item.kind === "create") {
                    for (const dir of collectMissingAncestors(path.dirname(item.linkPath))) {
                        if (!createdDirs.includes(dir)) createdDirs.push(dir);
                    }
                    fs.mkdirSync(path.dirname(item.linkPath), { recursive: true });
                    fs.symlinkSync(item.targetPath, item.linkPath, linkType);
                    rollbackLog.actions.push(item);
                    rollbackLog.createdDirs = createdDirs.slice();
                } else if (item.kind === "remove") {
                    safeUnlinkSymlink(item.linkPath);
                    rollbackLog.actions.push(item);
                }
            }
            op.createdDirs = createdDirs;
            return;
        }
        if (op.type === "convert-whole-dir") {
            const linkType = linkTypeForPlatform();
            const dirInfo = inspectPath(op.targetDir);
            if (dirInfo.kind !== "symlink" || canonicalPath(dirInfo.resolvedTarget) !== canonicalPath(op.wholeTarget)) {
                throw new Error("目标目录不再是指向源目录的整目录链接：" + op.targetDir);
            }
            rollbackLog.mutated = true;
            safeUnlinkSymlink(op.targetDir);
            fs.mkdirSync(op.targetDir, { recursive: true });
            for (const skill of op.skills) {
                fs.symlinkSync(skill.targetPath, skill.linkPath, linkType);
            }
            return;
        }
        if (isUpstreamUpdate(op) && op.preserveLocalFiles) {
            const emptyDirs = [];
            const current = snapshotDirectoryFiles(op.skillDir, emptyDirs);
            if (current.length !== op.beforeFiles.length ||
                JSON.stringify(emptyDirs) !== JSON.stringify(op.beforeEmptyDirs) ||
                current.some((file, index) => file.rel !== op.beforeFiles[index].rel || !sameFile(file, op.beforeFiles[index]))) {
                throw new Error("技能文件已发生变化，请刷新后重试：" + op.skillDir);
            }
            if (readText(op.sourcesPath) !== op.beforeSourcesText) {
                throw new Error("技能来源记录已发生变化，请刷新后重试。");
            }
            validateSkillLayout(op.skillDir, op.afterFiles, emptyDirs);
            rollbackLog.mutated = true;
            writeSkillChanges(op.skillDir, current, op.afterFiles, { rollbackLog });
            if (readText(op.sourcesPath) !== op.beforeSourcesText) {
                throw new Error("技能来源记录已发生变化，请刷新后重试。");
            }
            replaceText(op.sourcesPath, op.afterSourcesText);
            rollbackLog.wroteSources = true;
            return;
        }
        if (op.type === "github-update" || op.type === "create-skill") {
            assertNoSymlinksForSnapshot(op.skillDir);
            if (op.type === "create-skill") {
                if (op.sourcesPath && readText(op.sourcesPath) !== op.beforeSourcesText) {
                    throw new Error("技能来源记录已发生变化，请刷新后重试。");
                }
                fs.mkdirSync(path.dirname(op.skillDir), { recursive: true });
                fs.mkdirSync(op.skillDir);
            }
            rollbackLog.mutated = true;
            writeSnapshotFiles(op.skillDir, op.afterFiles, op.beforeFiles,
                op.type === "create-skill" ? rollbackLog.createdFiles : undefined);
            if (op.sourcesPath) {
                replaceText(op.sourcesPath, op.afterSourcesText);
                rollbackLog.wroteSources = true;
            }
        }
    }

    async function runRestore(op, forceConfirm) {
        if (op.type === "edit-skill") {
            const current = readText(op.path);
            if (current === op.before) return;
            if (current !== op.after && !forceConfirm) {
                throw new Error("文件在操作后发生变化：" + op.path);
            }
            replaceText(op.path, op.before);
            return;
        }
        if (op.type === "link-batch") {
            const linkType = linkTypeForPlatform();
            for (const item of op.actions.slice().reverse()) {
                const info = inspectPath(item.linkPath);
                if (item.kind === "create") {
                    if (info.kind === "missing") continue;
                    if (info.kind !== "symlink") {
                        throw new Error("目标路径已变为非软链接，无法撤销：" + item.linkPath);
                    }
                    if (!forceConfirm && canonicalPath(info.resolvedTarget) !== canonicalPath(item.targetPath)) {
                        throw new Error("软链接在操作后被改为指向其他目标：" + item.linkPath);
                    }
                    safeUnlinkSymlink(item.linkPath);
                } else if (item.kind === "remove") {
                    if (info.kind === "symlink") {
                        if (canonicalPath(info.resolvedTarget) === canonicalPath(item.targetPath)) continue;
                        if (!forceConfirm) {
                            throw new Error("目标路径已被其他软链接占用：" + item.linkPath);
                        }
                        safeUnlinkSymlink(item.linkPath);
                    } else if (info.kind !== "missing") {
                        throw new Error("目标路径已存在其他内容，无法恢复软链接：" + item.linkPath);
                    }
                    fs.mkdirSync(path.dirname(item.linkPath), { recursive: true });
                    fs.symlinkSync(item.targetPath, item.linkPath, linkType);
                }
            }
            removeEmptyDirs(op.createdDirs || []);
            return;
        }
        if (op.type === "convert-whole-dir") {
            const linkType = linkTypeForPlatform();
            const dirInfo = inspectPath(op.targetDir);
            if (dirInfo.kind === "symlink" && canonicalPath(dirInfo.resolvedTarget) === canonicalPath(op.wholeTarget)) {
                return;
            }
            if (dirInfo.kind === "missing") {
                fs.mkdirSync(path.dirname(op.targetDir), { recursive: true });
                fs.symlinkSync(op.wholeTarget, op.targetDir, linkType);
                return;
            }
            if (dirInfo.kind !== "directory") {
                throw new Error("目标路径不是目录，无法恢复整目录链接：" + op.targetDir);
            }
            const entries = fs.readdirSync(op.targetDir, { withFileTypes: true });
            const expected = new Map(op.skills.map(skill => [
                process.platform === "win32" ? skill.name.toLowerCase() : skill.name,
                skill,
            ]));
            for (const entry of entries) {
                const fullPath = path.join(op.targetDir, entry.name);
                if (!entry.isSymbolicLink()) {
                    throw new Error("目标目录内存在非软链接的文件或目录（" + entry.name + "），已停止撤销以免误删。");
                }
                if (!forceConfirm) {
                    const key = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
                    const recorded = expected.get(key);
                    const info = inspectPath(fullPath);
                    if (!recorded || canonicalPath(info.resolvedTarget) !== canonicalPath(recorded.targetPath)) {
                        throw new Error("目标目录内存在新增或已改向的软链接（" + entry.name + "），请确认后再撤销。");
                    }
                }
            }
            for (const entry of entries) {
                safeUnlinkSymlink(path.join(op.targetDir, entry.name));
            }
            fs.rmdirSync(op.targetDir);
            fs.symlinkSync(op.wholeTarget, op.targetDir, linkType);
            return;
        }
        if (op.type === "create-skill") {
            if (inspectPath(op.skillDir).kind === "directory") {
                assertNoSymlinksForSnapshot(op.skillDir);
                for (const file of op.afterFiles) {
                    const { parts, destAbs } = resolveSafeChildPath(op.skillDir, file.rel);
                    if (inspectPath(destAbs).kind !== "file") continue;
                    fs.unlinkSync(destAbs);
                    const parents = parts.slice(0, -1).map((_, index) =>
                        path.join(op.skillDir, ...parts.slice(0, index + 1)));
                    removeEmptyDirs(parents);
                }
            }
            removeEmptyDirs(op.createdDirs || [op.skillDir]);
            if (op.sourcesPath && readText(op.sourcesPath) !== op.beforeSourcesText) {
                replaceText(op.sourcesPath, op.beforeSourcesText);
            }
            return;
        }
        if (isUpstreamUpdate(op) && op.preserveLocalFiles) {
            const currentSources = readText(op.sourcesPath);
            let restoredSources = op.beforeSourcesText;
            if (op.sourceKey && currentSources !== op.beforeSourcesText && currentSources !== op.afterSourcesText) {
                const original = JSON.parse(op.beforeSourcesText)?.skills?.[op.sourceKey];
                const change = skillSourceChange(path.dirname(op.sourcesPath), op.sourceKey, original);
                restoredSources = change.afterSourcesText ?? currentSources;
            }
            restoreSkillChanges(op);
            if (restoredSources !== currentSources) {
                if (readText(op.sourcesPath) !== currentSources) {
                    throw new Error("技能来源记录已发生变化，请重新发起撤销。");
                }
                replaceText(op.sourcesPath, restoredSources);
            }
            return;
        }
        if (op.type === "github-update") {
            const currentDisk = snapshotDirectoryFiles(op.skillDir);
            writeSnapshotFiles(op.skillDir, op.beforeFiles, currentDisk);
            if (op.beforeSourcesText !== null || fs.existsSync(op.sourcesPath)) {
                replaceText(op.sourcesPath, op.beforeSourcesText);
            }
        }
    }

    function detectExternalEdits(op) {
        if (op.type === "edit-skill") {
            const current = readText(op.path);
            if (current !== op.after && current !== op.before) return [op.path];
        } else if (op.type === "link-batch") {
            const changed = [];
            for (const item of op.actions) {
                const info = inspectPath(item.linkPath);
                if (info.kind === "symlink" && canonicalPath(info.resolvedTarget) !== canonicalPath(item.targetPath)) {
                    changed.push(item.linkPath);
                }
            }
            return changed;
        } else if (op.type === "convert-whole-dir") {
            const changed = [];
            const dirInfo = inspectPath(op.targetDir);
            if (dirInfo.kind === "directory") {
                const expected = new Map(op.skills.map(skill => [
                    process.platform === "win32" ? skill.name.toLowerCase() : skill.name,
                    skill,
                ]));
                for (const entry of fs.readdirSync(op.targetDir, { withFileTypes: true })) {
                    const fullPath = path.join(op.targetDir, entry.name);
                    const key = process.platform === "win32" ? entry.name.toLowerCase() : entry.name;
                    const recorded = expected.get(key);
                    if (!recorded) {
                        changed.push(fullPath);
                        continue;
                    }
                    const info = inspectPath(fullPath);
                    if (info.kind === "symlink" && canonicalPath(info.resolvedTarget) !== canonicalPath(recorded.targetPath)) {
                        changed.push(fullPath);
                    }
                }
            }
            return changed;
        } else if (isUpstreamUpdate(op) || op.type === "create-skill") {
            const normalizeFiles = list => list.map(file => ({
                rel: file.rel,
                base64: file.base64,
                ...(process.platform !== "win32" && typeof file.mode === "number" ? { mode: op.preserveLocalFiles ? file.mode : Boolean(file.mode & 0o111) } : {}),
            }));
            const currentDisk = JSON.stringify(normalizeFiles(snapshotDirectoryFiles(op.skillDir)));
            const expectedAfter = JSON.stringify(normalizeFiles(op.afterFiles));
            const expectedBefore = JSON.stringify(normalizeFiles(op.beforeFiles));
            const currentSources = op.sourcesPath && readText(op.sourcesPath);
            const dirChanged = currentDisk !== expectedAfter && currentDisk !== expectedBefore;
            const sourcesChanged = op.sourcesPath && currentSources !== op.afterSourcesText && currentSources !== op.beforeSourcesText;
            const changed = [];
            if (dirChanged) changed.push(op.skillDir);
            if (sourcesChanged) changed.push(op.sourcesPath);
            return changed;
        }
        return [];
    }

    async function apply(op) {
        if (fs.existsSync(pendingPath)) throw new Error("上次技能操作尚未完成，请先撤销上次操作。");
        replaceText(pendingPath, JSON.stringify(op));
        const rollbackLog = { mutated: false, actions: [], createdDirs: [], createdFiles: [], wroteSources: false, touched: new Set() };
        try {
            await runForward(op, rollbackLog);
            replaceText(pendingPath, JSON.stringify(op));
            fs.renameSync(pendingPath, lastPath);
        } catch (error) {
            try {
                if (op.type === "link-batch") {
                    if (rollbackLog.actions.length || rollbackLog.createdDirs.length) {
                        await runRestore({ ...op, actions: rollbackLog.actions, createdDirs: rollbackLog.createdDirs }, true);
                    }
                } else if (op.type === "create-skill" && rollbackLog.mutated) {
                    await runRestore({
                        ...op,
                        afterFiles: op.afterFiles.filter(file => rollbackLog.createdFiles.includes(file.rel)),
                        sourcesPath: rollbackLog.wroteSources ? op.sourcesPath : null,
                    }, true);
                } else if (op.preserveLocalFiles && rollbackLog.mutated) {
                    removeEmptyDirs(rollbackLog.createdDirs);
                    if (rollbackLog.touched.size) restoreSkillChanges(op, rollbackLog.touched);
                    if (rollbackLog.wroteSources && readText(op.sourcesPath) === op.afterSourcesText) {
                        replaceText(op.sourcesPath, op.beforeSourcesText);
                    }
                } else if (rollbackLog.mutated) {
                    await runRestore(op, true);
                }
                if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
            } catch (recoveryError) {
                throw new Error(error.message + "\n可通过「撤销上次操作」继续恢复。\n" + recoveryError.message);
            }
            throw error;
        }
    }

    function validateBeforeUndo(op) {
        if (op.type === "link-batch") {
            for (const item of op.actions) {
                const info = inspectPath(item.linkPath);
                if (item.kind === "create" && info.kind !== "missing" && info.kind !== "symlink") {
                    throw new Error("目标路径已变为非软链接，无法撤销：" + item.linkPath);
                }
                if (item.kind === "remove" && info.kind !== "symlink" && info.kind !== "missing") {
                    throw new Error("目标路径已存在其他内容，无法恢复软链接：" + item.linkPath);
                }
            }
            return;
        }
        if (op.type === "convert-whole-dir") {
            const dirInfo = inspectPath(op.targetDir);
            if (dirInfo.kind === "missing") return;
            if (dirInfo.kind === "symlink" && canonicalPath(dirInfo.resolvedTarget) === canonicalPath(op.wholeTarget)) {
                return;
            }
            if (dirInfo.kind !== "directory") {
                throw new Error("目标路径不是目录，无法恢复整目录链接：" + op.targetDir);
            }
            for (const entry of fs.readdirSync(op.targetDir, { withFileTypes: true })) {
                if (!entry.isSymbolicLink()) {
                    throw new Error("目标目录内存在非软链接的文件或目录（" + entry.name + "），已停止撤销以免误删。");
                }
            }
            return;
        }
        if (isUpstreamUpdate(op) || op.type === "create-skill") {
            assertNoSymlinksForSnapshot(op.skillDir);
        }
    }

    async function undo(confirmChanges) {
        const interrupted = fs.existsSync(pendingPath);
        const file = interrupted ? pendingPath : lastPath;
        const op = readOp(file);
        if (!op) return false;

        validateBeforeUndo(op);
        let forceConfirm = false;
        const changed = detectExternalEdits(op);
        if (changed.length) {
            const snapshot = () => {
                const emptyDirs = [];
                const files = snapshotDirectoryFiles(op.skillDir, emptyDirs);
                return JSON.stringify({ files, emptyDirs, sources: readText(op.sourcesPath) });
            };
            const beforeConfirm = op.preserveLocalFiles ? snapshot() : null;
            if (!await confirmChanges(changed)) return false;
            if (op.preserveLocalFiles && snapshot() !== beforeConfirm) {
                throw new Error("等待确认时技能文件或来源记录再次发生变化，请重新发起撤销。");
            }
            forceConfirm = true;
        }
        if (!interrupted) {
            fs.renameSync(lastPath, pendingPath);
        }

        await runRestore(op, forceConfirm);
        if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
        return true;
    }

    return { latest, apply, undo };
}

async function createSkill(history, skill, files, sources = {}) {
    validateSkillLayout(skill.dir, files, []);
    await history.apply({
        type: "create-skill",
        label: "新建技能：" + skill.name,
        skillDir: skill.dir,
        createdDirs: collectMissingAncestors(skill.dir),
        beforeFiles: [],
        afterFiles: files,
        ...sources,
    });
    return skill;
}

async function saveSelfSkillEdit(history, skill, beforeText, afterText) {
    if (beforeText === afterText) return false;
    await history.apply({
        type: "edit-skill",
        label: "编辑 " + skill.name,
        path: skill.skillMdPath,
        before: beforeText,
        after: afterText,
    });
    return true;
}

async function distributeSingleSkill(history, scope, skill, harness) {
    const linkPath = path.join(harness.targetDir, skill.name);
    await history.apply({
        type: "link-batch",
        label: "分发 " + skill.name + " → " + harness.name,
        actions: [{ kind: "create", linkPath, targetPath: skill.dir }],
        createdDirs: [],
    });
}

async function unlinkSingleSkill(history, skill, harness) {
    const linkPath = path.join(harness.targetDir, skill.name);
    const info = inspectPath(linkPath);
    if (info.kind !== "symlink") {
        throw new Error("目标不是软链接，无法取消：" + linkPath);
    }
    await history.apply({
        type: "link-batch",
        label: "取消链接 " + skill.name + "（" + harness.name + "）",
        actions: [{ kind: "remove", linkPath, targetPath: info.resolvedTarget || skill.dir }],
        createdDirs: [],
    });
}

async function cleanBrokenLink(history, brokenItem, harnessName) {
    const info = inspectPath(brokenItem.linkPath);
    if (info.kind !== "symlink") {
        throw new Error("目标不是软链接，无法清理：" + brokenItem.linkPath);
    }
    await history.apply({
        type: "link-batch",
        label: "清理失效链接 " + brokenItem.name + "（" + harnessName + "）",
        actions: [{ kind: "remove", linkPath: brokenItem.linkPath, targetPath: info.resolvedTarget || info.rawTarget }],
        createdDirs: [],
    });
}

async function convertWholeDirToPerSkill(history, scope, harnessState) {
    const skills = scope.skills.map(skill => ({
        name: skill.name,
        linkPath: path.join(harnessState.targetDir, skill.name),
        targetPath: skill.dir,
    }));
    await history.apply({
        type: "convert-whole-dir",
        label: harnessState.name + " 转为逐个链接（" + skills.length + " 个技能）",
        targetDir: harnessState.targetDir,
        wholeTarget: scope.sourceRoot,
        skills,
    });
}

async function distributeAllSkills(history, scopes) {
    const planned = new Map();
    const conflicted = new Set();
    let skippedWholeDir = 0;
    let skippedConflicts = 0;

    for (const scope of scopes) {
        const harnessStates = inspectScopeHarnesses(scope);
        for (const hState of harnessStates) {
            if (hState.status === "whole-dir-linked") {
                skippedWholeDir += 1;
                continue;
            }
            if (hState.status !== "ready") {
                skippedConflicts += 1;
                continue;
            }
            for (const skill of scope.skills) {
                const sState = hState.skills[skill.name];
                if (sState.status === "unlinked") {
                    const linkKey = canonicalPath(sState.linkPath);
                    if (conflicted.has(linkKey)) {
                        skippedConflicts += 1;
                        continue;
                    }
                    const existing = planned.get(linkKey);
                    if (existing) {
                        if (canonicalPath(existing.targetPath) !== canonicalPath(skill.dir)) {
                            planned.delete(linkKey);
                            conflicted.add(linkKey);
                            skippedConflicts += 1;
                        }
                        continue;
                    }
                    planned.set(linkKey, { kind: "create", linkPath: sState.linkPath, targetPath: skill.dir });
                } else if (sState.status === "conflict" || sState.status === "broken") {
                    skippedConflicts += 1;
                }
            }
        }
    }

    const actions = Array.from(planned.values());
    if (actions.length) {
        await history.apply({
            type: "link-batch",
            label: "一键分发技能（" + actions.length + " 个链接）",
            actions,
            createdDirs: [],
        });
    }

    return { createdCount: actions.length, skippedWholeDir, skippedConflicts };
}

module.exports = {
    linkTypeForPlatform,
    normalizeReadlinkTarget,
    inspectPath,
    safeUnlinkSymlink,
    inspectScopeHarnesses,
    snapshotDirectoryFiles,
    createSkillsHistory,
    createSkill,
    saveSelfSkillEdit,
    distributeSingleSkill,
    unlinkSingleSkill,
    cleanBrokenLink,
    convertWholeDirToPerSkill,
    distributeAllSkills,
};
