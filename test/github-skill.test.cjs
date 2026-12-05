const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { importGitHubSkill, parseGitHubUrl, updateGitHubSkill } = require("../src/skills/github");
const { createSkillsHistory } = require("../src/skills/links");
const { readSkillSources } = require("../src/skills/model");

const sourceUrl = "https://github.com/example/repo/tree/main/skills/demo";
const sourceKey = "user/demo";
const oldCommit = "a".repeat(40);
const newCommit = "b".repeat(40);
const thirdCommit = "c".repeat(40);
const skillMd = "---\nname: demo\ndescription: 示例技能\n---\n";

function fixture(t, revisions, truncated = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agents-github-skill-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const state = path.join(root, "sync");
    const scope = { kind: "user", sourceRoot: path.join(root, ".agents", "skills") };
    const dir = path.join(scope.sourceRoot, "demo");
    const history = createSkillsHistory(state);
    const sourceFile = path.join(state, "skills-sources.json");
    const requests = [];
    const source = () => readSkillSources(state).skills[sourceKey];
    let latestCommit = oldCommit;
    const checks = { async fetchLatest() { return { parsed: parseGitHubUrl(sourceUrl), latestCommit }; } };
    const reply = tree => ({ ok: true, json: async () => ({ tree }) });
    const blob = name => ({ type: "blob", path: name, mode: "100644" });

    t.mock.method(global, "fetch", async url => {
        requests.push(url);
        const request = new URL(url);
        const ref = request.pathname.split("/").at(-1);
        if (request.hostname === "raw.githubusercontent.com") {
            const parts = request.pathname.split("/");
            const commit = parts[3];
            const file = parts.slice(4).map(decodeURIComponent).join("/");
            assert.ok(Object.hasOwn(revisions[commit], file), url);
            return { ok: true, arrayBuffer: async () => Buffer.from(revisions[commit][file]) };
        }
        assert.equal(request.hostname, "api.github.com");
        if (truncated) {
            if (ref === oldCommit && request.search) return { ok: true, json: async () => ({ tree: [], truncated: true }) };
            if (ref === oldCommit) return reply([blob("LICENSE"), { type: "tree", path: "skills", sha: "skills-tree" }]);
            if (ref === "skills-tree") return reply([{ type: "tree", path: "demo", sha: "demo-tree" }]);
            if (ref === "demo-tree") return reply([blob("SKILL.md"), blob("LICENSE"), {
                type: "tree", path: "scripts", sha: "scripts-tree",
            }, { type: "tree", path: ".claude-plugin", sha: "discard-tree" }]);
            if (ref === "scripts-tree") return reply([blob("run.sh")]);
            assert.fail(url);
        }
        if (!revisions[ref]) return { ok: false, status: 404, text: async () => "" };
        return reply(Object.keys(revisions[ref]).map(blob));
    });
    const write = (rel, text) => {
        const file = path.join(dir, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        if (process.platform !== "win32") fs.chmodSync(file, 0o644);
    };
    return {
        dir, history, state, source, sourceFile, requests, write,
        read: rel => fs.readFileSync(path.join(dir, rel), "utf8"),
        import: () => importGitHubSkill(history, state, scope, sourceUrl, checks),
        update(commit, apply = history.apply) {
            latestCommit = commit;
            return updateGitHubSkill({ apply }, state, { dir, sourceKey, source: source(), name: "demo" }, checks);
        },
        pending: () => fs.existsSync(path.join(state, "skills-pending-operation.json")),
    };
}

function inDirectory(files) {
    return Object.fromEntries(Object.entries(files).map(([rel, text]) => ["skills/demo/" + rel, text]));
}

test("GitHub 导入仅复制选定目录，排除包装与元数据，保留被步骤和脚本引用的文档", async t => {
    const files = {
        ...inDirectory({
            "SKILL.md": skillMd + "参见 [操作说明](references/README.md#setup)。",
            LICENSE: "技能目录的许可证",
            "README.md": "仓库介绍",
            "CHANGELOG.md": "不需要的变更日志",
            "references/README.md": "运行前请阅读 [版本变更](CHANGELOG.md)。",
            "references/CHANGELOG.md": "操作依赖的变更日志",
            "scripts/run.sh": 'cat "../references/VERSION"',
            "references/VERSION": "脚本依赖的版本",
            VERSION: "根目录版本",
            ".git/config": "Git 元数据",
            ".github/workflows/ci.yml": "GitHub 工作流",
            ".gitignore": "Git 配置",
            "scripts/node_modules/pkg/index.js": "依赖目录",
            ".claude-plugin/plugin.json": "Claude 插件",
            ".codex-plugin/plugin.json": "Codex 插件",
            "nested/.cursor-plugin/plugin.json": "Cursor 插件",
            ".agent-plugin/plugin.json": "Agent 插件",
            "plugin.json": "插件清单",
            "hooks/hooks.json": "插件钩子",
            "agents/openai.yaml": "Codex 界面元数据",
            "nested/agents/openai.yml": "内嵌示例的界面元数据",
            ".cursor/rules/rule.mdc": "Cursor 规则",
            ".claude/settings.local.json": "Claude 配置",
            ".codex/config.toml": "Codex 配置",
            "agents/guide.md": "公共资源",
            "assets/plugin.json": "普通配置资源",
        }),
        LICENSE: "仓库根目录许可证",
        "skills/demo-other/SKILL.md": "相近目录名",
    };
    const f = fixture(t, { [oldCommit]: files });
    await f.import();
    assert.deepEqual(Object.keys(f.source().baseline).sort(), [
        "LICENSE", "SKILL.md", "agents/guide.md", "assets/plugin.json",
        "references/CHANGELOG.md", "references/README.md", "references/VERSION", "scripts/run.sh",
    ]);
    assert.equal(f.read("LICENSE"), "技能目录的许可证");
    assert.ok(f.requests.filter(url => url.includes("raw.githubusercontent.com")).every(url => url.includes("/skills/demo/")));
    assert.ok(f.requests.every(url => !url.endsWith("/skills/demo/.claude-plugin/plugin.json")));
    assert.equal(await f.history.undo(() => assert.fail("导入撤销无需确认")), true);
    assert.equal(fs.existsSync(f.dir), false);
    assert.equal(f.source(), undefined);
});

test("GitHub 递归目录列表截断时只进入选定子树，不请求仓库根目录许可证", async t => {
    const f = fixture(t, { [oldCommit]: inDirectory({
        "SKILL.md": skillMd, LICENSE: "子目录许可证", "scripts/run.sh": "echo ok",
    }) }, true);
    await f.import();
    assert.equal(f.read("LICENSE"), "子目录许可证");
    assert.equal(f.read("scripts/run.sh"), "echo ok");
    assert.equal(f.requests.filter(url => url.endsWith("/LICENSE")).length, 1);
    assert.ok(f.requests.every(url => !url.includes("discard-tree")));
});

test("GitHub 更新恢复上游文件并清理上游已删除文件，撤销恢复更新前的本地状态", async t => {
    const shared = { "SKILL.md": skillMd, "scripts/custom.sh": "上游脚本", "optional.txt": "上游资源" };
    const f = fixture(t, {
        [oldCommit]: inDirectory({ ...shared, "gone.txt": "上游将删除", "replace.txt": "旧版" }),
        [newCommit]: inDirectory({ ...shared, "replace.txt": "新版", "added.txt": "新版新增", "empty/added.txt": "写入原空目录", ".codex-plugin/plugin.json": "{}" }),
    });
    await f.import();
    f.write("scripts/custom.sh", "本地定制");
    f.write("local.txt", "本地新增");
    f.write("LICENSE", "本地留下的许可证");
    fs.unlinkSync(path.join(f.dir, "optional.txt"));
    fs.mkdirSync(path.join(f.dir, "empty"));
    f.requests.length = 0;

    await f.update(newCommit);
    assert.equal(f.source().commit, newCommit);
    assert.equal(f.read("scripts/custom.sh"), "上游脚本");
    assert.equal(f.read("local.txt"), "本地新增");
    assert.equal(f.read("LICENSE"), "本地留下的许可证");
    assert.equal(f.read("replace.txt"), "新版");
    assert.equal(f.read("added.txt"), "新版新增");
    assert.equal(f.read("optional.txt"), "上游资源");
    for (const rel of ["gone.txt", ".codex-plugin"]) {
        assert.equal(fs.existsSync(path.join(f.dir, rel)), false, rel);
    }
    assert.ok(fs.statSync(path.join(f.dir, "empty")).isDirectory());
    assert.ok(f.requests.every(url => !url.includes(oldCommit)));

    f.write("after.txt", "更新后新增");
    const sources = JSON.parse(fs.readFileSync(f.sourceFile, "utf8"));
    sources.skills["user/other"] = { kind: "github", url: "https://github.com/example/other" };
    fs.writeFileSync(f.sourceFile, JSON.stringify(sources));
    assert.equal(await f.history.undo(async () => true), true);
    assert.equal(f.source().commit, oldCommit);
    assert.equal(f.read("scripts/custom.sh"), "本地定制");
    assert.equal(f.read("gone.txt"), "上游将删除");
    assert.equal(f.read("replace.txt"), "旧版");
    assert.equal(f.read("after.txt"), "更新后新增");
    assert.deepEqual(fs.readdirSync(path.join(f.dir, "empty")), []);
    assert.deepEqual(readSkillSources(f.state).skills["user/other"], sources.skills["user/other"]);
    assert.equal(fs.existsSync(path.join(f.dir, "added.txt")), false);
    assert.equal(fs.existsSync(path.join(f.dir, "optional.txt")), false);
});

test("双边修改时直接采用上游文件，目录占用仍停止写入", async t => {
    const f = fixture(t, {
        [oldCommit]: inDirectory({ "SKILL.md": skillMd, "edited.txt": "上游原文", "removed.txt": "上游原文" }),
        [newCommit]: inDirectory({ "SKILL.md": skillMd + "新版", "edited.txt": "上游新版", "extra.txt": "上游新增" }),
        [thirdCommit]: inDirectory({ "SKILL.md": skillMd, "edited.txt": "上游原文", "removed.txt": "上游原文", "empty": "上游文件" }),
    });
    await f.import();
    f.write("SKILL.md", skillMd + "本地修改");
    f.write("edited.txt", "本地修改");
    f.write("removed.txt", "本地留用");
    f.write("extra.txt", "本地新增");
    const before = fs.readFileSync(f.sourceFile, "utf8");
    const history = f.history.latest();
    fs.mkdirSync(path.join(f.dir, "empty"));
    await assert.rejects(f.update(thirdCommit), /路径冲突.*empty/);
    assert.ok(fs.statSync(path.join(f.dir, "empty")).isDirectory());
    assert.equal(f.read("SKILL.md"), skillMd + "本地修改");
    assert.equal(fs.readFileSync(f.sourceFile, "utf8"), before);
    assert.deepEqual(f.history.latest(), history);
    assert.equal(f.pending(), false);

    await f.update(newCommit);
    assert.equal(f.read("SKILL.md"), skillMd + "新版");
    assert.equal(f.read("edited.txt"), "上游新版");
    assert.equal(fs.existsSync(path.join(f.dir, "removed.txt")), false);
    assert.equal(f.read("extra.txt"), "上游新增");
    assert.equal(f.source().commit, newCommit);
    assert.equal(await f.history.undo(() => assert.fail("回退更新前的本地文件无需确认")), true);
    assert.equal(f.read("SKILL.md"), skillMd + "本地修改");
    assert.equal(f.read("removed.txt"), "本地留用");
    assert.equal(f.read("extra.txt"), "本地新增");
});

test("旧提交无法读取或未登记时仍可下载新版，保留来源未知的文件", async t => {
    const f = fixture(t, { [newCommit]: inDirectory({ "SKILL.md": skillMd + "新版" }) });
    f.write("SKILL.md", skillMd + "本地修改");
    f.write("local.txt", "来源未知的文件");
    fs.mkdirSync(f.state);
    for (const commit of [thirdCommit, ""]) {
        fs.writeFileSync(f.sourceFile, JSON.stringify({ skills: { [sourceKey]: { kind: "github", url: sourceUrl, commit } } }));
        await f.update(newCommit);
        assert.equal(f.read("SKILL.md"), skillMd + "新版");
        assert.equal(f.read("local.txt"), "来源未知的文件");
        assert.equal(f.source().commit, newCommit);
        assert.equal(await f.history.undo(() => assert.fail("撤销无需确认")), true);
        assert.equal(f.read("SKILL.md"), skillMd + "本地修改");
    }
});

test("GitHub 更新和撤销前文件与来源发生并发变化时停止", async t => {
    const f = fixture(t, {
        [oldCommit]: inDirectory({ "SKILL.md": skillMd }),
        [newCommit]: inDirectory({ "SKILL.md": skillMd + "新版" }),
    });
    await f.import();
    const stored = f.source();
    const setSource = source => fs.writeFileSync(f.sourceFile, JSON.stringify({ skills: { [sourceKey]: source } }));
    await assert.rejects(f.update(newCommit, op => {
        f.write("SKILL.md", skillMd + "并发修改");
        return f.history.apply(op);
    }), /技能文件已发生变化/);
    assert.equal(f.read("SKILL.md"), skillMd + "并发修改");

    f.write("SKILL.md", skillMd);
    await assert.rejects(f.update(newCommit, op => {
        setSource({ ...stored, commit: thirdCommit });
        return f.history.apply(op);
    }), /技能来源记录已发生变化/);
    assert.equal(f.read("SKILL.md"), skillMd);
    assert.equal(f.source().commit, thirdCommit);
    assert.equal(f.pending(), false);
    assert.equal(f.history.latest().type, "create-skill");

    setSource(stored);
    await f.update(newCommit);
    f.write("SKILL.md", skillMd + "撤销前修改");
    await assert.rejects(f.history.undo(async () => {
        f.write("SKILL.md", skillMd + "确认期间修改");
        return true;
    }), /等待确认时技能文件或来源记录再次发生变化/);
    assert.equal(f.read("SKILL.md"), skillMd + "确认期间修改");
    assert.equal(f.source().commit, newCommit);
    assert.equal(f.pending(), false);
});

test("已有技能用旧提交核对过滤迁移，保留本地来源不明的许可证及脚本文档依赖", async t => {
    const legacy = {
        "SKILL.md": skillMd,
        ".codex-plugin/plugin.json": "{}",
        "README.md": "旧版说明",
        "CHANGELOG.md": "旧变更记录",
    };
    const f = fixture(t, {
        [oldCommit]: inDirectory(legacy),
        [newCommit]: { LICENSE: "仓库根目录许可证", ...inDirectory({ ...legacy, "SKILL.md": skillMd + "新版" }) },
    });
    for (const [rel, text] of Object.entries(legacy)) f.write(rel, text);
    f.write("LICENSE", "原有本地文件");
    f.write("local.sh", 'cat "README.md"');
    fs.mkdirSync(f.state);
    fs.writeFileSync(f.sourceFile, JSON.stringify({ skills: {
        [sourceKey]: { kind: "github", url: sourceUrl, commit: oldCommit },
    } }));

    await f.update(newCommit);
    assert.equal(f.read("README.md"), "旧版说明");
    assert.equal(f.read("LICENSE"), "原有本地文件");
    assert.equal(fs.existsSync(path.join(f.dir, "CHANGELOG.md")), false);
    assert.equal(fs.existsSync(path.join(f.dir, ".codex-plugin")), false);
    assert.deepEqual(Object.keys(f.source().baseline), ["SKILL.md"]);
    assert.ok(f.requests.every(url => !url.endsWith("/" + newCommit + "/LICENSE")));
    assert.ok(f.requests.some(url => url.includes("/git/trees/" + oldCommit)));
    assert.ok(f.requests.every(url => !url.includes("raw.githubusercontent.com/example/repo/" + oldCommit)));
});

test("更新部分写入后遇到外部同名文件时，只回退插件已写入的文件", async t => {
    const f = fixture(t, {
        [oldCommit]: inDirectory({ "SKILL.md": skillMd, "gone.txt": "旧版即将删除" }),
        [newCommit]: inDirectory({ "SKILL.md": skillMd + "新版", "z-conflict.txt": "上游新增" }),
    });
    await f.import();
    const conflictPath = path.join(f.dir, "z-conflict.txt");
    const originalOpen = fs.openSync;
    t.mock.method(fs, "openSync", (file, flags, ...args) => {
        if (file === conflictPath && flags === "wx") {
            const fd = originalOpen(file, "wx");
            try {
                fs.writeFileSync(fd, "写入期间外部新增");
            } finally {
                fs.closeSync(fd);
            }
        }
        return originalOpen(file, flags, ...args);
    });
    await assert.rejects(f.update(newCommit), { code: "EEXIST" });
    assert.equal(f.read("SKILL.md"), skillMd);
    assert.equal(f.read("gone.txt"), "旧版即将删除");
    assert.equal(f.read("z-conflict.txt"), "写入期间外部新增");
    assert.equal(f.source().commit, oldCommit);
    assert.equal(f.history.latest().type, "create-skill");
    assert.equal(f.pending(), false);
});

test("导入和更新保留脚本版本模块及行内命令引用的文档", async t => {
    const shared = {
        "SKILL.md": skillMd + '运行 `cat references/README.md`，再运行 `cat "with spaces/CHANGELOG.md"`。\n也可使用 "cat references/VERSION.md"。',
        "references/README.md": "行内命令使用的说明",
        "with spaces/CHANGELOG.md": "行内命令使用的变更记录",
        "references/VERSION.md": "引号中的命令使用的版本说明",
        "scripts/run.py": "from version import VERSION\nprint(VERSION)\n",
        "README.zh-CN.md": "未引用的通用说明",
    };
    const f = fixture(t, {
        [oldCommit]: inDirectory({ ...shared, "scripts/version.py": "VERSION = 1\n" }),
        [newCommit]: inDirectory({ ...shared, "scripts/version.py": "VERSION = 2\n" }),
    });
    await f.import();
    assert.equal(f.read("scripts/version.py"), "VERSION = 1\n");
    assert.equal(f.read("references/README.md"), shared["references/README.md"]);
    assert.equal(f.read("with spaces/CHANGELOG.md"), shared["with spaces/CHANGELOG.md"]);
    assert.equal(f.read("references/VERSION.md"), shared["references/VERSION.md"]);
    assert.equal(fs.existsSync(path.join(f.dir, "README.zh-CN.md")), false);

    await f.update(newCommit);
    assert.equal(f.read("scripts/version.py"), "VERSION = 2\n");
    assert.equal(f.read("references/README.md"), shared["references/README.md"]);
});
