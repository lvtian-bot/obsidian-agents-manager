const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createClawHubUpdateChecks, importClawHubSkill } = require("../src/skills/clawhub");
const { createSkillsHistory } = require("../src/skills/links");
const { readSkillSources } = require("../src/skills/model");

test("ClawHub 的 GitHub 来源从指定提交和子目录下载，来源仍登记为 ClawHub", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agents-clawhub-source-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const state = path.join(root, "sync");
    const scope = { kind: "user", sourceRoot: path.join(root, ".agents", "skills") };
    const source = "https://clawhub.ai/publisher/skills/demo";
    const sha = "a".repeat(40);
    const markdown = "---\nname: demo\ndescription: 示例技能\n---\n";
    t.mock.method(global, "fetch", async url => {
        if (url === "https://clawhub.ai/api/v1/skills/demo?ownerHandle=publisher") {
            return Response.json({ owner: { handle: "publisher" }, latestVersion: null });
        }
        if (url === "https://clawhub.ai/api/v1/download?ownerHandle=publisher&slug=demo") {
            return Response.json({ sourceRef: "public-github", repo: "owner/monorepo", commit: sha, path: "skills/demo" });
        }
        if (url === `https://api.github.com/repos/owner/monorepo/git/trees/${sha}?recursive=1`) {
            return Response.json({ tree: [
                { type: "blob", mode: "100644", path: "skills/demo/SKILL.md" },
                { type: "blob", mode: "100644", path: "SKILL.md" },
            ] });
        }
        assert.equal(url, `https://raw.githubusercontent.com/owner/monorepo/${sha}/skills/demo/SKILL.md`);
        return new Response(markdown);
    });
    const storage = new Map();
    const checks = createClawHubUpdateChecks({
        loadLocalStorage: key => storage.get(key), saveLocalStorage: (key, value) => storage.set(key, value),
    });
    const history = createSkillsHistory(state);
    const skill = await importClawHubSkill(history, state, scope, source, checks);
    assert.equal(fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8"), markdown);
    const recorded = readSkillSources(state).skills[skill.sourceKey];
    assert.equal(recorded.kind, "clawhub");
    assert.equal(recorded.url, source);
    assert.equal(recorded.version, sha);
    assert.equal(checks.status(recorded).status, "up-to-date");
    assert.equal(await history.undo(() => assert.fail("撤销导入无需确认")), true);
    assert.equal(fs.existsSync(skill.dir), false);
});
