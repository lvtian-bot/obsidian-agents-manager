const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const { crc32 } = require("node:zlib");

const bundle = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

function fixtureModelSecrets(endpoint) {
    const id = "agents-manager-custom-" + createHash("sha256").update(new URL(endpoint).href).digest("hex");
    return new Map([[id, "test-key"]]);
}

function legacySkillResponse(url, directory, files) {
    const commit = "1".repeat(40);
    if (url.includes("/git/trees/" + commit + "?")) {
        return { ok: true, json: async () => ({
            tree: Object.keys(files).map(rel => ({ type: "blob", path: directory + "/" + rel, mode: "100644" })),
        }) };
    }
    const rel = url.split("/" + commit + "/" + directory + "/")[1];
    if (Object.hasOwn(files, rel)) {
        return { ok: true, arrayBuffer: async () => Buffer.from(files[rel]) };
    }
    return null;
}

function storedZip(files) {
    const entries = [];
    const central = [];
    let offset = 0;
    for (const [file, text] of Object.entries(files)) {
        const name = Buffer.from(file);
        const bytes = Buffer.from(text);
        const checksum = crc32(bytes);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(bytes.length, 18);
        local.writeUInt32LE(bytes.length, 22);
        local.writeUInt16LE(name.length, 26);
        const index = Buffer.alloc(46);
        index.writeUInt32LE(0x02014b50, 0);
        index.writeUInt32LE(checksum, 16);
        index.writeUInt32LE(bytes.length, 20);
        index.writeUInt32LE(bytes.length, 24);
        index.writeUInt16LE(name.length, 28);
        index.writeUInt32LE(offset, 42);
        entries.push(local, name, bytes);
        central.push(index, name);
        offset += local.length + name.length + bytes.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length / 2, 8);
    end.writeUInt16LE(central.length / 2, 10);
    end.writeUInt32LE(central.reduce((size, bytes) => size + bytes.length, 0), 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...entries, ...central, end]);
}

class Element {
    constructor(tag) {
        this.tag = tag;
        this.children = [];
        this.style = {};
        this.textContent = "";
    }

    appendChild(child) {
        this.children.push(child);
        child.parent = this;
    }

    prepend(child) {
        this.children.unshift(child);
        child.parent = this;
    }

    remove() {
        if (!this.parent) return;
        const siblings = this.parent.children;
        siblings.splice(siblings.indexOf(this), 1);
        this.parent = null;
    }

    get parentElement() { return this.parent ?? null; }

    addEventListener() {}
    setAttribute(key, value) { (this.attributes ??= {})[key] = value; }
    getAttribute(key) { return this.attributes?.[key]; }
    removeAttribute(key) { delete this.attributes?.[key]; }
    focus() { this.focused = true; }
    getBoundingClientRect() { return { left: 0, bottom: 0 }; }
    closest(tag) { return this.tag === tag ? this : this.parent?.closest(tag); }
    empty() { this.children = []; }
    createEl(tag, { text, attr } = {}) {
        const child = new Element(tag);
        child.textContent = text || "";
        child.attributes = attr || {};
        this.appendChild(child);
        return child;
    }
    createDiv(options) { return this.createEl("div", options); }
    set defaultValue(value) { this.initial = this.value = value; }
    get defaultValue() { return this.initial; }
}

function findElements(element, predicate) {
    const children = element.children.flatMap((child) => findElements(child, predicate));
    return predicate(element) ? [element, ...children] : children;
}

async function loadPlugin(app, options = {}) {
    const localStorage = options.localStorage || new Map();
    const secrets = options.secrets || new Map();
    app.secretStorage = {
        getSecret: id => secrets.get(id) ?? null,
        setSecret: (id, value) => secrets.set(id, value),
    };
    app.loadLocalStorage = key => localStorage.get(key) ?? null;
    app.saveLocalStorage = (key, value) => value ? localStorage.set(key, value) : localStorage.delete(key);
    const commands = [];
    const ribbonActions = [];
    const views = {};
    const leaves = [];
    const body = new Element("body");
    const document = {
        body,
        createElement: (tag) => new Element(tag),
        addEventListener() {},
        removeEventListener() {},
    };

    class Modal {
        constructor() {
            this.modalEl = new Element("div");
            this.contentEl = new Element("div");
            this.titleEl = new Element("h2");
            this.modalEl.appendChild(this.titleEl);
            this.modalEl.appendChild(this.contentEl);
        }
        setTitle(value) { this.titleEl.textContent = value; }
        open() { body.appendChild(this.modalEl); }
        close() { this.modalEl.remove(); this.onClose?.(); }
    }
    class ItemView {
        constructor(leaf) {
            this.leaf = leaf;
            this.contentEl = new Element("div");
        }
        setState() {}
        getState() { return {}; }
    }
    class Plugin {
        async loadData() { return options.settings || {}; }
        async saveData(settings) { return options.save(settings); }
        registerView(type, factory) { views[type] = factory; }
        addSettingTab(tab) { this.settingTab = tab; }
        addRibbonIcon(icon, title, callback) { ribbonActions.push({ icon, title, callback }); }
        addCommand(command) {
            commands.push(command);
        }
    }

    class Notice {
        constructor(message) {
            if (options.notices) options.notices.push(message);
            else assert.fail(message);
        }
    }

    class ToggleComponent {
        constructor(parent) {
            this.toggleEl = parent.createEl("label");
            this.value = false;
            this.toggleEl.onclick = () => {
                if (!this.toggleEl.disabled) return this.change(!this.value);
            };
        }
        change(value) {
            if (this.value === value) return;
            this.value = value;
            return this.callback?.(value);
        }
        setValue(value) { this.change(value); return this; }
        setDisabled(disabled) { this.toggleEl.disabled = disabled; return this; }
        onChange(callback) { this.callback = callback; return this; }
    }

    class Setting {
        constructor(parent) { this.controlEl = parent.createDiv(); }
        setName(label) { this.controlEl.textContent = label; return this; }
        setDesc() { return this; }
        addButton(build) {
            const element = this.controlEl.createEl("button");
            build({
                buttonEl: element,
                setButtonText(label) { element.textContent = label; return this; },
                setCta() { return this; },
                setDisabled(disabled) { element.disabled = disabled; },
                onClick(action) { element.onclick = action; },
            });
        }
    }

    class MockLeaf {
        constructor() {
            this.type = null;
            this.view = null;
            this.containerEl = new Element("div");
        }
        async setViewState(viewState) {
            if (this.view?.onClose) await this.view.onClose();
            this.containerEl.empty();
            this.type = viewState.type;
            const factory = views[viewState.type];
            assert.ok(factory, viewState.type);
            this.view = factory(this);
            this.containerEl.appendChild(this.view.contentEl);
            if (!this.containerEl.parent) body.appendChild(this.containerEl);
            if (this.view.onOpen) await this.view.onOpen();
            if (viewState.state && this.view.setState) await this.view.setState(viewState.state, {});
        }
        async detach() {
            if (this.view?.onClose) await this.view.onClose();
            const index = leaves.indexOf(this);
            if (index >= 0) leaves.splice(index, 1);
            if (this.containerEl.parent) this.containerEl.remove();
            this.view = null;
            this.type = null;
        }
    }

    const baseWorkspace = app.workspace || {};
    const originalGetLeaves = baseWorkspace.getLeavesOfType?.bind(baseWorkspace);
    app.workspace = {
        ...baseWorkspace,
        getLeavesOfType(type) {
            const matched = leaves.filter(leaf => leaf.type === type);
            if (matched.length || type === "agents-manager-workspace") return matched;
            return originalGetLeaves ? originalGetLeaves(type) : [];
        },
        getLeaf() {
            const leaf = new MockLeaf();
            leaves.push(leaf);
            return leaf;
        },
        revealLeaf(leaf) { this.revealedLeaf = leaf; },
        setActiveLeaf(leaf) { this.activeLeaf = leaf; },
    };

    const module = { exports: {} };
    runInNewContext(bundle, {
        module,
        document,
        require(name) {
            if (name === "obsidian") {
                class Menu {
                    items = [];
                    addItem(build) {
                        const item = {
                            setTitle(title) { this.title = title; return this; },
                            onClick(action) { this.action = action; return this; },
                        };
                        build(item);
                        this.items.push(item);
                    }
                    showAtPosition() { options.menu(this.items); }
                }
                const setIcon = (element, icon) => element.setAttribute("data-icon", icon);
                const getFrontMatterInfo = text => ({ contentStart: text.match(/^---\n[\s\S]*?\n---(?:\n|$)/)?.[0].length ?? 0 });
                const MarkdownRenderer = { render: options.renderMarkdown };
                const Component = class {
                    load() { this.loaded = true; }
                    unload() { this.loaded = false; }
                };
                return { Notice, Plugin, Modal, ItemView, Setting, Menu, ToggleComponent, setIcon, Component,
                    getFrontMatterInfo, parseYaml: options.parseYaml, MarkdownRenderer, PluginSettingTab: class {}, FuzzySuggestModal: class {
                    constructor(app) { this.app = app; }
                    open() { options.pick(this); }
                    onClose() {}
                } };
            }
            if (name === "fs" && options.filesystem) return options.filesystem;
            if (name === "node:https" && options.httpsRequest) return { request: options.httpsRequest };
            if (name === "os") {
                assert.ok(options.fixtureDir, "同步测试须配置隔离目录");
                return {
                    ...os,
                    homedir: () => path.join(options.fixtureDir, "home"),
                    tmpdir: () => path.join(options.fixtureDir, "backups"),
                };
            }
            return require(name);
        },
        process: { platform: process.platform },
        console: { log() {}, error: (error) => assert.fail(String(error)) },
        fetch: options.fetch,
        Buffer, TextDecoder, URL, URLSearchParams, AbortController, AbortSignal, setImmediate,
        setTimeout() {},
        clearTimeout() {},
    });

    const plugin = new module.exports();
    plugin.app = app;
    await plugin.onload();
    return {
        commands,
        ribbonActions,
        body,
        plugin,
        invoke(id) {
            const command = commands.find((candidate) => candidate.id === id);
            assert.ok(command, id);
            return command.callback();
        },
        async closeWorkspace() {
            for (const leaf of leaves.slice()) await leaf.detach();
        },
    };
}

test("总结与翻译分别注册，快捷键由使用者绑定", async () => {
    const { commands } = await loadPlugin({});
    assert.deepEqual(commands.map(({ id }) => id), [
        "summarize-note",
        "translate-selection",
        "sync-instructions",
        "manage-skills",
    ]);
    assert.ok(commands.every((command) => !Object.hasOwn(command, "hotkeys")));
});

test("设置页保留旧连接与单一提示词，可选笔记，并在出错时保留草稿", async () => {
    const saved = [];
    const notices = [];
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-settings-"));
    try {
        const app = { vault: { adapter: { getBasePath: () => fixtureDir }, getMarkdownFiles: () => [{ path: "模板/摘要.md" }] } };
        const options = { notices, save: value => saved.push(value), pick: picker => {
            picker.onChooseItem(picker.getItems()[0]);
            picker.onClose();
        } };
        const { plugin: fresh } = await loadPlugin(app, options);
        assert.deepEqual(Object.keys(fresh.settings.targets), []);
        assert.equal(fresh.settings.singleTemplate, "");
        fs.mkdirSync(path.join(fixtureDir, ".obsidian", "nascence-sync"), { recursive: true });
        const { plugin } = await loadPlugin(app, {
            ...options,
            settings: {
                summaryMode: "single", singleTemplate: "单独.md", templates: { 文章: "旧模板.md" }, extra: 7,
                endpoint: "https://legacy.example.org/v1/chat/completions",
                model: "saved-model", credentialVariable: "SAVED_API_KEY",
            },
        });
        const tab = plugin.settingTab;
        const root = tab.containerEl = new Element("div");
        const nodes = predicate => findElements(root, predicate);
        const fields = label => nodes(element => element.getAttribute("aria-label") === label);
        const button = text => nodes(element => element.tag === "button" && element.textContent === text)[0];
        const change = (label, value, index = 0) => {
            const input = fields(label)[index];
            input.value = value;
            return input.onchange();
        };
        tab.display();
        assert.equal(nodes(element => element.textContent === "用户指令目标").length, 0);
        assert.equal(button("添加目标"), undefined);
        assert.equal(fields("移除 Claude").length, 0);
        assert.equal(fields("总结提示词")[0].value, "单独.md");
        assert.equal(fields("提示词笔记").length, 0);
        assert.equal(fields("总结模式").length, 0);
        assert.equal(fields("模型")[0].value, "custom");
        assert.equal(fields("模型接口")[0].value, "https://legacy.example.org/v1/chat/completions");
        assert.equal(fields("模型名称")[0].value, "saved-model");
        assert.equal(fields("凭据环境变量名").length, 0);
        assert.equal(fields("API Key")[0].value, "");
        assert.equal(nodes(element => element.tag === "details").length, 0);
        assert.equal(button("保存设置"), undefined);
        fields("选择总结提示词")[0].onclick();
        await plugin._settingsQueue;
        assert.equal(plugin.settings.singleTemplate, "模板/摘要.md");
        await change("模型接口", "无效地址");
        assert.equal(fields("模型接口")[0].getAttribute("aria-invalid"), "true");
        assert.equal(saved.length, 1);
        assert.equal(plugin.settings.endpoint, "https://legacy.example.org/v1/chat/completions");
        await change("模型接口", "https://example.org/v1/chat/completions");
        assert.equal(saved.length, 2);
        assert.equal(saved[1].targets.Codex, "~/.codex/AGENTS.md");
        assert.equal(saved[1].extra, 7);
        assert.equal(saved[1].model, "saved-model");
        assert.equal(Object.hasOwn(saved[1], "credentialVariable"), false);
        assert.equal(saved[1].endpoint, "https://example.org/v1/chat/completions");
        assert.deepEqual(notices, []);
        tab.display();
        assert.equal(fields("总结提示词")[0].value, "模板/摘要.md");
        assert.equal(Object.hasOwn(saved[1], "templates"), false);
        assert.equal(Object.hasOwn(saved[1], "summaryMode"), false);
        await change("总结提示词", "../库外.md");
        assert.equal(fields("总结提示词")[0].getAttribute("aria-invalid"), "true");
        assert.equal(plugin.settings.singleTemplate, "模板/摘要.md");

        const legacy = await loadPlugin(app, {
            settings: { summaryMode: "multiple", singleTemplate: "旧模板.md",
                defaultTemplate: "旧备用.md", templates: { 文章: "旧模板.md" } },
        });
        assert.equal(legacy.plugin.settings.singleTemplate, "");
        const earlier = await loadPlugin(app, { settings: { defaultTemplate: "通用.md" } });
        assert.equal(earlier.plugin.settings.singleTemplate, "通用.md");
    } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
});

test("全新安装可在各指令同步标签页设置来源，模型连接留空时不发起 AI 请求", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-instruction-sources-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
    const vaultRoot = path.join(fixtureDir, "vault");
    fs.mkdirSync(vaultRoot);
    fs.writeFileSync(path.join(vaultRoot, "我的指令.md"), "用户指令。\n", "utf8");
    const markdownFiles = [{ path: "我的指令.md" }, { path: "Work模板.md" }, { path: "Code模板.md" }];
    const notices = [];
    const saved = [];
    const app = {
        workspace: {
            getActiveFile: () => ({ path: "笔记.md" }),
            activeEditor: { editor: { getSelection: () => "Selected text" } },
        },
        vault: {
            adapter: { getBasePath: () => vaultRoot },
            getMarkdownFiles: () => markdownFiles,
        },
    };
    const { body, invoke, plugin } = await loadPlugin(app, {
        fixtureDir,
        notices,
        save: settings => saved.push(settings),
        pick: picker => {
            const file = picker.getItems()[1];
            assert.equal(picker.getItemText(file), "Work模板.md");
            picker.onChooseItem(file);
            picker.onClose();
        },
        fetch: () => assert.fail("模型连接留空时不应发起请求"),
    });
    const tab = plugin.settingTab;
    const root = tab.containerEl = new Element("div");
    tab.display();
    const field = label => findElements(root, el => el.getAttribute("aria-label") === label)[0];
    assert.equal(field("模型").value, "");
    assert.equal(field("API Key").parent.parent.hidden, true);
    for (const label of ["模型接口", "模型名称"]) assert.equal(field(label).value, "");
    assert.equal(field("凭据环境变量名"), undefined);

    const source = label => findElements(body, el => el.getAttribute("aria-label") === label)[0];
    const buttonIn = (container, label) =>
        findElements(container, el => el.tag === "button" && el.textContent === label)[0];
    const activateTab = prefix =>
        findElements(body, el => el.tag === "button" && el.textContent.startsWith(prefix))[0].onclick();
    const saveSource = input => buttonIn(input.parent.parent, "保存").onclick();
    const userLabel = "用户指令源笔记";
    const workLabel = "Work 项目模板";
    const codeLabel = "Code 项目模板";
    for (const label of [userLabel, workLabel, codeLabel]) assert.equal(field(label), undefined);

    await invoke("sync-instructions");
    const userInput = source(userLabel);
    assert.equal(userInput.placeholder, "请选择来源笔记。");
    userInput.value = "../库外.md";
    await saveSource(userInput);
    assert.equal(saved.length, 0);
    assert.equal(userInput.getAttribute("aria-invalid"), "true");

    userInput.value = "我的指令.md";
    await saveSource(userInput);
    assert.equal(saved[0].userSource, "我的指令.md");
    assert.equal(source(userLabel).value, "我的指令.md");
    assert.equal(findElements(body, el => el.textContent === "第一级不可用").length, 0);

    activateTab("第二级：Work 类型");
    source("选择" + workLabel).onclick();
    assert.equal(source(workLabel).value, "Work模板.md");
    assert.equal(saved.length, 1);
    await saveSource(source(workLabel));
    assert.equal(saved[1].workSource, "Work模板.md");
    assert.equal(source(workLabel).parent.parent.parent.parent.style.display, "");

    activateTab("第二级：Code 类型");
    source(codeLabel).value = "Code模板.md";
    await saveSource(source(codeLabel));
    assert.equal(saved[2].codeSource, "Code模板.md");
    assert.equal(saved[2].userSource, "我的指令.md");
    assert.equal(saved[2].workSource, "Work模板.md");
    assert.equal(findElements(body, el => /user-instructions-sync\.json|instruction-projects\.json/.test(el.textContent)).length, 0);
    assert.equal(saved[0].endpoint, "");
    assert.equal(saved[0].model, "");
    assert.equal(Object.hasOwn(saved[0], "credentialVariable"), false);

    plugin.app.workspace.getActiveFile = () => ({ path: "笔记.md" });
    await plugin.app.workspace.getLeavesOfType("agents-manager-workspace")[0].detach();

    await invoke("summarize-note");
    await invoke("translate-selection");
    assert.deepEqual(notices, ["请在模型设置中选择模型。", "请在模型设置中选择模型。"]);
    assert.equal(body.children.length, 0);
});

test("模型预设分别保存密钥，选择后向对应接口发起请求", async () => {
    const secrets = new Map();
    const notices = [];
    const requests = [];
    const saved = [];
    const app = {
        workspace: {
            getActiveFile: () => ({ path: "笔记.md" }),
            activeEditor: { editor: { getSelection: () => "Selected text", getValue: () => "笔记正文" } },
        },
    };
    const options = {
        secrets, notices, save: settings => saved.push(settings),
        async fetch(url, request) {
            assert.equal(new URL(url).hostname, "api.deepseek.com");
            requests.push({ url, authorization: request.headers.Authorization, payload: JSON.parse(request.body) });
            return { ok: true, json: async () => ({ choices: [{ message: { content: "结果" } }] }) };
        },
        httpsRequest(url, { method, headers, signal }, onResponse) {
            assert.equal(method, "POST");
            assert.equal(signal.aborted, false);
            const request = new (require("node:events").EventEmitter)();
            request.end = body => {
                requests.push({ url, authorization: headers.Authorization, payload: JSON.parse(body) });
                const response = new (require("node:stream").PassThrough)();
                response.statusCode = 200;
                response.headers = { "content-type": "text/event-stream" };
                onResponse(response);
                response.end('data: {"choices":[{"delta":{"content":"流式结果"}}]}\n\ndata: [DONE]\n');
            };
            return request;
        },
    };
    const { plugin, invoke, body } = await loadPlugin(app, options);
    const tab = plugin.settingTab;
    const root = tab.containerEl = new Element("div");
    tab.display();
    const find = predicate => findElements(root, predicate)[0];
    const model = find(el => el.getAttribute("aria-label") === "模型");
    const key = find(el => el.getAttribute("aria-label") === "API Key");
    const save = find(el => el.tag === "button" && el.textContent === "保存");
    const choose = async value => {
        model.value = value;
        await model.onchange();
    };
    assert.deepEqual(model.children.map(option => option.textContent), ["请选择模型", "DeepSeek 官方", "硅基流动", "自定义连接"]);
    assert.equal(key.getAttribute("type"), "password");
    await choose("deepseek");
    assert.equal(saved.at(-1).modelConnection, "deepseek");
    key.value = "  deepseek-fixture  ";
    await invoke("summarize-note");
    assert.deepEqual(notices, ["请在模型设置中保存 API Key。"]);
    assert.equal(requests.length, 0);
    await save.onclick();
    assert.equal(key.value, "");
    assert.equal(key.placeholder, "••••••••");
    await invoke("summarize-note");

    await choose("siliconflow");
    assert.equal(key.placeholder, "API Key");
    await invoke("translate-selection");
    assert.equal(requests.length, 1);
    key.value = "siliconflow-fixture";
    await save.onclick();
    await invoke("translate-selection");
    assert.equal(findElements(body, el => el.tag === "textarea").at(-1).value, "流式结果");
    await choose("deepseek");
    assert.equal(key.placeholder, "••••••••");
    const reopened = await loadPlugin(app, { ...options, settings: JSON.parse(JSON.stringify(saved.at(-1))) });
    await reopened.invoke("summarize-note");

    assert.deepEqual(requests.map(({ url, authorization, payload }) => [url, authorization, payload.model]), [
        ["https://api.deepseek.com/chat/completions", "Bearer deepseek-fixture", "deepseek-flash"],
        ["https://api.siliconflow.cn/v1/chat/completions", "Bearer siliconflow-fixture", "deepseek-ai/DeepSeek-V4.1-Flash"],
        ["https://api.deepseek.com/chat/completions", "Bearer deepseek-fixture", "deepseek-flash"],
    ]);
    assert.equal(requests[0].payload.thinking.type, "disabled");
    assert.equal(requests[1].payload.enable_thinking, false);
    assert.equal(secrets.size, 2);
    assert.equal(saved.length, 3);
    assert.doesNotMatch(JSON.stringify(saved), /deepseek-fixture|siliconflow-fixture/);
});

test("自定义连接使用 API Key，切换接口地址不会使用另一地址的密钥", async () => {
    const endpoint = "https://example.org/v1/chat/completions";
    const otherEndpoint = "https://example.org/other/chat/completions";
    const secrets = new Map();
    const saved = [];
    const notices = [];
    const requests = [];
    const app = {
        workspace: {
            getActiveFile: () => ({ path: "笔记.md" }),
            activeEditor: { editor: { getSelection: () => "Selected text", getValue: () => "笔记正文" } },
        },
    };
    const { plugin, invoke } = await loadPlugin(app, {
        secrets, notices, save: data => saved.push(data),
        settings: { endpoint, model: "custom-model", credentialVariable: "OLD_API_KEY" },
        async fetch(url, request) {
            requests.push([url, request.headers.Authorization]);
            return { ok: true, json: async () => ({ choices: [{ message: { content: "结果" } }] }) };
        },
    });
    const tab = plugin.settingTab;
    const root = tab.containerEl = new Element("div");
    const field = label => findElements(root, el => el.getAttribute("aria-label") === label)[0];
    tab.display();
    assert.equal(field("模型").value, "custom");
    assert.equal(field("API Key").parent.parent.hidden, false);
    assert.equal(field("凭据环境变量名"), undefined);
    const address = field("模型接口");
    const key = field("API Key");
    const save = findElements(root, el => el.tag === "button" && el.textContent === "保存")[0];
    await invoke("summarize-note");
    assert.deepEqual(notices, ["请在模型设置中保存 API Key。"]);
    assert.equal(requests.length, 0);
    key.value = "custom-key-fixture";
    await save.onclick();
    assert.equal(key.value, "");
    assert.equal(key.placeholder, "••••••••");
    await invoke("summarize-note");

    key.value = "unsaved-key-fixture";
    address.value = otherEndpoint;
    await address.onchange();
    assert.equal(key.value, "");
    assert.equal(key.placeholder, "API Key");
    await invoke("translate-selection");
    assert.equal(requests.length, 1);
    assert.equal(notices.at(-1), "请在模型设置中保存 API Key。");
    key.value = "other-key-fixture";
    await save.onclick();
    await invoke("translate-selection");

    address.value = "https://EXAMPLE.org:443/v1/chat/completions";
    await address.onchange();
    assert.equal(key.placeholder, "••••••••");
    await invoke("summarize-note");
    assert.deepEqual(requests, [
        [endpoint, "Bearer custom-key-fixture"],
        [otherEndpoint, "Bearer other-key-fixture"],
        [endpoint, "Bearer custom-key-fixture"],
    ]);
    assert.equal(secrets.size, 2);
    assert.equal(Object.hasOwn(saved.at(-1), "credentialVariable"), false);
    assert.doesNotMatch(JSON.stringify(saved), /key-fixture/);
});

test("没有选区时翻译只提示，不发起模型请求", async () => {
    const notices = [];
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => ({ path: "笔记.md" }), activeEditor: { editor: { getSelection: () => " " } } },
    }, { notices });
    await plugin.invoke("translate-selection");
    assert.deepEqual(notices, ["请先选中要翻译的外文。"]);
    assert.equal(plugin.body.children.length, 0);
});

test("规范文献笔记的摘要区和类型同时更新，原文和其他属性保持原样", async () => {
    const endpoint = "https://example.org/v1/chat/completions";
    const file = { path: "样例.md" };
    const templateFile = { path: "模板.md" };
    const original = "原文正文\r\n\r\n---\r\n\r\n原文的下一段。\r\n";
    let stored = "---\r\nnote_type: 文献笔记\r\ncontent_type: '观点视角' # 原分类\r\nsource: https://example.org\r\n---\r\n\r\n" +
        "# 总结提炼\r\n\r\n## 旧摘要\r\n\r\n旧内容。\r\n\r\n---\r\n\r\n" + original;
    let writes = 0;
    const app = {
        workspace: { getActiveFile: () => file, activeEditor: { editor: {
            getValue: () => stored.replace(/\r\n/g, "\n"),
        } } },
        vault: {
            getAbstractFileByPath: path => {
                assert.equal(path, templateFile.path);
                return templateFile;
            },
            async read(target) {
                assert.equal(target, templateFile);
                return "---\nprompt: summary\n---\n判断类型并总结。\n<text>{activeNote}</text>";
            },
            async process(target, change) {
                assert.equal(target, file);
                stored = change(stored);
                writes++;
            },
        },
    };
    const plugin = await loadPlugin(app, {
        parseYaml: () => ({ note_type: "文献笔记", content_type: writes ? "新闻报道" : "观点视角" }),
        secrets: fixtureModelSecrets(endpoint),
        settings: { endpoint, model: "my-model", singleTemplate: templateFile.path },
        async fetch(_url, request) {
            const body = JSON.parse(request.body);
            assert.equal(body.stream, true);
            assert.equal(body.messages[0].content, "判断类型并总结。\n<text>\n" + original.replace(/\r\n/g, "\n") + "</text>");
            assert.equal(plugin.body.children.length, 0);
            const chunks = [
                { choices: [{ delta: { content: "内容类型：新闻报道\n\n## 新标题\n\n" } }] },
                { choices: [{ delta: { content: "生成的摘要。" }, finish_reason: "stop" }] },
            ].map(item => "data: " + JSON.stringify(item) + "\n").concat("data: [DONE]\n");
            return { ok: true, body: new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
                    controller.close();
                },
            }) };
        },
    });
    const expected = "---\r\nnote_type: 文献笔记\r\ncontent_type: '新闻报道' # 原分类\r\nsource: https://example.org\r\n---\r\n\r\n" +
        "# 总结提炼\r\n\r\n## 新标题\r\n\r\n生成的摘要。\r\n\r\n---\r\n\r\n" + original;
    await plugin.invoke("summarize-note");
    assert.equal(stored, expected);
    assert.equal(plugin.body.children.length, 0);
    await plugin.invoke("summarize-note");
    assert.equal(stored, expected);
    assert.equal(writes, 2);
});

test("阅读模式下可填写空白摘要和类型，使用内置提示词", async () => {
    const endpoint = "https://example.org/v1/chat/completions";
    const file = { path: "待总结.md" };
    const original = "---\nnote_type: 文献笔记\ncontent_type: # 待分类\n---\n\n# 总结提炼\n\n---\n\n原文。\n";
    let stored = original;
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => file },
        vault: {
            async read() { return stored; },
            async process(_file, update) { stored = update(stored); },
        },
    }, {
        parseYaml: () => ({ note_type: "文献笔记", content_type: null }),
        secrets: fixtureModelSecrets(endpoint),
        settings: { endpoint, model: "my-model" },
        async fetch(_url, request) {
            const sent = JSON.parse(request.body).messages[0].content;
            assert.match(sent, /新闻报道、观点视角、知识教程/);
            assert.ok(sent.endsWith("原文。\n"));
            assert.doesNotMatch(sent, /总结提炼|待分类/);
            return { ok: true, json: async () => ({
                choices: [{ message: { content: "内容类型：观点视角\n\n## 标题\n\n摘要。" }, finish_reason: "stop" }],
            }) };
        },
    });
    await plugin.invoke("summarize-note");
    assert.equal(plugin.body.children.length, 0);
    assert.equal(stored, original
        .replace("content_type: #", "content_type: 观点视角 #")
        .replace("# 总结提炼\n\n---", "# 总结提炼\n\n## 标题\n\n摘要。\n\n---"));
});

test("结构不规范、结果有误或笔记在生成期间变化时，摘要只供复制", async (t) => {
    const endpoint = "https://example.org/v1/chat/completions";
    const valid = "---\nnote_type: 文献笔记\ncontent_type:\n---\n\n# 总结提炼\n\n---\n\n合成原文。\n";
    const output = "内容类型：知识教程\n\n## 标题\n\n合成摘要。";
    const cases = [
        { name: "普通笔记", note: "# 任意标题\n\n正文" },
        { name: "其它笔记类型", metadata: { note_type: "永久笔记", content_type: null } },
        { name: "缺少类型属性", metadata: { note_type: "文献笔记" }, note: valid.replace("content_type:\n", "") },
        { name: "YAML 无法解析", invalidYaml: true },
        { name: "缺少总结标题", note: valid.replace("# 总结提炼", "# 其它标题") },
        { name: "缺少正文分隔线", note: valid.replace("# 总结提炼\n\n---", "# 总结提炼") },
        { name: "摘要中的代码分隔线", note: valid.replace("# 总结提炼\n", "# 总结提炼\n\n~~~\n") },
        { name: "无效结果类型", response: output.replace("知识教程", "其他") },
        { name: "摘要内含分隔线", response: output + "\n\n---\n\n第二段" },
        { name: "内容不完整", response: "内容不完整" },
        { name: "截断响应", finishReason: "length", notice: "模型在生成时返回错误。" },
        { name: "中途退出流", truncatedStream: true, notice: "模型在生成时返回错误。" },
        { name: "磁盘文件已变更", changed: "disk", notice: "原笔记或编辑器已变化，请重新运行。" },
        { name: "文件已有未保存的改动", changed: "editor", notice: "原笔记或编辑器已变化，请重新运行。" },
        { name: "已切换笔记", changed: "active", notice: "原笔记或编辑器已变化，请重新运行。" },
    ];
    for (const scenario of cases) await t.test(scenario.name, async () => {
        let stored = scenario.note ?? valid;
        let editorText = stored;
        const file = { path: "样例.md" };
        let active = file;
        const response = scenario.response ?? output;
        const notices = [];
        let writes = 0;
        const plugin = await loadPlugin({
            workspace: { getActiveFile: () => active, activeEditor: { editor: { getValue: () => editorText } } },
            vault: {
                async process(target, change) {
                    assert.equal(target, file);
                    stored = change(stored);
                    writes++;
                },
            },
        }, {
            notices,
            parseYaml() {
                if (scenario.invalidYaml) throw new Error("YAML 格式错误");
                return scenario.metadata ?? { note_type: "文献笔记", content_type: null };
            },
            settings: { endpoint, model: "my-model" },
            secrets: fixtureModelSecrets(endpoint),
            async fetch() {
                if (scenario.changed === "disk") stored += "\n外部写入";
                if (scenario.changed === "editor") editorText += "\n未保存编辑";
                if (scenario.changed === "active") active = { path: "另一篇笔记.md" };
                if (scenario.truncatedStream) {
                    return { ok: true, body: new ReadableStream({
                        start(controller) {
                            const chunk = { choices: [{ delta: { content: response } }] };
                            controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(chunk) + "\n"));
                            controller.close();
                        },
                    }) };
                }
                return { ok: true, json: async () => ({
                    choices: [{ message: { content: response }, finish_reason: scenario.finishReason }],
                }) };
            },
        });
        await plugin.invoke("summarize-note");
        assert.equal(writes, 0);
        const [preview] = findElements(plugin.body, el => el.tag === "textarea");
        assert.equal(preview.value, response);
        assert.equal(preview.readOnly, true);
        assert.deepEqual(findElements(plugin.body, el => el.tag === "button").map(el => el.textContent), ["放弃"]);
        assert.deepEqual(notices, scenario.notice ? [scenario.notice] : []);
    });
});

test("指令命令沿用已有登记和基线，分发保留项目正文并备份", async (t) => {
    const tempParent = path.resolve(os.tmpdir());
    const fixturePrefix = "agents-manager-test-";
    const fixtureDir = fs.mkdtempSync(path.join(tempParent, fixturePrefix));
    t.after(() => {
        assert.equal(path.dirname(fixtureDir), tempParent);
        assert.ok(path.basename(fixtureDir).startsWith(fixturePrefix));
        fs.rmSync(fixtureDir, { recursive: true, force: true });
    });

    const vaultRoot = path.join(fixtureDir, "vault");
    const noteFolder = path.join(vaultRoot, "8-永久笔记", "人工智能");
    const stateFolder = path.join(vaultRoot, ".obsidian", "nascence-sync");
    const target = path.join(fixtureDir, "example-project", "AGENTS.md");
    const userTarget = path.join(fixtureDir, "home", ".codex", "AGENTS.md");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
    const newFolder = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const typeStatePath = path.join(newFolder, "type-instructions-sync.json");
    const legacyTypeState = path.join(stateFolder, "type-instructions-sync.json");
    const oldSection = "# 工作规范\n旧版本";
    const newSection = "# 工作规范\n新版本";
    const projectBody = "# 项目专属\n保留这行。\n";
    const userBody = "用户级规则。\n";
    const previousProject = oldSection + "\n" + projectBody;
    const registry = JSON.stringify({
        version: 1,
        projects: [{ name: "样例项目", type: "work", path: target }],
    });
    write(path.join(noteFolder, "37-用户指令.md"), "---\ncode: 37\n---\n" + userBody);
    write(path.join(noteFolder, "37.1-Work项目指令模板.md"), newSection + "\n# 项目模板\n");
    write(path.join(stateFolder, "instruction-projects.json"), registry);
    write(path.join(stateFolder, "user-instructions-sync.json"), JSON.stringify({
        version: 1,
        targets: [{ path: userTarget, sourceHash: hash(userBody), targetHash: hash(userBody) }],
    }));
    write(legacyTypeState, JSON.stringify({
        version: 1,
        projects: [{
            name: "样例项目",
            type: "work",
            path: target,
            sourceSectionHash: hash(oldSection),
            targetSectionHash: hash(oldSection),
        }],
    }));
    write(target, previousProject);
    write(userTarget, userBody);

    let failSourceWrite = false;
    let failTargetWrite = false;
    const notices = [];
    const filesystem = {
        ...fs,
        renameSync(from, to) {
            if (failTargetWrite && to === target) throw new Error("模拟合并第二侧写入失败");
            return fs.renameSync(from, to);
        },
    };
    const plugin = await loadPlugin({
        workspace: {
            getActiveFile: () => null,
            getLeavesOfType: () => [],
        },
        vault: {
            adapter: { getBasePath: () => vaultRoot },
            getAbstractFileByPath: relative => ({ path: relative }),
            async modify(file, text) {
                if (failSourceWrite) throw new Error("模拟源文件写入失败");
                await fs.promises.writeFile(path.join(vaultRoot, file.path), text);
            },
        },
    }, { fixtureDir, filesystem, notices });

    await plugin.invoke("sync-instructions");

    assert.equal(read(target), previousProject);
    const [alreadySynced] = findElements(plugin.body, (element) => element.textContent === "已同步");
    assert.equal(alreadySynced.tag, "div");

    const [distribute] = findElements(plugin.body, (element) => element.textContent === "分发");
    await distribute.onclick();
    assert.equal(notices.at(-1), "已分发到 样例项目");
    const [projectTitle] = findElements(plugin.body, element => element.textContent === "样例项目");
    assert.deepEqual(findElements(projectTitle.parent.parent, node => node.tag === "button").map(b => b.textContent), ["×"]);
    assert.equal(read(target), newSection + "\n" + projectBody);
    assert.equal(read(path.join(stateFolder, "instruction-projects.json")), registry);
    assert.equal(read(userTarget), userBody);
    assert.equal(JSON.parse(read(typeStatePath)).projects[0].targetSectionHash, hash(newSection));

    const journal = path.join(newFolder, "last-operation.json");
    assert.equal(JSON.parse(read(journal)).entries.find(e => e.path === target).before, previousProject);
    assert.equal(read(path.join(newFolder, "instruction-projects.json")), registry);
    assert.equal(JSON.parse(read(legacyTypeState)).projects[0].targetSectionHash, hash(oldSection));

    await plugin.closeWorkspace();
    const typeSource = path.join(noteFolder, "37.1-Work项目指令模板.md");
    const sourceHeader = "---\nkind: template\n---\n";
    const sourceTail = "# 项目模板\n模板示例\n";
    write(typeSource, sourceHeader + "# 工作规范\n源端新增\n" + sourceTail);
    write(target, "# 工作规范\n目标新增\n" + projectBody);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const button = (label) => {
        const [item] = findElements(plugin.body, node => node.tag === "button" && node.textContent === label);
        assert.ok(item, label);
        return item;
    };
    await plugin.invoke("sync-instructions");
    button("审阅").onclick();
    const checkboxes = findElements(plugin.body, node => node.type === "checkbox");
    assert.equal(checkboxes.length, 2);
    for (const box of checkboxes) { box.checked = true; box.onchange(); }
    const beforeMerge = [read(typeSource), read(target), read(typeStatePath)];
    failTargetWrite = true;
    await button("写回模板与项目").onclick();
    assert.deepEqual([read(typeSource), read(target), read(typeStatePath)], beforeMerge);
    assert.equal(JSON.parse(read(journal)).label, "分发到 样例项目");
    findElements(plugin.body, node => node.textContent === "关闭").at(-1).onclick();
    failTargetWrite = false;
    await button("写回模板与项目").onclick();
    assert.match(read(target), /源端新增/);
    assert.match(read(target), /目标新增/);
    assert.ok(read(typeSource).startsWith(sourceHeader) && read(typeSource).endsWith(sourceTail));
    assert.ok(read(target).endsWith(projectBody));
    for (const item of findElements(plugin.body, node => node.textContent === "关闭").reverse()) item.onclick();
    await plugin.closeWorkspace();

    const merged = [read(typeSource), read(target)];
    await plugin.invoke("sync-instructions");
    await button("撤销上次操作").onclick();
    await tick();
    assert.deepEqual([read(typeSource), read(target), read(typeStatePath)], beforeMerge);
    await plugin.closeWorkspace();
    write(typeSource, merged[0]);
    write(target, "# 工作规范\n来自目标的更新\n" + projectBody);
    await plugin.invoke("sync-instructions");
    const sourceBeforeFailure = read(typeSource);
    const targetBeforeFailure = read(target);
    const baselineBeforeFailure = read(typeStatePath);
    const recover = button("回收");
    failSourceWrite = true;
    await recover.onclick();
    assert.equal(read(typeSource), sourceBeforeFailure);
    assert.equal(read(target), targetBeforeFailure);
    assert.equal(read(typeStatePath), baselineBeforeFailure);
    assert.equal(recover.disabled, false);
    assert.equal(fs.existsSync(journal), false);
    failSourceWrite = false;
    await recover.onclick();
    assert.match(notices.at(-1), /已把项目工作规范回收进 Work 类型模板/);
    assert.match(notices.at(-1), /现在可直接分发给其他同类型项目/);
    assert.equal(read(typeSource), sourceHeader + "# 工作规范\n来自目标的更新\n" + sourceTail);
    await plugin.closeWorkspace();
    assert.equal(plugin.body.children.length, 0);

    // The undo slot survives closing the panel and refuses to silently overwrite later edits.
    await plugin.invoke("sync-instructions");
    const modified = read(typeSource) + "后续编辑\n";
    write(typeSource, modified);
    const cancelled = button("撤销上次操作").onclick();
    await tick();
    button("取消").onclick();
    await cancelled;
    assert.equal(read(typeSource), modified);
    const confirmed = button("撤销上次操作").onclick();
    await tick();
    button("继续撤销").onclick();
    await confirmed;
    await tick();
    assert.equal(read(typeSource), sourceBeforeFailure);
    assert.equal(read(typeStatePath), baselineBeforeFailure);
    assert.equal(button("撤销上次操作").disabled, true);
    await plugin.closeWorkspace();

    // 三页都有待办，分别确认每页的写入范围。
    const codeTarget = path.join(fixtureDir, "code-project", "AGENTS.md");
    const codeSource = "# Code 规范\n代码规则\n# 项目模板\n代码示例\n";
    write(path.join(noteFolder, "37.2-Code项目指令模板.md"), codeSource);
    const updated = JSON.parse(registry);
    updated.projects.push({ name: "Code 样例", type: "code", path: codeTarget });
    write(path.join(newFolder, "instruction-projects.json"), JSON.stringify(updated));
    write(userTarget, "本地用户指令\n");
    const previousBaseline = read(typeStatePath);
    const previousTarget = read(target);

    await plugin.invoke("sync-instructions");
    button("第二级：Work 类型（1 待处理）").onclick();
    const cancelBatch = button("分发 Work 项目").onclick();
    await tick();
    button("取消").onclick();
    await cancelBatch;
    assert.equal(read(target), previousTarget);
    assert.equal(fs.existsSync(codeTarget), false);
    const batch = button("分发 Work 项目").onclick();
    await tick();
    const [summary] = findElements(plugin.body, node => node.textContent.startsWith("本次处理"));
    assert.match(summary.textContent, /1 个 Work 项目/);
    assert.doesNotMatch(summary.textContent, /Code|用户级|Codex/);
    // 确认期间即使活动页变化，也只能执行已经预览过的 Work 批次。
    button("第二级：Code 类型（1 待处理）").onclick();
    button("确认分发").onclick();
    await batch;
    await tick();
    assert.equal(fs.existsSync(codeTarget), false);
    assert.equal(read(userTarget), "本地用户指令\n");
    assert.ok(read(target).endsWith(projectBody));
    assert.notEqual(read(target), previousTarget);
    assert.match(JSON.parse(read(journal)).label, /分发 Work 项目/);
    await button("撤销上次操作").onclick();
    await tick();
    assert.equal(read(target), previousTarget);
    assert.equal(read(userTarget), "本地用户指令\n");
    assert.equal(fs.existsSync(codeTarget), false);
    assert.equal(read(typeStatePath), previousBaseline);
    assert.equal(button("撤销上次操作").disabled, true);

    // Work 模板缺失也不影响 Code 页分发。
    fs.unlinkSync(typeSource);
    const codeBatch = button("分发 Code 项目").onclick();
    await tick();
    assert.ok(findElements(plugin.body, node => node.textContent === "本次处理 1 个 Code 项目。").length);
    button("确认分发").onclick();
    await codeBatch;
    assert.equal(read(codeTarget), codeSource);
    assert.equal(read(target), previousTarget);
    assert.equal(read(userTarget), "本地用户指令\n");
    const codeBaseline = read(typeStatePath);

    const userTab = findElements(plugin.body, node => node.tag === "button" && node.textContent.startsWith("第一级：用户级指令"))[0];
    userTab.onclick();
    const userBatch = button("分发用户级指令").onclick();
    await tick();
    button("确认分发").onclick();
    await userBatch;
    assert.equal(read(userTarget), userBody);
    assert.equal(read(target), previousTarget);
    assert.equal(read(codeTarget), codeSource);
    assert.equal(read(typeStatePath), codeBaseline);
    await button("撤销上次操作").onclick();
    assert.equal(read(userTarget), "本地用户指令\n");
    assert.equal(read(codeTarget), codeSource);
    await plugin.closeWorkspace();
});

test("分发和撤销时保留目标符号链接", t => {
    const { replaceText } = require("../src/instructions/storage");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agents-manager-link-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const link = path.join(root, "AGENTS.md");
    const backing = path.join(root, "shared.md");
    try { fs.symlinkSync("shared.md", link, "file"); }
    catch (error) {
        if (error.code !== "EPERM") throw error;
        // Exercise link resolution on Windows test hosts without symlink privileges.
        const lstat = fs.lstatSync;
        t.mock.method(fs, "lstatSync", (file, options) => file === link
            ? { isSymbolicLink: () => true } : lstat(file, options));
        t.mock.method(fs, "readlinkSync", file => {
            assert.equal(file, link);
            return "shared.md";
        });
    }
    replaceText(link, "新内容");
    assert.equal(fs.readFileSync(backing, "utf8"), "新内容");
    replaceText(link, null);
    assert.equal(fs.existsSync(backing), false);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test("同步面板操作后原地刷新保留标签页与滚动位置，并支持手动刷新", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-manager-refresh-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const userSourcePath = path.join(vaultRoot, "用户指令.md");
    const workSourcePath = path.join(vaultRoot, "Work模板.md");
    const userTarget = path.join(fixtureDir, "home", ".codex", "AGENTS.md");
    const targetA = path.join(fixtureDir, "project-a", "AGENTS.md");
    const targetB = path.join(fixtureDir, "project-b", "AGENTS.md");

    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const v1 = "# 工作规范\n第一版规范";
    const v1FromA = "# 工作规范\n项目A改进";
    const bodyA = "# 项目A专属\n保留A\n";
    const bodyB = "# 项目B专属\n保留B\n";
    const templateTail = "# 项目模板\n模板示例\n";

    write(userSourcePath, "用户指令内容\n");
    write(workSourcePath, v1 + "\n" + templateTail);
    write(targetA, v1FromA + "\n" + bodyA);
    write(targetB, v1 + "\n" + bodyB);
    write(path.join(syncDir, "instruction-projects.json"), JSON.stringify({
        version: 1,
        projects: [
            { name: "项目A", type: "work", path: targetA },
            { name: "项目B", type: "work", path: targetB },
        ],
    }));
    write(path.join(syncDir, "type-instructions-sync.json"), JSON.stringify({
        version: 1,
        projects: [
            { name: "项目A", type: "work", path: targetA, sourceSectionHash: hash(v1), targetSectionHash: hash(v1) },
            { name: "项目B", type: "work", path: targetB, sourceSectionHash: hash(v1), targetSectionHash: hash(v1) },
        ],
    }));

    const notices = [];
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: {
            adapter: { getBasePath: () => vaultRoot },
            getAbstractFileByPath: relative => ({ path: relative }),
            async modify(file, text) {
                await fs.promises.writeFile(path.join(vaultRoot, file.path), text);
            },
        },
    }, {
        fixtureDir,
        notices,
        settings: {
            userSource: "用户指令.md",
            workSource: "Work模板.md",
            targets: { Codex: "~/.codex/AGENTS.md" },
        },
    });

    const button = (label) => {
        const [item] = findElements(plugin.body, node => node.tag === "button" && node.textContent === label);
        assert.ok(item, label);
        return item;
    };
    const tabStartingWith = (prefix) => {
        const [item] = findElements(plugin.body, node => node.tag === "button" && node.textContent.startsWith(prefix));
        assert.ok(item, prefix);
        return item;
    };

    await plugin.invoke("sync-instructions");

    // 初始时第一级有待处理项，默认停在第一级；手动切换到 Work 类型并设置滚动位置。
    const workspaceEl = plugin.body.children[0];
    const scrollContainer = workspaceEl.children[0].children[1].children[0].children[0];
    assert.match(tabStartingWith("第一级：用户级指令").style.cssText, /font-weight:600/);
    tabStartingWith("第二级：Work 类型").onclick();
    scrollContainer.scrollTop = 120;

    const assertStayedInWorkTab = (expectedTabText) => {
        assert.equal(plugin.body.children[0], workspaceEl);
        const workTab = tabStartingWith("第二级：Work 类型");
        assert.equal(workTab.textContent, expectedTabText);
        assert.match(workTab.style.cssText, /font-weight:600/);
        assert.equal(scrollContainer.scrollTop, 120);
    };
    const projectActions = (name, recommended) => {
        const [title] = findElements(plugin.body, element => element.textContent === name);
        const buttons = findElements(title.parent.parent, element => element.tag === "button" && element.textContent !== "×");
        assert.deepEqual(buttons.map(b => b.textContent), ["回收", "分发", "审阅"]);
        assert.deepEqual(buttons.filter(b => b.className === "mod-cta").map(b => b.textContent), [recommended]);
        assert.ok(buttons.every(b => !b.disabled));
        return buttons;
    };

    // 1. 回收项目A后，原地刷新，项目B立即可分发。
    await projectActions("项目A", "回收")[0].onclick();
    assert.match(notices.at(-1), /已把项目工作规范回收进 Work 类型模板/);
    assertStayedInWorkTab("第二级：Work 类型（1 待处理）");

    // 2. 不关闭面板，直接把更新后的模板分发给项目B。
    const [recycleB, , mergeB] = projectActions("项目B", "分发");
    mergeB.onclick();
    assert.ok(button("写回模板与项目"));
    button("取消").onclick();
    await tick();
    await recycleB.onclick();
    assert.equal(read(workSourcePath), v1 + "\n" + templateTail);
    assert.equal(read(targetB), v1 + "\n" + bodyB);
    await button("撤销上次操作").onclick();
    assert.equal(read(workSourcePath), v1FromA + "\n" + templateTail);
    await projectActions("项目B", "分发")[1].onclick();
    assert.equal(notices.at(-1), "已分发到 项目B");
    assert.equal(read(targetB), v1FromA + "\n" + bodyB);
    assertStayedInWorkTab("第二级：Work 类型");

    // 3. 外部改动模板与项目A后点击列表顶部的「刷新」按钮。
    const v2 = "# 工作规范\n模板二次更新";
    const v2FromA = "# 工作规范\n项目A二次更新";
    write(workSourcePath, v2 + "\n" + templateTail);
    write(targetA, v2FromA + "\n" + bodyA);
    await button("刷新").onclick();
    assertStayedInWorkTab("第二级：Work 类型（2 待处理）");
    const [, , mergeA] = projectActions("项目A", "审阅");
    projectActions("项目B", "分发");

    // 4. 行级对比合并项目A写回后，主面板原地刷新且待处理计数准确降至 1。
    mergeA.onclick();
    const checkboxes = findElements(plugin.body, node => node.type === "checkbox");
    assert.equal(checkboxes.length, 2);
    for (const box of checkboxes) { box.checked = true; box.onchange(); }
    await button("写回模板与项目").onclick();
    await tick();
    findElements(plugin.body, node => node.textContent === "关闭").at(-1).onclick();
    assertStayedInWorkTab("第二级：Work 类型（1 待处理）");

    // 5. 一键分发与撤销均在原地刷新，不重建工作区标签页。
    const batch = button("分发 Work 项目").onclick();
    await tick();
    button("确认分发").onclick();
    await batch;
    await tick();
    assert.equal(fs.existsSync(userTarget), false);
    assertStayedInWorkTab("第二级：Work 类型");

    await button("撤销上次操作").onclick();
    await tick();
    assert.equal(fs.existsSync(userTarget), false);
    assertStayedInWorkTab("第二级：Work 类型（1 待处理）");

    await plugin.closeWorkspace();
    assert.equal(plugin.body.children.length, 0);
});


test("审阅显示项目工作规范区块末尾的空行并允许移除", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agents-sync-review-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sync = path.join(root, ".obsidian", "plugins", "agents-manager", "sync");
    fs.mkdirSync(sync, { recursive: true });
    const source = path.join(root, "模板.md");
    const target = path.join(root, "AGENTS.md");
    const section = "# 工作规范\n共享内容\n";
    const projectBody = "# 项目专属\n保留项目内容\n";
    fs.writeFileSync(source, section + "# 模板示例\n");
    fs.writeFileSync(target, section + projectBody);
    fs.writeFileSync(path.join(sync, "instruction-projects.json"), JSON.stringify({
        version: 1, projects: [{ name: "示例项目", type: "code", path: target }],
    }));
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => root } },
    }, { fixtureDir: root, notices: [], settings: { codeSource: "模板.md" } });
    const find = predicate => findElements(plugin.body, predicate);
    const button = label => {
        const [item] = find(node => node.tag === "button" && node.textContent === label);
        assert.ok(item, label);
        return item;
    };

    await plugin.invoke("sync-instructions");
    await button("建立同步基线").onclick();
    fs.writeFileSync(target, section + "\n" + projectBody);
    await button("刷新").onclick();
    assert.equal(find(node => node.textContent === "目标已修改").length, 1);

    button("审阅").onclick();
    const [emptyLine] = find(node => node.textContent === "（空行）");
    assert.ok(emptyLine);
    const [checkbox] = findElements(emptyLine.parent, node => node.type === "checkbox");
    assert.equal(checkbox.checked, true);
    checkbox.checked = false;
    checkbox.onchange();
    await button("写回模板与项目").onclick();
    await new Promise(resolve => setImmediate(resolve));
    button("关闭").onclick();
    assert.equal(fs.readFileSync(target, "utf8"), section + projectBody);
    assert.equal(find(node => node.textContent === "已同步").length, 1);
    await plugin.closeWorkspace();
});

test("用户级、Work 和 Code 只显示可用操作，差异按钮顺序和推荐规则一致", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agents-sync-actions-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sync = path.join(root, ".obsidian", "plugins", "agents-manager", "sync");
    fs.mkdirSync(sync, { recursive: true });
    const sourcePath = path.join(root, "模板.md");
    const original = "# 规范\n原文\n# 示例\n";
    const localEdit = original.replace("原文", "目标修改");
    const sourceEdit = original.replace("原文", "来源修改");
    fs.writeFileSync(sourcePath, original);
    const projects = ["work", "code"].map(type => ({ type, name: type, path: path.join(root, type + ".md") }));
    const targets = [{ name: "用户工具", path: path.join(root, "user.md") }, ...projects];
    fs.writeFileSync(path.join(sync, "instruction-projects.json"), JSON.stringify({ version: 1, projects }));
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => root } },
    }, { fixtureDir: root, notices: [], settings: {
        userSource: "模板.md", workSource: "模板.md", codeSource: "模板.md", targets: { 用户工具: targets[0].path }
    } });
    await plugin.invoke("sync-instructions");
    function actionsOf({ name }) {
        const [title] = findElements(plugin.body, node => node.textContent === name);
        const buttons = findElements(title.parent.parent, node => node.tag === "button");
        assert.ok(buttons.some(b => b.textContent === "×"), name);
        return buttons.filter(b => b.textContent !== "×");
    }
    function checkActions(expected, recommended) {
        for (const target of targets) {
            const actions = actionsOf(target);
            const label = b => b.getAttribute("aria-label") || b.textContent;
            assert.deepEqual(actions.map(label), expected, target.name);
            assert.deepEqual(actions.filter(b => b.className === "mod-cta").map(label), recommended ? [recommended] : [], target.name);
            assert.ok(actions.every(b => !b.disabled), target.name);
        }
    }
    const refresh = () => findElements(plugin.body, node => node.tag === "button" && node.textContent === "刷新")[0].onclick();
    const differences = ["回收", "分发", "审阅"];
    checkActions(["创建目标文件"], "创建目标文件");
    for (const target of targets) fs.writeFileSync(target.path, localEdit);
    await refresh();
    checkActions(differences, "审阅");
    const tooltipsFor = (source, target) => [
        `将${target}写回${source}。`,
        `用${source}覆盖${target}。`,
        `逐行选择要保留的内容，预览后更新${source}和${target}。`
    ];
    const projectContent = "目标项目文件的工作规范区块";
    assert.deepEqual(actionsOf(targets[0]).map(b => b.title),
        tooltipsFor("用户指令源笔记的正文", "目标 Harness 的用户级指令文件正文"));
    assert.deepEqual(actionsOf(projects[0]).map(b => b.title),
        tooltipsFor("「Work 类型模板」的工作规范区块", projectContent));
    assert.deepEqual(actionsOf(projects[1]).map(b => b.title),
        tooltipsFor("「Code 类型模板」的工作规范区块", projectContent));
    for (const target of targets) fs.writeFileSync(target.path, original);
    await refresh();
    checkActions(["建立同步基线"], "建立同步基线");
    for (const target of targets) await actionsOf(target)[0].onclick();
    checkActions([]);

    fs.writeFileSync(sourcePath, sourceEdit);
    await refresh();
    checkActions(differences, "分发");
    for (const target of targets) fs.writeFileSync(target.path, localEdit);
    await refresh();
    checkActions(differences, "审阅");
    fs.writeFileSync(sourcePath, original);
    await refresh();
    checkActions(differences, "回收");
    for (const target of targets) fs.unlinkSync(target.path);
    await refresh();
    checkActions(["创建目标文件"], "创建目标文件");
    for (const target of targets) await actionsOf(target)[0].onclick();
    checkActions([]);

    for (const project of projects) fs.writeFileSync(project.path, "缺少一级标题\n");
    await refresh();
    for (const project of projects) assert.deepEqual(actionsOf(project), []);
    await plugin.closeWorkspace();
});

test("设置页直接展示两组设置，保存时清理旧 GitHub 凭据字段并保留技能分发目标", async () => {
    const saved = [];
    const notices = [];
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skill-settings-"));
    try {
        const app = { vault: { adapter: { getBasePath: () => fixtureDir }, getMarkdownFiles: () => [] } };
        const { plugin } = await loadPlugin(app, {
            notices, save: value => saved.push(value),
            settings: { githubCredentialVariable: "TEST_GH_TOKEN" },
        });
        assert.deepEqual({ ...plugin.settings.skillUserTargets }, {
            Claude: "~/.claude/skills",
        });
        assert.deepEqual({ ...plugin.settings.skillProjectTargets }, { Claude: ".claude/skills" });
        assert.equal(Object.hasOwn(plugin.settings, "githubCredentialVariable"), false);

        const tab = plugin.settingTab;
        const root = tab.containerEl = new Element("div");
        tab.display();
        const nodes = predicate => findElements(root, predicate);
        const fields = label => nodes(el => el.getAttribute("aria-label") === label);
        assert.deepEqual(nodes(el => el.tag === "h3").map(el => el.textContent), ["AI 总结笔记", "模型设置"]);
        assert.equal(nodes(el => el.tag === "details").length, 0);
        assert.equal(fields("技能目录").length, 0);
        assert.equal(fields("相对技能目录").length, 0);
        assert.equal(fields("GitHub 凭据环境变量名").length, 0);
        const summaryPrompt = fields("总结提示词")[0];
        summaryPrompt.value = "模板.md";
        await summaryPrompt.onchange();

        assert.equal(saved.length, 1);
        assert.deepEqual({ ...saved[0].skillUserTargets }, { Claude: "~/.claude/skills" });
        assert.deepEqual({ ...saved[0].skillProjectTargets }, { Claude: ".claude/skills" });
        assert.equal(Object.hasOwn(saved[0], "githubCredentialVariable"), false);
        assert.deepEqual(notices, []);
    } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
});

test("指令同步第一级可在页面内添加与移出用户指令目标", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-layer1-targets-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const homeDir = path.join(fixtureDir, "home");
    const codexTarget = path.join(homeDir, ".codex", "AGENTS.md");
    const customTarget = path.join(homeDir, "custom.md");
    fs.mkdirSync(vaultRoot, { recursive: true });
    fs.writeFileSync(path.join(vaultRoot, "用户指令.md"), "用户指令内容\n", "utf8");
    fs.mkdirSync(path.dirname(codexTarget), { recursive: true });
    fs.writeFileSync(codexTarget, "旧目标内容\n", "utf8");

    const saved = [];
    const notices = [];
    let choices = [];
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices,
        save: value => saved.push(value),
        menu: items => { choices = items; },
        settings: {
            userSource: "用户指令.md",
            targets: {},
        },
    });

    const instructionsHost = () => plugin.body.children[0].children[0].children[1].children[0];
    const buttonIn = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const hit = findElements(instructionsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(hit.length > 0, label);
        return hit[0];
    };
    const removeButton = (name) => findElements(instructionsHost(), node => node.getAttribute("aria-label") === "移出 " + name);

    await plugin.invoke("sync-instructions");
    assert.ok(findElements(instructionsHost(), n => n.textContent?.includes("尚未添加用户指令目标，可点击上方「添加目标」选择要分发的工具。")).length > 0);
    assert.equal(buttonIn("添加目标").disabled, false);

    // 打开菜单并添加 Codex
    buttonIn("添加目标").onclick();
    assert.equal(choices.length, 6);
    assert.equal(choices[0].title, "Codex");
    await choices[0].action();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].targets.Codex, "~/.codex/AGENTS.md");
    assert.equal(notices.at(-1), "已添加用户指令目标：Codex");
    assert.equal(removeButton("Codex").length, 1);

    // 取消移出保留目标；确认移出后持久化删除且不删文件
    const cancelRemove = removeButton("Codex")[0].onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("将把 Codex 从用户指令分发列表移出")).length > 0);
    buttonIn("取消").onclick();
    await cancelRemove;
    assert.equal(removeButton("Codex").length, 1);

    const confirmRemove = removeButton("Codex")[0].onclick();
    await tick();
    buttonIn("移出列表").onclick();
    await confirmRemove;
    await tick();
    assert.equal(saved.at(-1).targets.Codex, undefined);
    assert.equal(fs.existsSync(codexTarget), true);
    assert.equal(notices.at(-1), "已将 Codex 移出用户指令分发列表（目标文件未改动）。");
    assert.equal(removeButton("Codex").length, 0);

    // 添加全部 6 个内置目标后「添加目标」置灰，同时保留已有自定义目标
    plugin.plugin.settings.targets = { 自定义: "~/custom.md" };
    fs.writeFileSync(customTarget, "自定义内容\n", "utf8");
    await buttonIn("刷新").onclick();
    assert.equal(removeButton("自定义").length, 1);

    for (let i = 0; i < 6; i++) {
        buttonIn("添加目标").onclick();
        assert.ok(choices.length > 0);
        await choices[0].action();
    }
    assert.equal(buttonIn("添加目标").disabled, true);
    assert.equal(removeButton("自定义").length, 1);

    await plugin.closeWorkspace();
});

test("技能管理可在页面内弹窗维护用户级与项目级分发目标并校验输入", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skills-targets-modal-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const otherProjRoot = path.join(fixtureDir, "other-proj");

    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    write(path.join(userSkillsRoot, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: 示例\n---\n");
    write(path.join(vaultRoot, ".agents", "skills", "vault-skill", "SKILL.md"), "---\nname: vault-skill\ndescription: 仓库技能\n---\n");
    write(path.join(otherProjRoot, "AGENTS.md"), "# 规范\n规则\n# 项目\n其他\n");
    write(path.join(otherProjRoot, ".agents", "skills", "other-skill", "SKILL.md"), "---\nname: other-skill\ndescription: 其他\n---\n");
    write(path.join(syncDir, "instruction-projects.json"), JSON.stringify({
        version: 1,
        projects: [{ name: "其他项目", type: "work", path: path.join(otherProjRoot, "AGENTS.md") }],
    }));

    const saved = [];
    const notices = [];
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot }, getName: () => "当前仓库" },
    }, {
        fixtureDir,
        notices,
        save: value => saved.push(value),
    });

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const currentModal = () => plugin.body.children.at(-1);
    const sButton = (label, index = 0) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[index] || hit[0];
        }
        const hit = findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(hit.length > index, label);
        return hit[index];
    };
    const modalFields = (label) => findElements(currentModal(), node => node.getAttribute("aria-label") === label);

    await plugin.invoke("manage-skills");

    // 1. 用户级管理分发目标：校验相对路径与重复工具名，成功后刷新，清空后展示新空态提示
    sButton("管理分发目标").onclick();
    assert.ok(findElements(currentModal(), n => n.textContent?.includes("管理用户级技能分发目标")).length > 0);
    sButton("添加目标").onclick();
    modalFields("工具名称")[1].value = "Claude";
    modalFields("技能目录")[1].value = "~/dup-claude";
    await sButton("保存").onclick();
    assert.equal(saved.length, 0);
    assert.equal(modalFields("工具名称")[1].getAttribute("aria-invalid"), "true");

    modalFields("工具名称")[1].value = "CustomTool";
    modalFields("技能目录")[1].value = "relative/path";
    await sButton("保存").onclick();
    assert.equal(saved.length, 0);
    assert.equal(modalFields("技能目录")[1].getAttribute("aria-invalid"), "true");

    modalFields("技能目录")[1].value = "~/custom-skills";
    await sButton("保存").onclick();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].skillUserTargets.CustomTool, "~/custom-skills");
    assert.equal(notices.at(-1), "已更新用户级技能分发目标。");
    assert.ok(findElements(skillsHost(), n => n.textContent?.includes("CustomTool")).length > 0);

    // 清空用户级目标
    sButton("管理分发目标").onclick();
    while (modalFields("工具名称").length) sButton("移除").onclick();
    await sButton("保存").onclick();
    assert.deepEqual({ ...saved.at(-1).skillUserTargets }, {});
    assert.ok(findElements(skillsHost(), n => n.textContent?.includes("尚未配置分发目标，可点击上方「管理分发目标」添加。")).length > 0);

    // 2. 项目级管理分发目标：标明对所有项目生效、拒绝 .agents/skills、保存后对所有项目共同生效
    sButton("当前仓库（1）").onclick();
    sButton("管理分发目标", 1).onclick();
    assert.ok(findElements(currentModal(), n => n.textContent?.includes("管理项目级技能分发目标（对所有项目生效）")).length > 0);
    modalFields("相对技能目录")[0].value = ".agents/skills";
    await sButton("保存").onclick();
    assert.equal(saved.length, 2);
    assert.equal(modalFields("相对技能目录")[0].getAttribute("aria-invalid"), "true");

    modalFields("相对技能目录")[0].value = ".claude/skills";
    sButton("添加目标").onclick();
    modalFields("工具名称")[1].value = "Cursor";
    modalFields("相对技能目录")[1].value = ".cursor/skills";
    await sButton("保存").onclick();
    assert.equal(saved.length, 3);
    assert.equal(saved[2].skillProjectTargets.Cursor, ".cursor/skills");
    assert.equal(notices.at(-1), "已更新项目级技能分发目标（对所有项目生效）。");

    // 切换到「其他项目」也已出现 Cursor 分发目标
    sButton("其他项目（1）").onclick();
    assert.ok(findElements(skillsHost(), n => n.textContent?.includes(".cursor")).length > 0);

    await plugin.closeWorkspace();
});

test("技能管理可新建自建技能和导入 GitHub 技能，支持在空项目创建、拒绝覆盖与撤销", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-create-skill-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
    const vaultRoot = path.join(fixtureDir, "vault");
    const syncRoot = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const project = path.join(fixtureDir, "empty-project");
    const userSkills = path.join(fixtureDir, "home", ".agents", "skills");
    const sourcesPath = path.join(syncRoot, "skills-sources.json");
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(syncRoot, "instruction-projects.json"), JSON.stringify({
        projects: [{ name: "空项目", type: "code", path: path.join(project, "AGENTS.md") }],
    }));
    const sha = "2222222222222222222222222222222222222222";
    let menu;
    let failDownload = false;
    let failSaveSource = false;
    const app = { vault: { adapter: { getBasePath: () => vaultRoot } } };
    const { body, invoke } = await loadPlugin(app, {
        fixtureDir,
        notices: [],
        menu: items => { menu = items; },
        filesystem: {
            ...fs,
            renameSync(from, to) {
                if (failSaveSource && to === sourcesPath) throw new Error("模拟来源保存失败");
                return fs.renameSync(from, to);
            },
        },
        async fetch(url) {
            if (url.includes("/commits?")) return { ok: true, json: async () => [{ sha }] };
            if (url.includes("/git/trees/")) {
                return { ok: true, json: async () => ({
                    tree: [{ type: "blob", sha: "blob-md", path: "skills/imported-skill/SKILL.md" }],
                }) };
            }
            assert.match(url, /raw\.githubusercontent\.com\/owner\/repo\/.+\/skills\/imported-skill\/SKILL\.md$/);
            if (failDownload) return { ok: false, status: 503, text: async () => "" };
            return { ok: true, arrayBuffer: async () => Buffer.from("---\nname: imported-skill\ndescription: 导入的技能。\n---\n") };
        },
    });
    const find = predicate => findElements(body, predicate);
    const button = label => find(node => node.tag === "button" && node.textContent === label).at(-1);
    const field = label => find(node => node.getAttribute("aria-label") === label).at(-1);
    const open = kind => {
        find(node => node.tag === "button" && node.textContent === "新建技能")[0].onclick();
        assert.deepEqual(menu.map(item => item.title), ["自建", "GitHub", "ClawHub"]);
        menu.find(item => item.title === kind).action();
    };
    await invoke("manage-skills");
    open("自建");
    button("取消").onclick();
    assert.equal(fs.existsSync(userSkills), false);

    open("自建");
    const name = field("技能名称");
    name.value = "my-skill";
    name.oninput();
    const editor = find(node => node.tag === "textarea")[0];
    assert.match(editor.value, /name: my-skill/);
    editor.value = editor.value.replace("description: ", "description: 自建技能。");
    await button("保存").onclick();
    assert.match(fs.readFileSync(path.join(userSkills, "my-skill", "SKILL.md"), "utf8"), /description: 自建技能/);
    assert.equal(field("类型").value, "self");
    await button("撤销上次操作").onclick();
    assert.equal(fs.existsSync(userSkills), false);

    const url = "https://github.com/owner/repo/tree/main/skills/imported-skill";
    const dir = path.join(project, ".agents", "skills", "imported-skill");
    open("GitHub");
    const destination = field("范围");
    destination.value = destination.children.find(option => option.textContent === "空项目").value;
    field("GitHub 上游地址").value = url;
    failDownload = true;
    await button("导入").onclick();
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(sourcesPath), false);
    assert.equal(find(node => node.textContent?.includes("HTTP 503")).length, 1);
    failDownload = false;
    failSaveSource = true;
    await button("导入").onclick();
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(sourcesPath), false);
    assert.equal(find(node => node.textContent?.includes("模拟来源保存失败")).length, 1);
    failSaveSource = false;
    await button("导入").onclick();
    const imported = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assert.match(imported, /name: imported-skill/);
    assert.equal(field("类型").value, "github");
    assert.equal(find(node => node.textContent === "空项目（1）").length, 1);
    assert.equal(Object.values(JSON.parse(fs.readFileSync(sourcesPath, "utf8")).skills)[0].commit, sha);

    open("GitHub");
    const existingScope = field("范围");
    existingScope.value = existingScope.children.find(option => option.textContent === "空项目").value;
    field("GitHub 上游地址").value = url;
    await button("导入").onclick();
    assert.equal(find(node => node.textContent?.includes("目标路径已存在内容")).length, 1);
    assert.equal(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"), imported);
    button("取消").onclick();
    await button("撤销上次操作").onclick();
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(sourcesPath), false);
});

test("ClawHub 可通过新建技能导入、检查并直接更新，撤销恢复旧版与本地内容", async t => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-clawhub-skill-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
    const vault = path.join(fixtureDir, "vault");
    const directory = path.join(fixtureDir, "home", ".agents", "skills", "claw-demo");
    const markdown = path.join(directory, "SKILL.md");
    const sourcesPath = path.join(vault, ".obsidian", "plugins", "agents-manager", "sync", "skills-sources.json");
    const readSource = () => JSON.parse(fs.readFileSync(sourcesPath, "utf8")).skills["user/claw-demo"];
    const frontmatter = "---\nname: claw-demo\ndescription: 测试技能\n---\n";
    let menu;
    let latestVersion = "1.0.0";
    let publisher = "demo-publisher";
    let invalidArchive = false;
    const archives = {
        "1.0.0": storedZip({ "SKILL.md": frontmatter + "旧版", "assets/old.txt": "旧文件",
            "agents/openai.yaml": "专用配置", "_meta.json": "ClawHub 元数据" }),
        "2.1.0": storedZip({ "SKILL.md": frontmatter + "新版", "README.md": "使用说明" }),
    };
    const plugin = await loadPlugin({ vault: { adapter: { getBasePath: () => vault } } }, {
        fixtureDir, notices: [], menu: items => { menu = items; },
        async fetch(url) {
            const request = new URL(url);
            assert.equal(request.origin, "https://clawhub.ai");
            assert.equal(request.searchParams.get("ownerHandle"), "demo-publisher");
            if (request.pathname === "/api/v1/skills/claw-demo") {
                return Response.json({ owner: { handle: publisher }, latestVersion: { version: latestVersion } });
            }
            assert.equal(request.pathname, "/api/v1/download");
            assert.equal(request.searchParams.get("slug"), "claw-demo");
            assert.equal(request.searchParams.get("version"), latestVersion);
            const bytes = invalidArchive ? storedZip({ "../outside.txt": "范围外文件", "SKILL.md": frontmatter }) : archives[latestVersion];
            return new Response(bytes, { headers: { "Content-Type": "application/zip" } });
        },
    });
    const find = predicate => findElements(plugin.body, predicate);
    const button = label => find(node => node.tag === "button" && node.textContent === label).at(-1);
    const field = label => find(node => node.getAttribute("aria-label") === label).at(-1);
    await plugin.invoke("manage-skills");
    button("新建技能").onclick();
    menu.find(item => item.title === "ClawHub").action();
    field("ClawHub 技能链接").value = "https://clawhub.ai/demo-publisher/skills/claw-demo?ref=share";
    publisher = "wrong-publisher";
    await button("导入").onclick();
    assert.equal(fs.existsSync(directory), false);
    assert.equal(fs.existsSync(sourcesPath), false);
    assert.ok(find(node => node.textContent?.includes("发布者与链接不一致")).length);
    publisher = "demo-publisher";
    invalidArchive = true;
    await button("导入").onclick();
    assert.equal(fs.existsSync(directory), false);
    assert.equal(fs.existsSync(sourcesPath), false);
    assert.ok(find(node => node.textContent?.includes("outside.txt")).length);
    invalidArchive = false;
    await button("导入").onclick();
    assert.equal(plugin.plugin.modals.size, 0);
    assert.equal(field("类型").value, "clawhub");
    assert.equal(readSource().url, "https://clawhub.ai/demo-publisher/skills/claw-demo");
    assert.equal(readSource().version, "1.0.0");
    assert.equal(fs.readFileSync(markdown, "utf8"), frontmatter + "旧版");
    for (const rel of ["_meta.json", "agents/openai.yaml"]) assert.ok(!fs.existsSync(path.join(directory, rel)));

    fs.writeFileSync(markdown, frontmatter + "本地调整");
    latestVersion = "2.1.0";
    await button("检查更新").onclick();
    assert.ok(find(node => node.textContent === "发现新版本：2.1.0").length);
    await button("更新").onclick();
    assert.equal(plugin.plugin.modals.size, 0);
    assert.equal(readSource().version, "2.1.0");
    assert.equal(fs.readFileSync(markdown, "utf8"), frontmatter + "新版");
    assert.equal(fs.readFileSync(path.join(directory, "README.md"), "utf8"), "使用说明");
    assert.equal(fs.existsSync(path.join(directory, "assets", "old.txt")), false);

    await button("撤销上次操作").onclick();
    assert.equal(readSource().version, "1.0.0");
    assert.equal(fs.readFileSync(markdown, "utf8"), frontmatter + "本地调整");
    assert.equal(fs.readFileSync(path.join(directory, "assets", "old.txt"), "utf8"), "旧文件");
    assert.equal(fs.existsSync(path.join(directory, "README.md")), false);
    await plugin.closeWorkspace();
});

test("技能管理支持工作区切换、检查、自建编辑、逐个分发、整目录转换及 GitHub 更新与撤销", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skills-e2e-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const claudeUserSkills = path.join(homeDir, ".claude", "skills");
    const customToolUserSkills = path.join(homeDir, ".custom-tool", "skills");

    const projARoot = path.join(fixtureDir, "proj-a");
    const projBRoot = path.join(fixtureDir, "proj-b");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    write(path.join(vaultRoot, "用户指令.md"), "用户规则\n");
    write(path.join(vaultRoot, "Work模板.md"), "# 规范\n工作规则\n# 示例\n示例\n");
    write(path.join(vaultRoot, "Code模板.md"), "# 规范\n代码规则\n# 示例\n示例\n");
    write(path.join(projARoot, "AGENTS.md"), "# 规范\n工作规则\n# 项目\nA\n");
    write(path.join(projBRoot, "AGENTS.md"), "# 规范\n代码规则\n# 项目\nB\n");
    write(path.join(syncDir, "instruction-projects.json"), JSON.stringify({
        version: 1,
        projects: [
            { name: "项目A", type: "work", path: path.join(projARoot, "AGENTS.md") },
            { name: "项目B", type: "code", path: path.join(projBRoot, "AGENTS.md") },
        ],
    }));

    // 用户级技能与忽略项
    const alphaSkillMd = path.join(userSkillsRoot, "alpha-skill", "SKILL.md");
    write(alphaSkillMd, "---\nname: alpha-skill\ndescription: Alpha 技能说明。\n---\n\n# Alpha\n初始正文\n");
    write(path.join(userSkillsRoot, "Bad_Name", "SKILL.md"), "---\nname: wrong-name\n---\n\n# Bad\n");
    write(path.join(userSkillsRoot, "Bad_Name", "agents", "openai.yaml"), "name: bad\n");
    write(path.join(userSkillsRoot, "conflict-skill", "SKILL.md"), "---\nname: conflict-skill\ndescription: 冲突样例。\n---\n");
    write(path.join(userSkillsRoot, "gog", "SKILL.md"), "---\nname: gog\ndescription: Google CLI 技能。\n---\n旧版本\n");
    write(path.join(userSkillsRoot, "gog", "stale.txt"), "待删除旧文件\n");
    write(path.join(userSkillsRoot, ".hidden-dir", "SKILL.md"), "---\nname: hidden\ndescription: ignore\n---\n");
    write(path.join(userSkillsRoot, "not-a-skill", "README.md"), "无 SKILL.md\n");

    // 项目A有技能，项目B为空技能目录（不应显示）
    write(path.join(projARoot, ".agents", "skills", "proj-skill", "SKILL.md"),
        "---\nname: proj-skill\ndescription: 项目A专属技能。\n---\n");
    fs.mkdirSync(path.join(projBRoot, ".agents", "skills"), { recursive: true });

    // Claude 用户级预设为整目录链接；CustomTool 用户级存在冲突实体目录和失效链接
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.mkdirSync(path.dirname(claudeUserSkills), { recursive: true });
    fs.symlinkSync(userSkillsRoot, claudeUserSkills, linkType);

    fs.mkdirSync(path.join(customToolUserSkills, "conflict-skill"), { recursive: true });
    write(path.join(customToolUserSkills, "conflict-skill", "keep.txt"), "不能覆盖\n");
    const danglingTarget = path.join(userSkillsRoot, "old-removed");
    fs.mkdirSync(danglingTarget, { recursive: true });
    fs.symlinkSync(danglingTarget, path.join(customToolUserSkills, "old-removed"), linkType);
    fs.rmSync(danglingTarget, { recursive: true, force: true });

    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const notices = [];
    const previews = [];

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices,
        async renderMarkdown(_app, markdown, container, _sourcePath, component) {
            assert.equal(component.loaded, true);
            previews.push({ markdown, component });
            container.createEl("p", { text: "渲染后的正文" });
        },
        settings: {
            userSource: "用户指令.md",
            workSource: "Work模板.md",
            codeSource: "Code模板.md",
            targets: {},
            skillUserTargets: {
                Claude: "~/.claude/skills",
                CustomTool: "~/.custom-tool/skills",
            },
        },
        async fetch(url, req) {
            const legacy = legacySkillResponse(url, ".agents/skills/gog", {
                "SKILL.md": "---\nname: gog\ndescription: Google CLI 技能。\n---\n旧版本\n",
                "stale.txt": "待删除旧文件\n",
            });
            if (legacy) return legacy;
            assert.equal(req.headers.Authorization, undefined);
            if (url.includes("/commits?")) {
                assert.equal(url.includes("sha="), false);
                assert.equal(url.includes("path=.agents%2Fskills%2Fgog"), true);
                return {
                    ok: true,
                    json: async () => [{
                        sha: "2222222222222222222222222222222222222222",
                        commit: { message: "feat: update gog", committer: { date: "2026-11-26T10:00:00Z" } },
                    }],
                };
            }
            if (url.includes("/git/trees/2222222222222222222222222222222222222222")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: [
                            { type: "blob", path: ".agents/skills/gog/SKILL.md", sha: "blob-md" },
                            { type: "blob", path: ".agents/skills/gog/assets/icon.bin", sha: "blob-bin" },
                            { type: "blob", path: ".agents/skills/gog/.github/workflows/ci.yml", sha: "blob-ci" },
                            { type: "blob", path: ".agents/skills/gog/agents/openai.yaml", sha: "blob-oa" },
                        ],
                    }),
                };
            }
            const rawRoot = "https://raw.githubusercontent.com/openclaw/gogcli/2222222222222222222222222222222222222222/.agents/skills/gog";
            if (url === rawRoot + "/SKILL.md") {
                return {
                    ok: true,
                    arrayBuffer: async () => Buffer.from("---\nname: gog\ndescription: 新版 Google CLI。\n---\n新版本\n"),
                };
            }
            if (url === rawRoot + "/assets/icon.bin") {
                return { ok: true, arrayBuffer: async () => binaryBytes };
            }
            assert.fail("未预期的请求：" + url);
        },
    });

    const button = (label) => {
        const items = findElements(plugin.body, node => node.tag === "button" && node.textContent === label);
        assert.ok(items.length > 0, label);
        return items[0];
    };
    const textIncludes = (snippet) => findElements(plugin.body, node => node.textContent?.includes(snippet));

    // 1. 工具栏和命令共用同一标签页，工具栏保留当前栏目
    const { workspace } = plugin.plugin.app;
    assert.equal(plugin.ribbonActions.length, 1);
    const [ribbon] = plugin.ribbonActions;
    await ribbon.callback();
    const [leaf] = workspace.getLeavesOfType("agents-manager-workspace");
    assert.ok(leaf);
    assert.equal(workspace.revealedLeaf, leaf);
    assert.equal(workspace.activeLeaf, leaf);
    assert.equal(ribbon.title, leaf.view.getDisplayText());
    assert.equal(ribbon.icon, leaf.view.getIcon());
    assert.equal(button("指令同步").getAttribute("aria-selected"), "true");
    assert.equal(button("指令同步").children[0].getAttribute("data-icon"), "refresh-cw");
    assert.match(button("指令同步").style.cssText, /border-bottom-color:var\(--text-accent\)/);
    const [instructionsContent, instructionsFooter] = leaf.view.hosts.instructions.children;
    assert.equal(findElements(instructionsContent, n => n.textContent.startsWith("用户级指令同步整篇正文")).length, 0);
    assert.match(instructionsFooter.children[0].children[1].textContent, /^用户级指令同步整篇正文/);
    const [instructionRecord] = instructionsFooter.children[0].children;
    assert.equal(instructionRecord.children[1].textContent, "撤销上次操作");
    assert.deepEqual(instructionsContent.children[0].children[1].children.map(n => n.textContent), ["刷新"]);
    assert.equal(instructionsFooter.children[1].children.length, 1);

    await plugin.invoke("manage-skills");
    assert.equal(button("技能管理").getAttribute("aria-selected"), "true");
    assert.equal(button("技能管理").children[0].getAttribute("data-icon"), "library");
    assert.doesNotMatch(button("指令同步").style.cssText, /border-bottom-color/);
    workspace.setActiveLeaf(workspace.getLeaf("tab"));
    await ribbon.callback();
    assert.deepEqual(workspace.getLeavesOfType("agents-manager-workspace"), [leaf]);
    assert.equal(workspace.revealedLeaf, leaf);
    assert.equal(workspace.activeLeaf, leaf);
    assert.equal(button("技能管理").getAttribute("aria-selected"), "true");

    await plugin.invoke("sync-instructions");
    assert.deepEqual(workspace.getLeavesOfType("agents-manager-workspace"), [leaf]);
    assert.equal(button("指令同步").getAttribute("aria-selected"), "true");

    await plugin.invoke("manage-skills");
    assert.deepEqual(workspace.getLeavesOfType("agents-manager-workspace"), [leaf]);
    assert.equal(button("技能管理").getAttribute("aria-selected"), "true");

    // 2. 验证扫描结果：项目A显示，项目B（空）隐藏，.hidden-dir 与 not-a-skill 不显示，规范问题准确报出
    const skillsHost = plugin.body.children[0].children[0].children[1].children[1];
    const skillsTextIncludes = (snippet) => findElements(skillsHost, node => node.textContent?.includes(snippet));
    const sButton = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const inTab = findElements(skillsHost, node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > 0, label);
        return inTab[0];
    };
    assert.ok(skillsTextIncludes("用户级技能（4）").length > 0);
    assert.ok(skillsTextIncludes("项目A（1）").length > 0);
    assert.equal(skillsTextIncludes("项目B").length, 0);
    assert.equal(skillsTextIncludes("hidden-dir").length, 0);
    assert.equal(skillsTextIncludes("not-a-skill").length, 0);
    assert.ok(skillsTextIncludes("name 与目录名不一致（wrong-name）").length > 0);
    assert.ok(skillsTextIncludes("目录名不符合小写 kebab-case").length > 0);
    assert.ok(skillsTextIncludes("缺少 description").length > 0);
    assert.ok(skillsTextIncludes("包含 agents/openai.yaml").length > 0);
    const [skillContent, skillFooter] = skillsHost.children;
    const [operationInfo, skillActions] = skillFooter.children;
    const [skillRecord, skillExplanation] = operationInfo.children;
    assert.equal(findElements(skillContent, n => n.textContent.startsWith("技能来自用户主目录")).length, 0);
    assert.match(skillExplanation.textContent, /^技能来自用户主目录/);
    assert.deepEqual(skillContent.children[0].children[1].children.map(n => n.textContent), ["刷新"]);
    for (const pane of skillContent.children[1].children) {
        const scopeActions = pane.children[0].children[1];
        assert.deepEqual(scopeActions.children.map(n => n.textContent), ["新建技能", "管理分发目标", "检查更新"]);
        assert.equal(scopeActions.children[2].title, "检查所有仓库的 GitHub 和 ClawHub 技能");
    }
    assert.deepEqual(skillActions.children.map(n => n.textContent), ["一键分发"]);
    assert.equal(skillRecord.children[1], sButton("撤销上次操作"));
    const warning = sButton("检查异常（4）");
    assert.equal(warning.parent.children[0].textContent, "Bad_Name");
    const issueDetails = skillsTextIncludes("缺少 description")[0];
    assert.equal(issueDetails.hidden, true);
    warning.onclick();
    assert.equal(warning.getAttribute("aria-expanded"), "true");
    assert.equal(issueDetails.hidden, false);
    warning.onclick();
    assert.equal(warning.getAttribute("aria-expanded"), "false");
    assert.equal(issueDetails.hidden, true);
    const [userTable, projectTable] = findElements(skillsHost, node => node.tag === "table");
    assert.match(userTable.style.cssText, /table-layout:fixed/);
    assert.equal(userTable.style.cssText, projectTable.style.cssText);
    const projectHeaders = findElements(projectTable, n => n.tag === "thead")[0].children[0].children;
    assert.deepEqual(projectHeaders.map(header => header.textContent), ["技能", "类型", "操作", "", "Claude"]);
    assert.equal(projectHeaders[3].getAttribute("aria-hidden"), "true");
    assert.equal(projectHeaders[3].colSpan, 1);
    assert.match(projectHeaders[4].style.cssText, /text-align:center/);
    const projectRow = findElements(projectTable, n => n.tag === "tbody")[0].children[0];
    assert.equal(projectRow.children[3].getAttribute("aria-hidden"), "true");
    assert.match(projectRow.children[4].children[0].style.cssText, /justify-content:center/);
    sButton("项目A（1）").onclick();
    assert.equal(userTable.parent.parent.style.display, "none");
    assert.equal(projectTable.parent.parent.style.display, "");
    sButton("用户级技能（4）").onclick();

    // 3. 从技能名称打开渲染正文，铅笔图标进入自建技能编辑
    await sButton("alpha-skill").onclick();
    const [preview] = previews;
    assert.equal(preview.markdown.trim(), "# Alpha\n初始正文");
    const [readingModal] = plugin.plugin.modals;
    assert.equal(readingModal.titleEl.textContent, "查看技能：alpha-skill");
    assert.equal(readingModal.contentEl.children[0].className, "markdown-rendered");
    assert.equal(textIncludes("渲染后的正文").length, 1);
    assert.equal(findElements(readingModal.contentEl, node => ["textarea", "input", "button"].includes(node.tag)).length, 0);
    readingModal.close();
    assert.equal(preview.component.loaded, false);
    const alphaRow = sButton("alpha-skill").closest("tr");
    const editButton = alphaRow.children[2].children[0];
    assert.equal(editButton.getAttribute("data-icon"), "pencil");
    assert.equal(editButton.getAttribute("aria-label"), "编辑");
    editButton.onclick();
    const editor = findElements(plugin.body, node => node.tag === "textarea")[0];
    assert.match(editor.value, /初始正文/);
    editor.value = "---\nname: alpha-skill\ndescription: 修改后的 Alpha 说明。\n---\n\n# Alpha\n新版正文\n";
    editor.oninput();
    await sButton("保存").onclick();
    assert.match(read(alphaSkillMd), /新版正文/);
    assert.ok(skillsTextIncludes("修改后的 Alpha 说明。").length > 0);

    await sButton("撤销上次操作").onclick();
    await tick();
    assert.match(read(alphaSkillMd), /初始正文/);

    // 4. 失效链接清理 + 单技能分发 + 取消链接 + 一键分发 + 整目录转换
    assert.ok(skillsTextIncludes("失效链接（1）").length > 0);
    await sButton("清理").onclick();
    assert.equal(fs.lstatSync(path.join(customToolUserSkills, "old-removed"), { throwIfNoEntry: false }), undefined);
    assert.match(skillRecord.children[0].textContent, /^上次操作：清理失效链接 old-removed/);
    assert.equal(instructionRecord.children[0].textContent, "");
    assert.equal(instructionRecord.children[1].disabled, true);
    assert.match(skillExplanation.textContent, /^技能来自用户主目录/);

    const linkSwitch = (name, tool) => findElements(skillsHost, node =>
        node.getAttribute("role") === "switch" && node.getAttribute("aria-label") === name + " 链接到 " + tool)[0];
    const alphaSwitch = () => linkSwitch("alpha-skill", "CustomTool");
    const alphaLink = path.join(customToolUserSkills, "alpha-skill");
    assert.equal(linkSwitch("alpha-skill", "Claude"), undefined);
    assert.equal(linkSwitch("conflict-skill", "CustomTool"), undefined);
    assert.equal(alphaSwitch().getAttribute("aria-checked"), "false");
    await alphaSwitch().onclick();
    assert.ok(fs.lstatSync(alphaLink).isSymbolicLink());
    assert.equal(alphaSwitch().getAttribute("aria-checked"), "true");

    await alphaSwitch().onclick();
    assert.equal(fs.lstatSync(alphaLink, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.existsSync(alphaSkillMd), true);
    assert.equal(alphaSwitch().getAttribute("aria-checked"), "false");

    // 列表打开后目标被占用，打开开关应失败，刷新后该行显示冲突。
    write(alphaLink, "外部文件");
    const staleSwitch = alphaSwitch();
    const failedLink = staleSwitch.onclick();
    await tick();
    assert.equal(staleSwitch.disabled, true);
    assert.equal(staleSwitch.getAttribute("aria-checked"), "false");
    assert.ok(textIncludes("分发失败").length > 0);
    sButton("关闭").onclick();
    await failedLink;
    assert.equal(read(alphaLink), "外部文件");
    assert.equal(alphaSwitch(), undefined);
    fs.unlinkSync(alphaLink);

    await sButton("一键分发").onclick();
    assert.ok(fs.lstatSync(alphaLink).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(projARoot, ".claude", "skills", "proj-skill")).isSymbolicLink());
    // 整目录链接的 Claude 不得向 ~/.agents/skills 内写入循环子链接
    assert.equal(fs.lstatSync(path.join(userSkillsRoot, "alpha-skill", "alpha-skill"), { throwIfNoEntry: false }), undefined);
    // 冲突实体目录保持原样
    assert.equal(read(path.join(customToolUserSkills, "conflict-skill", "keep.txt")), "不能覆盖\n");

    await sButton("撤销上次操作").onclick();
    await tick();
    assert.equal(fs.lstatSync(alphaLink, { throwIfNoEntry: false }), undefined);

    // 整目录链接转为逐个链接并验证撤销及非链接文件保护
    const convertPromise = sButton("转为逐个链接").onclick();
    await tick();
    sButton("确认转换").onclick();
    await convertPromise;
    await tick();
    assert.equal(fs.lstatSync(claudeUserSkills).isSymbolicLink(), false);
    assert.ok(fs.statSync(claudeUserSkills).isDirectory());
    assert.ok(fs.lstatSync(path.join(claudeUserSkills, "alpha-skill")).isSymbolicLink());
    assert.equal(fs.existsSync(alphaSkillMd), true);

    await sButton("撤销上次操作").onclick();
    await tick();
    assert.ok(fs.lstatSync(claudeUserSkills).isSymbolicLink());

    // 再次转换并放入真实文件后，撤销必须拒绝执行以免误删用户文件
    const convertAgain = sButton("转为逐个链接").onclick();
    await tick();
    sButton("确认转换").onclick();
    await convertAgain;
    await tick();
    write(path.join(claudeUserSkills, "user-note.txt"), "用户自建文件");
    const failedUndo = sButton("撤销上次操作").onclick();
    await tick();
    assert.ok(textIncludes("目标目录内存在非软链接的文件或目录").length > 0);
    assert.equal(read(path.join(claudeUserSkills, "user-note.txt")), "用户自建文件");
    sButton("关闭").onclick();
    await failedUndo;

    // 5. GitHub 来源设置（含 @ commit 粘贴格式）、检查更新、直接更新与撤销
    const columns = findElements(skillsHost, node => node.getAttribute("scope") === "col");
    assert.deepEqual(columns.slice(0, 5).map(column => column.textContent), ["技能", "类型", "操作", "Claude", "CustomTool"]);
    const typeFor = name => findElements(skillsHost, node => node.getAttribute("aria-label") === "类型" && node.title === name)[0];
    const modeSelect = typeFor("gog");
    assert.equal(modeSelect.value, "self");
    modeSelect.value = "github";
    await modeSelect.onchange();
    assert.equal(modeSelect.value, "self");
    sButton("取消").onclick();
    modeSelect.value = "github";
    await modeSelect.onchange();
    findElements(plugin.body, node => node.getAttribute("aria-label") === "GitHub 上游地址")[0].value =
        "https://github.com/openclaw/gogcli/tree/1111111111111111111111111111111111111111/.agents/skills/gog @ 1111111111111111111111111111111111111111";
    await sButton("保存").onclick();
    assert.equal(typeFor("gog").value, "github");
    assert.equal(findElements(skillsHost, node => node.tag === "button" && ["编辑", "查看"].includes(node.textContent)).length, 0);
    assert.equal(findElements(skillsHost, node => node.getAttribute("data-icon") === "pencil").length, 5);
    await sButton("gog").onclick();
    assert.equal(previews[1].markdown.trim(), "旧版本");
    [...plugin.plugin.modals][0].close();
    const sourceButtons = findElements(skillsHost, node => node.tag === "button" && node.getAttribute("aria-label") === "修改链接");
    assert.equal(sourceButtons.length, 1);
    const [sourceButton] = sourceButtons;
    assert.equal(sourceButton.textContent, "");
    assert.equal(sourceButton.getAttribute("data-icon"), "pencil");
    assert.equal(sourceButton.title, "修改链接");
    sourceButton.onclick();
    assert.ok(findElements(plugin.body, node => node.tag === "h2" && node.textContent === "修改链接").length > 0);
    sButton("取消").onclick();
    assert.equal(findElements(skillsHost, node => node.tag === "button" && node.textContent === "设置来源").length, 0);
    const gogRow = typeFor("gog").parent.parent;
    const [infoCell, typeCell, actionCell] = gogRow.children;
    const [infoLine] = infoCell.children;
    assert.equal(gogRow.children.length, 5);
    assert.match(infoLine.style.cssText, /display:flex/);
    assert.equal(infoLine.children.length, 1);
    assert.equal(typeFor("gog").parent, typeCell);
    assert.equal(typeFor("gog").className, "dropdown");
    assert.match(typeFor("gog").style.cssText, /font-size:var\(--font-ui-small,13px\)/);
    assert.deepEqual(actionCell.children, [sourceButton]);
    assert.equal(linkSwitch("gog", "CustomTool").closest("td"), gogRow.children[4]);

    await sButton("检查更新").onclick();
    assert.ok(skillsTextIncludes("发现新版本：2222222").length > 0);
    assert.equal(sButton("更新").className, "mod-cta");
    assert.equal(infoLine.children[1], sButton("更新"));
    assert.equal(gogRow.children.length, 5);
    assert.deepEqual(actionCell.children, [sourceButton]);

    const gogMarkdown = path.join(userSkillsRoot, "gog", "SKILL.md");
    const localMarkdown = read(gogMarkdown) + "\n更新前的本地改动\n";
    write(gogMarkdown, localMarkdown);
    await sButton("更新").onclick();
    assert.equal(plugin.plugin.modals.size, 0);
    assert.equal(typeFor("gog").closest("tr").children[0].children[0].children.length, 1);
    assert.match(read(gogMarkdown), /新版 Google CLI/);
    assert.doesNotMatch(read(gogMarkdown), /更新前的本地改动/);
    assert.deepEqual(fs.readFileSync(path.join(userSkillsRoot, "gog", "assets", "icon.bin")), binaryBytes);
    assert.equal(fs.existsSync(path.join(userSkillsRoot, "gog", ".github")), false);
    assert.equal(fs.existsSync(path.join(userSkillsRoot, "gog", "agents", "openai.yaml")), false);
    assert.equal(fs.existsSync(path.join(userSkillsRoot, "gog", "stale.txt")), false);
    const savedSources = JSON.parse(read(path.join(syncDir, "skills-sources.json")));
    assert.equal(savedSources.skills["user/gog"].commit, "2222222222222222222222222222222222222222");

    // 撤销 GitHub 更新，恢复旧文件与旧 commit 基线
    await sButton("撤销上次操作").onclick();
    await tick();
    assert.equal(read(gogMarkdown), localMarkdown);
    assert.equal(read(path.join(userSkillsRoot, "gog", "stale.txt")), "待删除旧文件\n");
    assert.equal(fs.existsSync(path.join(userSkillsRoot, "gog", "assets", "icon.bin")), false);
    const restoredSources = JSON.parse(read(path.join(syncDir, "skills-sources.json")));
    assert.equal(restoredSources.skills["user/gog"].commit, "1111111111111111111111111111111111111111");
    assert.equal(sButton("更新").className, "mod-cta");
    assert.ok(!sButton("更新").disabled);

    await plugin.closeWorkspace();
    assert.equal(plugin.body.children.length, 0);
});


test("技能更新先显示列表，打开时按来源复用一天的结果，手动检查可立即重查", { timeout: 8000 }, async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skill-checks-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
    const vault = path.join(fixtureDir, "vault");
    const vaultSkill = path.join(vault, ".agents", "skills", "vault-skill");
    fs.mkdirSync(vaultSkill, { recursive: true });
    fs.writeFileSync(path.join(vaultSkill, "SKILL.md"), "---\nname: vault-skill\ndescription: 仓库样例\n---\n");
    const sync = path.join(vault, ".obsidian", "plugins", "agents-manager", "sync");
    fs.mkdirSync(sync, { recursive: true });
    const old = "1".repeat(40), latest = "2".repeat(40);
    const skills = {};
    for (const [name, commit] of [["alpha", old], ["beta", latest.slice(0, 7)], ["gamma", ""]]) {
        const dir = path.join(fixtureDir, "home", ".agents", "skills", name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: 样例\n---\n");
        skills["user/" + name] = { kind: "github", url: "https://github.com/example/skill", commit };
    }
    fs.writeFileSync(path.join(sync, "skills-sources.json"), JSON.stringify({ skills }));

    const localStorage = new Map();
    const notices = [];
    let requests = 0, finishRequest;
    const startup = () => loadPlugin({ vault: { adapter: { getBasePath: () => vault } } }, {
        fixtureDir, localStorage, notices,
        fetch(url) {
            assert.match(url, /\/commits\?/);
            requests++;
            return new Promise(resolve => { finishRequest = resolve; });
        },
    });
    const success = () => finishRequest({ ok: true, json: async () => [{ sha: latest }] });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    let plugin = await startup();
    const buttons = label => findElements(plugin.body, node => node.tag === "button" && node.textContent === label);
    const updateSkills = () => buttons("更新").map(button => button.closest("tr").children[1].children[0].title);
    await plugin.invoke("manage-skills");
    assert.equal(requests, 1);
    assert.deepEqual(updateSkills(), []);
    assert.ok(!plugin.plugin.skillsBusy);
    const checkButtons = buttons("检查更新");
    assert.equal(checkButtons.length, 2);
    assert.ok(checkButtons.every(button => !button.disabled));
    const firstCheck = checkButtons[0].onclick();
    assert.ok(checkButtons.every(button => button.disabled));
    assert.deepEqual(buttons("检查中"), checkButtons);
    await checkButtons[1].onclick();
    assert.equal(requests, 1);
    success();
    await firstCheck;
    assert.ok(checkButtons.every(button => !button.disabled));
    assert.deepEqual(buttons("检查更新"), checkButtons);
    assert.deepEqual(updateSkills(), ["alpha", "gamma"]);
    assert.ok(!buttons("更新")[0].disabled);
    assert.ok(findElements(plugin.body, node => node.textContent === "已是最新（2222222）").length);
    assert.ok(findElements(plugin.body, node => node.textContent === "基线未知，最新提交：2222222").length);
    assert.equal(requests, 1);
    assert.equal(localStorage.size, 1);

    await plugin.closeWorkspace();
    plugin = await startup();
    await plugin.invoke("manage-skills");
    assert.equal(requests, 1);
    assert.deepEqual(updateSkills(), ["alpha", "gamma"]);
    const manual = buttons("检查更新")[0].onclick();
    assert.equal(requests, 2);
    finishRequest({ ok: false, status: 429, text: async () => "" });
    await manual;
    assert.deepEqual(updateSkills(), []);
    assert.ok(findElements(plugin.body, node => node.textContent === "检查失败：GitHub 请求过于频繁，请稍后再试。").length);

    await plugin.invoke("manage-skills");
    assert.equal(requests, 3);
    success();
    await tick();
    assert.deepEqual(updateSkills(), ["alpha", "gamma"]);
    await plugin.closeWorkspace();
    const [key, entry] = [...localStorage][0];
    localStorage.set(key, { ...entry, checkedAt: Date.now() - 24 * 60 * 60 * 1000 });
    plugin = await startup();
    await plugin.invoke("manage-skills");
    assert.equal(requests, 4);
    assert.deepEqual(updateSkills(), []);
    success();
    await tick();
    assert.deepEqual(updateSkills(), ["alpha", "gamma"]);
    assert.equal(notices.length, 2);
    assert.equal(fs.existsSync(path.join(sync, "skills-last-operation.json")), false);
    await plugin.closeWorkspace();
});

test("PR 审查回归：并发编辑不回滚外部改动、GitHub 更新保留权限与类型转换且拒绝内部软链接", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-skills-review-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const outsideDir = path.join(fixtureDir, "outside");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const selfMd = path.join(userSkillsRoot, "self-skill", "SKILL.md");
    write(selfMd, "---\nname: self-skill\ndescription: 原说明\n---\n原正文\n");

    const ghDir = path.join(userSkillsRoot, "gh-skill");
    write(path.join(ghDir, "SKILL.md"), "---\nname: gh-skill\ndescription: 旧版\n---\n旧内容\n");
    write(path.join(ghDir, "references"), "原本是普通文件\n");
    write(path.join(ghDir, "nested", "item.md"), "原本在子目录里\n");
    write(path.join(outsideDir, "run.sh"), "外部文件不应被覆盖\n");

    write(path.join(syncDir, "skills-sources.json"), JSON.stringify({
        version: 1,
        skills: {
            "user/gh-skill": {
                kind: "github",
                url: "https://github.com/example/repo/tree/main/gh-skill",
                commit: "1111111111111111111111111111111111111111",
            },
        },
    }));

    const chmodCalls = [];
    const filesystem = {
        ...fs,
        chmodSync(target, mode) {
            chmodCalls.push({ target, mode });
            return fs.chmodSync(target, mode);
        },
    };

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        filesystem,
        notices: [],
        settings: {
            skillUserTargets: {},
            skillProjectTargets: {},
        },
        async fetch(url) {
            const legacy = legacySkillResponse(url, "gh-skill", {
                "SKILL.md": "---\nname: gh-skill\ndescription: 旧版\n---\n旧内容\n",
                "references": "原本是普通文件\n",
                "nested/item.md": "原本在子目录里\n",
            });
            if (legacy) return legacy;
            if (url.includes("/commits?")) {
                return {
                    ok: true,
                    json: async () => [{
                        sha: "3333333333333333333333333333333333333333",
                        commit: { message: "feat: convert types", committer: { date: "2026-11-26T15:00:00Z" } },
                    }],
                };
            }
            if (url.includes("/git/trees/")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: [
                            { type: "blob", path: "gh-skill/SKILL.md", sha: "b1", mode: "100644" },
                            { type: "blob", path: "gh-skill/references/guide.md", sha: "b2", mode: "100644" },
                            { type: "blob", path: "gh-skill/nested", sha: "b3", mode: "100644" },
                            { type: "blob", path: "gh-skill/scripts/run.sh", sha: "b4", mode: "100755" },
                        ],
                    }),
                };
            }
            if (url.endsWith("/gh-skill/SKILL.md")) return { ok: true, arrayBuffer: async () => Buffer.from("---\nname: gh-skill\ndescription: 新版\n---\n新内容\n") };
            if (url.endsWith("/gh-skill/references/guide.md")) return { ok: true, arrayBuffer: async () => Buffer.from("新目录内指南\n") };
            if (url.endsWith("/gh-skill/nested")) return { ok: true, arrayBuffer: async () => Buffer.from("新普通文件\n") };
            if (url.endsWith("/gh-skill/scripts/run.sh")) return { ok: true, arrayBuffer: async () => Buffer.from("#!/bin/sh\necho ok\n") };
            assert.fail("未预期的请求：" + url);
        },
    });

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const sButton = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const inTab = findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > 0, label);
        return inTab[0];
    };

    await plugin.invoke("manage-skills");

    // 1. 并发编辑：前置检查失败绝不能用旧内容覆盖外部修改，也不残留 pending 记录
    findElements(sButton("self-skill").closest("tr"), node => node.getAttribute("aria-label") === "编辑")[0].onclick();
    const editor = findElements(plugin.body, node => node.tag === "textarea")[0];
    editor.value = "---\nname: self-skill\ndescription: 弹窗修改\n---\n弹窗内容\n";
    write(selfMd, "---\nname: self-skill\ndescription: 外部最新\n---\n外部最新正文\n");
    const saveFail = sButton("保存").onclick();
    await tick();
    assert.ok(findElements(plugin.body, node => node.textContent?.includes("文件已发生变化")).length > 0);
    sButton("关闭").onclick();
    await saveFail;
    sButton("取消").onclick();
    assert.match(read(selfMd), /外部最新正文/);
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), false);
    assert.equal(fs.existsSync(path.join(syncDir, "skills-last-operation.json")), false);

    // 2. 技能内部存在软链接（指向外部目录）时拒绝 GitHub 更新，外部文件与撤销槽均不受影响
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const scriptsLink = path.join(ghDir, "scripts");
    fs.symlinkSync(outsideDir, scriptsLink, linkType);
    const blockedUpdate = sButton("更新").onclick();
    await tick();
    assert.ok(findElements(plugin.body, node => node.textContent?.includes("技能目录内包含软链接")).length > 0);
    sButton("关闭").onclick();
    await blockedUpdate;
    assert.equal(read(path.join(outsideDir, "run.sh")), "外部文件不应被覆盖\n");
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), false);
    assert.equal(fs.existsSync(path.join(syncDir, "skills-last-operation.json")), false);
    fs.unlinkSync(scriptsLink);

    // 3. 移除阻挡软链接后更新：文件<->目录双向转换成功且脚本保留 0o755 权限，撤销也能反向恢复
    await sButton("更新").onclick();
    assert.equal(read(path.join(ghDir, "references", "guide.md")), "新目录内指南\n");
    assert.equal(read(path.join(ghDir, "nested")), "新普通文件\n");
    assert.equal(read(path.join(ghDir, "scripts", "run.sh")), "#!/bin/sh\necho ok\n");
    const runShChmod = chmodCalls.find(item => item.target === path.join(ghDir, "scripts", "run.sh"));
    assert.equal(runShChmod?.mode, 0o755);
    const opRecord = JSON.parse(read(path.join(syncDir, "skills-last-operation.json")));
    assert.equal(opRecord.afterFiles.find(file => file.rel === "scripts/run.sh").mode, 0o755);

    await sButton("撤销上次操作").onclick();
    await tick();
    assert.equal(read(path.join(ghDir, "references")), "原本是普通文件\n");
    assert.equal(read(path.join(ghDir, "nested", "item.md")), "原本在子目录里\n");
    assert.equal(fs.existsSync(path.join(ghDir, "scripts", "run.sh")), false);

    await plugin.closeWorkspace();
});


test("PR 第二轮审查回归：链接改向撤销提示、源设置变更拦截及测试库隔离用户技能目标", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-round2-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const claudeUserSkills = path.join(homeDir, ".claude", "skills");
    const userTarget = path.join(homeDir, ".codex", "AGENTS.md");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    write(path.join(vaultRoot, "A.md"), "源 A 内容\n");
    write(path.join(vaultRoot, "B.md"), "源 B 内容\n");
    write(userTarget, "目标修改后内容\n");
    write(path.join(userSkillsRoot, "skill-one", "SKILL.md"), "---\nname: skill-one\ndescription: 一号\n---\n");
    const altSkillDir = path.join(fixtureDir, "alt-skill");
    write(path.join(altSkillDir, "SKILL.md"), "---\nname: alt-skill\ndescription: 替代\n---\n");

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: {
            adapter: { getBasePath: () => vaultRoot },
            getAbstractFileByPath: relative => ({ path: relative }),
            async modify(file, text) {
                await fs.promises.writeFile(path.join(vaultRoot, file.path), text);
            },
        },
    }, {
        fixtureDir,
        notices: [],
        settings: {
            userSource: "A.md",
            targets: { Codex: "~/.codex/AGENTS.md" },
            skillUserTargets: { Claude: "~/.claude/skills" },
            skillProjectTargets: {},
        },
    });

    const buttonIn = (rootEl, label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const inTab = findElements(rootEl, node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > 0, label);
        return inTab[0];
    };

    // 1. 打开指令同步后更改 userSource 为 B.md，旧卡片回收/分发/合并必须拒绝写向 B.md
    await plugin.invoke("sync-instructions");
    const instructionsHost = plugin.body.children[0].children[0].children[1].children[0];
    plugin.plugin.settings.userSource = "B.md";
    await buttonIn(instructionsHost, "回收").onclick();
    assert.equal(read(path.join(vaultRoot, "A.md")), "源 A 内容\n");
    assert.equal(read(path.join(vaultRoot, "B.md")), "源 B 内容\n");
    assert.ok(findElements(instructionsHost, n => n.textContent?.includes("源笔记设置已变化")).length > 0);
    await buttonIn(instructionsHost, "审阅").onclick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("源笔记设置已变化")).length > 0);
    buttonIn(instructionsHost, "关闭").onclick();

    // 2. 分发技能后外部把链接改为指向另一技能，撤销须弹确认；取消则保留新链接
    await plugin.invoke("manage-skills");
    const skillsHost = plugin.body.children[0].children[0].children[1].children[1];
    const skillSwitch = findElements(skillsHost, node => node.getAttribute("aria-label") === "skill-one 链接到 Claude")[0];
    await skillSwitch.onclick();
    const linkPath = path.join(claudeUserSkills, "skill-one");
    fs.unlinkSync(linkPath);
    fs.symlinkSync(altSkillDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    const undoAsk = buttonIn(skillsHost, "撤销上次操作").onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("以下目标在操作后又有修改")).length > 0);
    buttonIn(skillsHost, "取消").onclick();
    await undoAsk;
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
    assert.match(fs.readlinkSync(linkPath), /alt-skill/);

    // 3. 校验 create-test-vault 生成的 data.json 显式禁用用户级分发目标（不触碰真实 ~/.claude/skills）
    const scriptText = fs.readFileSync(path.join(__dirname, "..", "scripts", "create-test-vault.mjs"), "utf8");
    assert.match(scriptText, /skillUserTargets:\s*\{\s*\}/);

    await plugin.closeWorkspace();
});


test("PR 第三轮审查回归：拒绝反斜杠逃逸路径、GitHub 撤销软链接预检及整目录转换新增链接确认", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-round3-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const claudeUserSkills = path.join(homeDir, ".claude", "skills");
    const outsideTarget = path.join(fixtureDir, "outside.txt");
    const extraSkillDir = path.join(fixtureDir, "extra-skill");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    write(outsideTarget, "外部安全文件\n");
    write(path.join(extraSkillDir, "SKILL.md"), "---\nname: extra-skill\ndescription: 外部新增\n---\n");

    const ghDir = path.join(userSkillsRoot, "gh-escape");
    write(path.join(ghDir, "SKILL.md"), "---\nname: gh-escape\ndescription: 原版\n---\n原内容\n");
    write(path.join(syncDir, "skills-sources.json"), JSON.stringify({
        version: 1,
        skills: {
            "user/gh-escape": {
                kind: "github",
                url: "https://github.com/example/repo/tree/main/gh-escape",
                commit: "1111111111111111111111111111111111111111",
            },
        },
    }));

    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.mkdirSync(path.dirname(claudeUserSkills), { recursive: true });
    fs.symlinkSync(userSkillsRoot, claudeUserSkills, linkType);

    let badTree = true;
    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices: [],
        settings: {
            skillUserTargets: { Claude: "~/.claude/skills" },
            skillProjectTargets: {},
        },
        async fetch(url) {
            const legacy = legacySkillResponse(url, "gh-escape", {
                "SKILL.md": "---\nname: gh-escape\ndescription: 原版\n---\n原内容\n",
            });
            if (legacy) return legacy;
            if (url.includes("/commits?")) {
                return {
                    ok: true,
                    json: async () => [{
                        sha: "4444444444444444444444444444444444444444",
                        commit: { message: "test", committer: { date: "2026-11-26T15:30:00Z" } },
                    }],
                };
            }
            if (url.includes("/git/trees/")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: badTree
                            ? [
                                { type: "blob", path: "gh-escape/SKILL.md", sha: "s1", mode: "100644" },
                                { type: "blob", path: "gh-escape/..\\..\\outside.txt", sha: "s2", mode: "100644" },
                            ]
                            : [
                                { type: "blob", path: "gh-escape/SKILL.md", sha: "s1", mode: "100644" },
                            ],
                    }),
                };
            }
            if (url.endsWith("/gh-escape/SKILL.md")) {
                return { ok: true, arrayBuffer: async () => Buffer.from("---\nname: gh-escape\ndescription: 新版\n---\n新内容\n") };
            }
            assert.fail("不应下载不安全路径或未预期文件：" + url);
        },
    });

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const sButton = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const inTab = findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > 0, label);
        return inTab[0];
    };

    await plugin.invoke("manage-skills");

    // 1. 拒绝含 Windows 反斜杠逃逸路径的上游更新，外部文件不受影响
    const blockedEscape = sButton("更新").onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("上游包含不安全的文件路径")).length > 0);
    sButton("关闭").onclick();
    await blockedEscape;
    assert.equal(read(outsideTarget), "外部安全文件\n");
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), false);

    // 2. 正常更新后，若目录内被外部放入软链接，撤销前预检拒绝且不残留 pending 文件
    badTree = false;
    await sButton("更新").onclick();
    assert.match(read(path.join(ghDir, "SKILL.md")), /新内容/);
    const nestedLink = path.join(ghDir, "extra-link");
    fs.symlinkSync(extraSkillDir, nestedLink, linkType);
    const blockedUndo = sButton("撤销上次操作").onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("技能目录内包含软链接")).length > 0);
    sButton("关闭").onclick();
    await blockedUndo;
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), false);
    fs.unlinkSync(nestedLink);

    // 3. 整目录转为逐个链接后新增了其他工具的技能链接，撤销须提示确认；取消保留，确认后恢复整目录链接
    const convertAsk = sButton("转为逐个链接").onclick();
    await tick();
    sButton("确认转换").onclick();
    await convertAsk;
    await tick();
    const addedLink = path.join(claudeUserSkills, "extra-skill");
    fs.symlinkSync(extraSkillDir, addedLink, linkType);

    const undoCancel = sButton("撤销上次操作").onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("以下目标在操作后又有修改")).length > 0);
    sButton("取消").onclick();
    await undoCancel;
    assert.ok(fs.lstatSync(addedLink).isSymbolicLink());

    const undoConfirm = sButton("撤销上次操作").onclick();
    await tick();
    sButton("继续撤销").onclick();
    await undoConfirm;
    await tick();
    assert.ok(fs.lstatSync(claudeUserSkills).isSymbolicLink());

    await plugin.closeWorkspace();
});


test("PR 复审回归：拒绝上游软链接条目并正确解析含斜杠分支名", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-round4-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const symlinkSkillDir = path.join(userSkillsRoot, "sym-skill");
    const slashSkillDir = path.join(userSkillsRoot, "slash-skill");
    write(path.join(symlinkSkillDir, "SKILL.md"), "---\nname: sym-skill\ndescription: 原版\n---\n原内容\n");
    write(path.join(slashSkillDir, "SKILL.md"), "---\nname: slash-skill\ndescription: 原分支版\n---\n旧分支内容\n");
    write(path.join(syncDir, "skills-sources.json"), JSON.stringify({
        version: 1,
        skills: {
            "user/sym-skill": {
                kind: "github",
                url: "https://github.com/example/repo/tree/main/sym-skill",
                commit: "1111111111111111111111111111111111111111",
            },
            "user/slash-skill": {
                kind: "github",
                url: "https://github.com/example/repo/tree/feature/new-skill/skills/demo",
                commit: "1111111111111111111111111111111111111111",
            },
        },
    }));

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices: [],
        settings: { skillUserTargets: {}, skillProjectTargets: {} },
        async fetch(url) {
            const legacy = legacySkillResponse(url, "skills/demo", {
                "SKILL.md": "---\nname: slash-skill\ndescription: 原分支版\n---\n旧分支内容\n",
            });
            if (legacy) return legacy;
            if (url.includes("/commits?") && url.includes("path=sym-skill")) {
                return {
                    ok: true,
                    json: async () => [{ sha: "5555555555555555555555555555555555555555", commit: { message: "sym" } }],
                };
            }
            if (url.includes("/git/trees/5555555555555555555555555555555555555555")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: [
                            { type: "blob", path: "sym-skill/SKILL.md", sha: "s1", mode: "100644" },
                            { type: "blob", path: "sym-skill/references/guide.md", sha: "s2", mode: "120000" },
                        ],
                    }),
                };
            }
            if (url.includes("/commits?") && url.includes("sha=feature&")) {
                return { ok: false, status: 404, text: async () => "Not Found" };
            }
            if (url.endsWith("/git/matching-refs/heads/feature")) {
                return {
                    ok: true,
                    json: async () => [
                        { ref: "refs/heads/feature" },
                        { ref: "refs/heads/feature/new-skill" },
                    ],
                };
            }
            if (url.includes("/commits?") && url.includes("sha=feature%2Fnew-skill&path=skills%2Fdemo")) {
                return {
                    ok: true,
                    json: async () => [{ sha: "6666666666666666666666666666666666666666", commit: { message: "slash branch" } }],
                };
            }
            if (url.includes("/git/trees/6666666666666666666666666666666666666666")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: [
                            { type: "blob", path: "skills/demo/SKILL.md", sha: "d1", mode: "100644" },
                        ],
                    }),
                };
            }
            if (url.endsWith("/skills/demo/SKILL.md")) {
                return { ok: true, arrayBuffer: async () => Buffer.from("---\nname: slash-skill\ndescription: 新分支版\n---\n新分支内容\n") };
            }
            assert.fail("未预期的请求：" + url);
        },
    });

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const sButtons = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit;
        }
        return findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
    };

    await plugin.invoke("manage-skills");

    // 1. slash-skill 排在 sym-skill 之前（alphabetical）：先验证含斜杠分支可正确检查和更新
    await sButtons("检查更新")[0].onclick();
    await sButtons("更新")[0].onclick();
    assert.match(read(path.join(slashSkillDir, "SKILL.md")), /新分支内容/);
    const sources = JSON.parse(read(path.join(syncDir, "skills-sources.json")));
    assert.equal(sources.skills["user/slash-skill"].commit, "6666666666666666666666666666666666666666");

    // 2. sym-skill 上游含 120000 软链接条目时拒绝更新，本地文件与基线均不变
    const [symUpdate] = sButtons("更新");
    assert.equal(symUpdate.closest("tr"), sButtons("sym-skill")[0].closest("tr"));
    const blockedSym = symUpdate.onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("不支持的软链接条目")).length > 0);
    sButtons("关闭")[0].onclick();
    await blockedSym;
    assert.match(read(path.join(symlinkSkillDir, "SKILL.md")), /原内容/);
    const afterSources = JSON.parse(read(path.join(syncDir, "skills-sources.json")));
    assert.equal(afterSources.skills["user/sym-skill"].commit, "1111111111111111111111111111111111111111");

    await plugin.closeWorkspace();
});


test("PR 复审第二轮回归：中断恢复确认外部修改、重复目标路径一键分发去重与冲突隔离", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-round5-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const sharedDir = path.join(homeDir, ".shared-skills");
    const uniqueDir = path.join(homeDir, ".unique-skills");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const selfMd = path.join(userSkillsRoot, "demo-skill", "SKILL.md");
    write(selfMd, "---\nname: demo-skill\ndescription: 外部编辑后内容\n---\n外部最新内容\n");
    write(path.join(syncDir, "skills-pending-operation.json"), JSON.stringify({
        type: "edit-skill",
        label: "编辑 demo-skill",
        path: selfMd,
        before: "---\nname: demo-skill\ndescription: 旧内容\n---\n旧正文\n",
        after: "---\nname: demo-skill\ndescription: 中断写入\n---\n中断内容\n",
    }));

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices: [],
        settings: {
            skillUserTargets: {
                ToolA: "~/.shared-skills",
                ToolB: "~/.shared-skills",
                ToolC: "~/.unique-skills",
            },
            skillProjectTargets: {},
        },
    });

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const sButton = (label) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[0];
        }
        const inTab = findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > 0, label);
        return inTab[0];
    };

    await plugin.invoke("manage-skills");

    // 1. 存在 pending 中断记录但文件已被外部修改时，撤销必须先确认；取消则保留外部修改
    const cancelPending = sButton("撤销上次操作").onclick();
    await tick();
    assert.ok(findElements(plugin.body, n => n.textContent?.includes("以下目标在操作后又有修改")).length > 0);
    sButton("取消").onclick();
    await cancelPending;
    assert.match(read(selfMd), /外部最新内容/);
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), true);

    const confirmPending = sButton("撤销上次操作").onclick();
    await tick();
    sButton("继续撤销").onclick();
    await confirmPending;
    await tick();
    assert.match(read(selfMd), /旧正文/);
    assert.equal(fs.existsSync(path.join(syncDir, "skills-pending-operation.json")), false);

    // 2. 两个工具共用 ~/.shared-skills 时，一键分发按路径去重只建一次，不因 EEXIST 回滚 ToolC
    await sButton("一键分发").onclick();
    assert.ok(fs.lstatSync(path.join(sharedDir, "demo-skill")).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(uniqueDir, "demo-skill")).isSymbolicLink());

    await plugin.closeWorkspace();
});

test("技能管理自动纳入当前 Obsidian 仓库技能，支持去重、分发与来源兼容", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-vault-skills-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    const vaultRoot = path.join(fixtureDir, "vault-dir");
    const syncDir = path.join(vaultRoot, ".obsidian", "plugins", "agents-manager", "sync");
    const projRoot = path.join(fixtureDir, "other-proj");
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
    };
    const read = (file) => fs.readFileSync(file, "utf8");

    write(path.join(userSkillsRoot, "user-skill", "SKILL.md"), "---\nname: user-skill\ndescription: 用户技能\n---\n");
    write(path.join(projRoot, "AGENTS.md"), "# 规范\n规则\n# 项目\n其他项目\n");
    write(path.join(projRoot, ".agents", "skills", "proj-skill", "SKILL.md"), "---\nname: proj-skill\ndescription: 项目技能\n---\n");
    write(path.join(syncDir, "instruction-projects.json"), JSON.stringify({
        version: 1,
        projects: [{ name: "其他项目", type: "work", path: path.join(projRoot, "AGENTS.md") }],
    }));

    const vaultSkillMd = path.join(vaultRoot, ".agents", "skills", "vault-skill", "SKILL.md");
    write(vaultSkillMd, "---\nname: vault-skill\ndescription: 仓库技能旧说明\n---\n\n# Vault\n旧内容\n");
    const vaultGhDir = path.join(vaultRoot, ".agents", "skills", "vault-gh");
    write(path.join(vaultGhDir, "SKILL.md"), "---\nname: vault-gh\ndescription: 仓库 GitHub 旧版\n---\n旧版\n");

    const canonVaultRoot = process.platform === "win32" ? path.resolve(vaultRoot).toLowerCase() : path.resolve(vaultRoot);
    write(path.join(syncDir, "skills-sources.json"), JSON.stringify({
        version: 1,
        skills: {
            [canonVaultRoot + "/vault-gh"]: {
                kind: "github",
                url: "https://github.com/example/repo/tree/main/.agents/skills/vault-gh",
                commit: "1111111111111111111111111111111111111111",
            },
        },
    }));

    let vaultDisplayName = "知识库名称";
    const fetchOpts = {
        fixtureDir,
        notices: [],
        settings: {
            skillUserTargets: {},
            skillProjectTargets: { Claude: ".claude/skills" },
        },
        async fetch(url) {
            const legacy = legacySkillResponse(url, ".agents/skills/vault-gh", {
                "SKILL.md": "---\nname: vault-gh\ndescription: 仓库 GitHub 旧版\n---\n旧版\n",
            });
            if (legacy) return legacy;
            if (url.includes("/commits?")) {
                return {
                    ok: true,
                    json: async () => [{ sha: "7777777777777777777777777777777777777777", commit: { message: "feat: vault gh" } }],
                };
            }
            if (url.includes("/git/trees/7777777777777777777777777777777777777777")) {
                return {
                    ok: true,
                    json: async () => ({
                        truncated: false,
                        tree: [{ type: "blob", path: ".agents/skills/vault-gh/SKILL.md", sha: "v1", mode: "100644" }],
                    }),
                };
            }
            if (url.endsWith("/.agents/skills/vault-gh/SKILL.md")) {
                return { ok: true, arrayBuffer: async () => Buffer.from("---\nname: vault-gh\ndescription: 仓库 GitHub 新版\n---\n新版\n") };
            }
            assert.fail("未预期的请求：" + url);
        },
    };

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: {
            adapter: { getBasePath: () => vaultRoot },
            getName: () => vaultDisplayName,
        },
    }, fetchOpts);

    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const sButton = (label, index = 0) => {
        for (const modal of plugin.body.children.slice(1).reverse()) {
            const hit = findElements(modal, node => node.tag === "button" && node.textContent === label);
            if (hit.length) return hit[index] || hit[0];
        }
        const inTab = findElements(skillsHost(), node => node.tag === "button" && node.textContent === label);
        assert.ok(inTab.length > index, label);
        return inTab[index];
    };
    const tick = () => new Promise(resolve => setImmediate(resolve));

    // 1. 顺序检查：用户级技能 -> 当前仓库（取 vault.getName()） -> 其他已登记项目
    await plugin.invoke("manage-skills");
    const tabTexts = findElements(skillsHost(), node => node.tag === "button" && /（\d+）$/.test(node.textContent)).map(n => n.textContent);
    assert.deepEqual(tabTexts, ["用户级技能（1）", "知识库名称（2）", "其他项目（1）"]);

    // 2. 当前仓库自建编辑、GitHub 更新与按项目级目标一键分发 + 撤销
    sButton("知识库名称（2）").onclick();
    findElements(sButton("vault-skill").closest("tr"), node => node.getAttribute("aria-label") === "编辑")[0].onclick();
    const editor = findElements(plugin.body, node => node.tag === "textarea")[0];
    editor.value = "---\nname: vault-skill\ndescription: 仓库技能新说明\n---\n\n# Vault\n新内容\n";
    editor.oninput();
    await sButton("保存").onclick();
    assert.match(read(vaultSkillMd), /新内容/);

    await sButton("更新").onclick();
    assert.match(read(path.join(vaultGhDir, "SKILL.md")), /新版/);
    const updatedSources = JSON.parse(read(path.join(syncDir, "skills-sources.json")));
    assert.equal(updatedSources.skills[canonVaultRoot + "/vault-gh"].commit, "7777777777777777777777777777777777777777");

    await sButton("撤销上次操作").onclick();
    await tick();
    assert.match(read(path.join(vaultGhDir, "SKILL.md")), /旧版/);

    await sButton("一键分发").onclick();
    assert.ok(fs.lstatSync(path.join(vaultRoot, ".claude", "skills", "vault-skill")).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(vaultRoot, ".claude", "skills", "vault-gh")).isSymbolicLink());
    assert.ok(fs.lstatSync(path.join(projRoot, ".claude", "skills", "proj-skill")).isSymbolicLink());
    await plugin.closeWorkspace();

    // 3. 无 vault.getName() 时回退目录名；若同时已在登记表中，仅展示一次并沿用登记名
    const pluginFallback = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { basePath: vaultRoot } },
    }, fetchOpts);
    await pluginFallback.invoke("manage-skills");
    const fallbackTabs = findElements(
        pluginFallback.body.children[0].children[0].children[1].children[1],
        node => node.tag === "button" && /（\d+）$/.test(node.textContent)
    ).map(n => n.textContent);
    assert.deepEqual(fallbackTabs, ["用户级技能（1）", "vault-dir（2）", "其他项目（1）"]);
    await pluginFallback.closeWorkspace();

    write(path.join(vaultRoot, "AGENTS.md"), "# 规范\n规则\n# 本仓库\n");
    write(path.join(syncDir, "instruction-projects.json"), JSON.stringify({
        version: 1,
        projects: [
            { name: "已登记的本仓库", type: "work", path: path.join(vaultRoot, "AGENTS.md") },
            { name: "其他项目", type: "work", path: path.join(projRoot, "AGENTS.md") },
        ],
    }));
    const pluginDedup = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot }, getName: () => vaultDisplayName },
    }, fetchOpts);
    await pluginDedup.invoke("manage-skills");
    const dedupTabs = findElements(
        pluginDedup.body.children[0].children[0].children[1].children[1],
        node => node.tag === "button" && /（\d+）$/.test(node.textContent)
    ).map(n => n.textContent);
    assert.deepEqual(dedupTabs, ["用户级技能（1）", "已登记的本仓库（2）", "其他项目（1）"]);
    await pluginDedup.closeWorkspace();

    // 4. 仓库根目录与 homedir 相同时不重复显示；仓库无技能时不显示仓库标签页
    const homeVaultPlugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => homeDir }, getName: () => "HomeVault" },
    }, { ...fetchOpts, settings: { skillUserTargets: {}, skillProjectTargets: {} } });
    await homeVaultPlugin.invoke("manage-skills");
    const homeTabs = findElements(
        homeVaultPlugin.body.children[0].children[0].children[1].children[1],
        node => node.tag === "button" && /（\d+）$/.test(node.textContent)
    ).map(n => n.textContent);
    assert.deepEqual(homeTabs, ["用户级技能（1）"]);
    await homeVaultPlugin.closeWorkspace();

    const emptyVault = path.join(fixtureDir, "empty-vault");
    fs.mkdirSync(path.join(emptyVault, ".agents", "skills"), { recursive: true });
    const emptyVaultPlugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => emptyVault }, getName: () => "EmptyVault" },
    }, { ...fetchOpts, settings: { skillUserTargets: {}, skillProjectTargets: {} } });
    await emptyVaultPlugin.invoke("manage-skills");
    const emptyTabs = findElements(
        emptyVaultPlugin.body.children[0].children[0].children[1].children[1],
        node => node.tag === "button" && /（\d+）$/.test(node.textContent)
    ).map(n => n.textContent);
    assert.deepEqual(emptyTabs, ["用户级技能（1）"]);
    await emptyVaultPlugin.closeWorkspace();
});

test("选区翻译覆盖请求取消、接口错误及生成期间切换或修改笔记", async () => {
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const baseSettings = {
        endpoint: "https://example.org/v1/chat/completions",
        model: "my-model",
    };
    const secrets = fixtureModelSecrets(baseSettings.endpoint);

    // 1. 请求取消：fetch 挂起期间点击「放弃」，应中止请求且无错误 Notice、不写回
    {
        const notices = [];
        const writes = [];
        let capturedSignal = null;
        let resolveFetch;
        const app = {
            workspace: {
                getActiveFile: () => ({ path: "笔记A.md" }),
                activeEditor: {
                    editor: {
                        getSelection: () => "Selected",
                        getValue: () => "原文A",
                        replaceSelection: value => writes.push(value),
                    },
                },
            },
            vault: { async read() { return "原文A"; } },
        };
        const plugin = await loadPlugin(app, {
            notices,
            settings: baseSettings, secrets,
            fetch(_url, req) {
                capturedSignal = req.signal;
                return new Promise((resolve, reject) => {
                    resolveFetch = resolve;
                    req.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
                });
            },
        });
        const pending = plugin.invoke("translate-selection");
        await tick();
        assert.equal(capturedSignal.aborted, false);
        const [abandon] = findElements(plugin.body, el => el.tag === "button" && el.textContent === "放弃");
        abandon.onclick();
        await pending;
        assert.equal(capturedSignal.aborted, true);
        assert.deepEqual(notices, []);
        assert.deepEqual(writes, []);
        assert.equal(plugin.body.children.length, 0);
        void resolveFetch;
    }

    // 2. 流式读取中途关闭弹窗也能安全中止，且 reader.cancel 抛错不产生未捕获异常
    {
        const notices = [];
        let readStep = 0;
        let readerCancelled = false;
        const app = {
            workspace: {
                getActiveFile: () => ({ path: "笔记A.md" }),
                activeEditor: {
                    editor: {
                        getSelection: () => "Selection",
                        getValue: () => "整篇正文",
                        replaceSelection() {},
                    },
                },
            },
            vault: { async read() { return "整篇正文"; } },
        };
        const plugin = await loadPlugin(app, {
            notices,
            settings: baseSettings, secrets,
            async fetch(_url, req) {
                return {
                    ok: true,
                    body: {
                        getReader: () => ({
                            async read() {
                                readStep += 1;
                                if (readStep === 1) {
                                    return { value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"前半"}}]}\n'), done: false };
                                }
                                return await new Promise((_, reject) => {
                                    req.signal.addEventListener("abort", () => reject(new Error("aborted")));
                                });
                            },
                            async cancel() {
                                readerCancelled = true;
                                throw new Error("cancel failure");
                            },
                            releaseLock() {},
                        }),
                    },
                };
            },
        });
        const pending = plugin.invoke("translate-selection");
        await tick();
        const [preview] = findElements(plugin.body, el => el.tag === "textarea");
        assert.equal(preview.value, "前半");
        const [abandon] = findElements(plugin.body, el => el.tag === "button" && el.textContent === "放弃");
        abandon.onclick();
        await pending;
        assert.equal(readerCancelled, true);
        assert.deepEqual(notices, []);
        assert.equal(plugin.body.children.length, 0);
    }

    // 3. 接口错误与异常响应：预览框显示错误信息，保持只读且按钮禁用
    const errorCases = [
        {
            name: "HTTP 500",
            expected: "模型接口返回 HTTP 500。",
            fetch: async () => ({ ok: false, status: 500 }),
        },
        {
            name: "JSON error",
            expected: "模型接口返回错误。",
            fetch: async () => ({
                ok: true,
                headers: { get: () => "application/json" },
                json: async () => ({ error: { message: "bad request" } }),
            }),
        },
        {
            name: "SSE stream error with failing reader.cancel",
            expected: "模型在生成时返回错误。",
            fetch: async () => ({
                ok: true,
                body: {
                    getReader: () => ({
                        async read() {
                            return { value: new TextEncoder().encode('data: {"error":{"message":"stream fail"}}\n'), done: false };
                        },
                        async cancel() { throw new Error("cancel should not mask stream error"); },
                        releaseLock() {},
                    }),
                },
            }),
        },
        {
            name: "网络异常",
            expected: "网络连接失败",
            fetch: async () => { throw new Error("网络连接失败"); },
        },
        {
            name: "空白返回",
            expected: "模型未返回内容。",
            fetch: async () => ({
                ok: true,
                headers: { get: () => "application/json" },
                json: async () => ({ choices: [{ message: { content: "   " } }] }),
            }),
        },
    ];

    for (const item of errorCases) {
        const notices = [];
        const plugin = await loadPlugin({
            workspace: {
                getActiveFile: () => ({ path: "笔记.md" }),
                activeEditor: { editor: { getSelection: () => "Selection", getValue: () => "正文", replaceSelection() {} } },
            },
            vault: { async read() { return "正文"; } },
        }, {
            notices,
            settings: baseSettings, secrets,
            fetch: item.fetch,
        });
        await plugin.invoke("translate-selection");
        const [preview] = findElements(plugin.body, el => el.tag === "textarea");
        const [replace] = findElements(plugin.body, el => el.tag === "button" && el.textContent === "替换");
        const [insert] = findElements(plugin.body, el => el.tag === "button" && el.textContent === "插入");
        assert.ok(preview.value.includes(item.expected), item.name);
        assert.equal(preview.readOnly, true, item.name);
        assert.equal(replace.disabled, true, item.name);
        assert.equal(insert.disabled, true, item.name);
        assert.deepEqual(notices, []);
        findElements(plugin.body, el => el.tag === "button" && el.textContent === "放弃")[0].onclick();
    }

    // 4. 生成期间切换笔记、修改正文或切换编辑器实例：拒绝写回并保留预览窗口
    const mutationScenarios = ["switch-file", "edit-content", "switch-editor"];
    for (const scenario of mutationScenarios) {
        const notices = [];
        const writesA = [];
        const writesB = [];
        let currentFile = { path: "笔记A.md" };
        let currentText = "初始内容";
        const editorA = {
            getSelection: () => "Selection",
            getValue: () => currentText,
            replaceSelection: value => writesA.push(value),
        };
        const editorB = {
            getSelection: () => "Selection",
            getValue: () => "另一编辑器内容",
            replaceSelection: value => writesB.push(value),
        };
        let currentEditor = editorA;

        const app = {
            workspace: {
                getActiveFile: () => currentFile,
                activeEditor: { editor: currentEditor },
            },
            vault: { async read() { return currentText; } },
        };
        const plugin = await loadPlugin(app, {
            notices,
            settings: baseSettings, secrets,
            async fetch() {
                if (scenario === "switch-file") currentFile = { path: "笔记B.md" };
                else if (scenario === "edit-content") currentText = "生成期间被修改";
                else if (scenario === "switch-editor") plugin.plugin.app.workspace.activeEditor = { editor: editorB };
                return {
                    ok: true,
                    headers: { get: () => "application/json" },
                    json: async () => ({ choices: [{ message: { content: "摘要输出" } }] }),
                };
            },
        });

        await plugin.invoke("translate-selection");
        const [preview] = findElements(plugin.body, el => el.tag === "textarea");
        assert.equal(preview.value, "摘要输出");
        findElements(plugin.body, el => el.tag === "button" && el.textContent === "替换")[0].onclick();
        findElements(plugin.body, el => el.tag === "button" && el.textContent === "插入")[0].onclick();
        assert.deepEqual(notices, ["原笔记或编辑器已变化，请重新运行。", "原笔记或编辑器已变化，请重新运行。"]);
        assert.deepEqual(writesA, []);
        assert.deepEqual(writesB, []);
        assert.equal(plugin.body.children.length, 1);
        findElements(plugin.body, el => el.tag === "button" && el.textContent === "放弃")[0].onclick();
    }
});

test("PR 审查回归：源笔记缺失时仍可移出用户指令目标，且跨页面保存串行化不互相覆盖", async (t) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-pr-review-"));
    t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));

    const vaultRoot = path.join(fixtureDir, "vault");
    const homeDir = path.join(fixtureDir, "home");
    const userSkillsRoot = path.join(homeDir, ".agents", "skills");
    fs.mkdirSync(vaultRoot, { recursive: true });
    fs.mkdirSync(path.join(userSkillsRoot, "demo-skill"), { recursive: true });
    fs.writeFileSync(path.join(userSkillsRoot, "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: 示例\n---\n", "utf8");

    const saved = [];
    const notices = [];
    let choices = [];
    let releaseFirstSave;
    let firstSaveStarted;
    const firstSaveGate = new Promise(resolve => { firstSaveStarted = resolve; });
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const plugin = await loadPlugin({
        workspace: { getActiveFile: () => null, getLeavesOfType: () => [] },
        vault: { adapter: { getBasePath: () => vaultRoot } },
    }, {
        fixtureDir,
        notices,
        menu: items => { choices = items; },
        async save(settings) {
            saved.push(settings);
            if (saved.length === 1) {
                firstSaveStarted();
                await new Promise(resolve => { releaseFirstSave = resolve; });
            }
        },
        settings: {
            userSource: "",
            targets: {},
        },
    });

    const instructionsHost = () => plugin.body.children[0].children[0].children[1].children[0];
    const skillsHost = () => plugin.body.children[0].children[0].children[1].children[1];
    const currentModal = () => plugin.body.children.at(-1);

    // 1. 源笔记为空时，打开技能弹窗保存（阻塞 saveData）期间并发添加指令目标，串行化后两边修改均保留
    await plugin.invoke("manage-skills");
    findElements(skillsHost(), n => n.tag === "button" && n.textContent === "管理分发目标")[0].onclick();
    findElements(currentModal(), n => n.tag === "button" && n.textContent === "添加目标")[0].onclick();
    findElements(currentModal(), n => n.getAttribute("aria-label") === "工具名称")[1].value = "CustomSkillTool";
    findElements(currentModal(), n => n.getAttribute("aria-label") === "技能目录")[1].value = "~/custom-skills";

    const skillSavePromise = findElements(currentModal(), n => n.tag === "button" && n.textContent === "保存")[0].onclick();
    await firstSaveGate;
    assert.equal(findElements(currentModal(), n => n.tag === "button" && n.textContent === "取消")[0].disabled, true);

    await plugin.invoke("sync-instructions");
    findElements(instructionsHost(), n => n.tag === "button" && n.textContent === "添加目标")[0].onclick();
    const instrAddPromise = choices[0].action();
    await tick();
    assert.equal(saved.length, 1);

    releaseFirstSave();
    await Promise.all([skillSavePromise, instrAddPromise]);
    assert.equal(saved.length, 2);
    assert.equal(plugin.plugin.settings.skillUserTargets.CustomSkillTool, "~/custom-skills");
    assert.equal(plugin.plugin.settings.targets.Codex, "~/.codex/AGENTS.md");

    // 2. 即使源笔记未配置（第一级不可用），仍渲染已有目标卡片并支持移出
    const removeCodex = findElements(instructionsHost(), n => n.getAttribute("aria-label") === "移出 Codex");
    assert.equal(removeCodex.length, 1);
    const removePromise = removeCodex[0].onclick();
    await tick();
    findElements(currentModal(), n => n.tag === "button" && n.textContent === "移出列表")[0].onclick();
    await removePromise;
    await tick();
    assert.equal(plugin.plugin.settings.targets.Codex, undefined);
    assert.equal(plugin.plugin.settings.skillUserTargets.CustomSkillTool, "~/custom-skills");
    assert.equal(findElements(instructionsHost(), n => n.getAttribute("aria-label") === "移出 Codex").length, 0);

    await plugin.closeWorkspace();
});
