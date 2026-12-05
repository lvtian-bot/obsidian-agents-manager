import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [mode, baseSha, notesPath] = process.argv.slice(2);
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const singleDigitVersion = /^\d\.\d\.\d$/;

function nextVersion(version) {
    if (!singleDigitVersion.test(version) || version === "9.9.9") {
        throw new Error("无法从主分支版本推算下一个版本：" + version);
    }
    return String(Number(version.replaceAll(".", "")) + 1).padStart(3, "0").split("").join(".");
}

function releaseNotes(version) {
    const lines = readFileSync("docs/TODO-ARCHIVE.md", "utf8").split(/\r?\n/);
    const indices = lines.flatMap((line, index) => line.trim() === "## " + version ? [index] : []);
    if (indices.length !== 1) throw new Error("发布归档必须有唯一的 " + version + " 小节。");
    const start = indices[0] + 1;
    const end = lines.findIndex((line, index) => index >= start && /^##\s/.test(line));
    const notes = lines.slice(start, end < 0 ? undefined : end).map(line =>
        line.startsWith("- [x] ") ? "- " + line.slice(6).replace(/\s*\[[^\]]+\]\([^)]+\)\s*$/, "") : line
    ).join("\n").trim();
    if (!notes.split("\n").some(line => line.trim() && !line.trimStart().startsWith("#"))) {
        throw new Error("发布归档缺少 " + version + " 的正文。");
    }
    return notes + "\n";
}

function verify() {
    if (!["pr", "push"].includes(mode) || !/^[a-f0-9]{40}$/.test(baseSha || "")) {
        throw new Error("用法：node scripts/release-version.mjs <pr|push> <主分支提交 SHA> [发布说明输出路径]");
    }
    const manifest = readJson("manifest.json");
    const base = JSON.parse(execFileSync("git", ["show", baseSha + ":manifest.json"], { encoding: "utf8" }));
    if (mode === "push" && manifest.version === base.version) return;

    const expected = nextVersion(base.version);
    if (manifest.version !== expected) {
        throw new Error("主分支版本为 " + base.version + "，本次发布应使用 " + expected + "。");
    }
    const lock = readJson("package-lock.json");
    if ([readJson("package.json").version, lock.version, lock.packages?.[""]?.version].some(version => version !== expected)) {
        throw new Error("manifest.json、package.json 和锁文件的版本必须一致。");
    }
    if (existsSync("versions.json") && readJson("versions.json")[expected] !== manifest.minAppVersion) {
        throw new Error("versions.json 必须登记本版本与最低 Obsidian 版本的对应关系。");
    }

    const notes = releaseNotes(expected);
    if (notesPath) writeFileSync(notesPath, notes);
    process.stdout.write(expected + "\n");
}

verify();
