const { PluginSettingTab, Setting, Notice, FuzzySuggestModal } = require("obsidian");
const path = require("path");
const fs = require("fs");
const { modelPresets, modelPreset, modelEndpoint, modelSecretId } = require("./models");

const harnessTargets = {
    Codex: "~/.codex/AGENTS.md", Claude: "~/.claude/CLAUDE.md", ZCode: "~/.zcode/AGENTS.md",
    "DeepSeek Harness": "~/.dsh/AGENTS.md", Antigravity: "~/.gemini/GEMINI.md",
    WorkBuddy: "~/.workbuddy/rules/AGENTS.md",
};

const defaultSkillUserTargets = {
    Claude: "~/.claude/skills",
};

const defaultSkillProjectTargets = {
    Claude: ".claude/skills",
};

const legacySources = {
    userSource: "8-永久笔记/人工智能/37-用户指令.md",
    workSource: "8-永久笔记/人工智能/37.1-Work项目指令模板.md",
    codeSource: "8-永久笔记/人工智能/37.2-Code项目指令模板.md",
};
function loadSettings(app, data, pluginDir) {
    const saved = { ...data };
    delete saved.githubCredentialVariable;
    delete saved.credentialVariable;
    const adapter = app.vault?.adapter;
    const root = adapter?.getBasePath?.() || adapter?.basePath;
    const config = root && path.join(root, app.vault.configDir || ".obsidian");
    const installed = config && (pluginDir ? path.resolve(root, pluginDir) : path.join(config, "plugins", "agents-manager"));
    const existing = config && (fs.existsSync(path.join(config, "nascence-sync")) ||
        fs.existsSync(path.join(installed, "sync", "legacy-settings")));
    const multiple = saved.summaryMode === "multiple" ||
        (!saved.summaryMode && Object.keys(saved.templates || {}).length > 0);
    const singleTemplate = multiple ? "" : saved.singleTemplate ?? saved.defaultTemplate ?? "";
    delete saved.summaryMode;
    delete saved.templates;
    delete saved.typeProperty;
    delete saved.defaultTemplate;
    return {
        endpoint: "", model: "",
        modelConnection: saved.endpoint || saved.model ? "custom" : "",
        userSource: "", workSource: "", codeSource: "",
        ...(existing ? legacySources : {}),
        targets: existing ? { ...harnessTargets } : {},
        ...saved,
        singleTemplate,
        skillUserTargets: saved.skillUserTargets ? { ...saved.skillUserTargets } : { ...defaultSkillUserTargets },
        skillProjectTargets: saved.skillProjectTargets ? { ...saved.skillProjectTargets } : { ...defaultSkillProjectTargets },
    };
}

function vaultPath(value) {
    if (!value) return "";
    if (typeof value !== "string" || path.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes("..")) {
        throw new Error("请使用库内相对路径。");
    }
    return value.replace(/\\/g, "/");
}

function skillUserPath(value) {
    const normalized = String(value || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!normalized) throw new Error("此项不能为空。");
    if (normalized.split("/").includes("..")) throw new Error("路径中不能包含 ..。");
    if (!normalized.startsWith("~/") && !path.isAbsolute(normalized) && !/^[A-Za-z]:\//.test(normalized)) {
        throw new Error("用户级技能目录须使用 ~/ 或绝对路径。");
    }
    return normalized;
}

function skillProjectPath(value) {
    const normalized = vaultPath(value).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!normalized) throw new Error("此项不能为空。");
    if (normalized === ".agents/skills") throw new Error("项目级分发目标不能是 .agents/skills 本身。");
    return normalized;
}

class NotePicker extends FuzzySuggestModal {
    constructor(plugin, select) {
        super(plugin.app);
        this.plugin = plugin;
        this.select = select;
    }
    getItems() { return this.app.vault.getMarkdownFiles(); }
    getItemText(file) { return file.path; }
    onChooseItem(file) { this.select(file.path); }
    onClose() { super.onClose(); this.plugin.modals.delete(this); }
}

function settingsSection(parent, title) {
    const section = parent.createEl("section");
    section.style.marginBlockEnd = "1.5em";
    const heading = section.createEl("h3", { text: title });
    heading.style.marginBlock = "0 0.65em";
    return section;
}

function textInput(parent, label, value, type = "text") {
    const input = parent.createEl("input", { attr: { type, "aria-label": label } });
    input.defaultValue = value;
    input.placeholder = label;
    input.style.cssText = "flex:1 1 10em;min-width:0;max-width:100%";
    return input;
}

function noteButton(parent, plugin, input) {
    const button = parent.createEl("button", { text: "选择笔记", attr: { type: "button", "aria-label": `选择${input.getAttribute("aria-label")}` } });
    button.onclick = () => {
        const picker = new NotePicker(plugin, path => {
            input.value = path;
            input.onchange();
        });
        plugin.modals.add(picker);
        picker.open();
    };
}

function required(value) {
    if (!value.trim()) throw new Error("此项不能为空。");
    return value;
}

class ManagerSettings extends PluginSettingTab {
    constructor(plugin) {
        super(plugin.app, plugin);
        this.owner = plugin;
    }
    display() {
        const container = this.containerEl;
        container.empty();
        const plugin = this.owner;
        const errors = new Map();
        function clearError(input) {
            input.removeAttribute("aria-invalid");
            errors.get(input)?.remove();
            errors.delete(input);
        }
        function showError(input, row, message) {
            clearError(input);
            const error = row.createDiv({ text: message, attr: { role: "alert" } });
            error.style.color = "var(--text-error)";
            errors.set(input, error);
            input.setAttribute("aria-invalid", "true");
        }
        function read(input, row, parse) {
            clearError(input);
            try {
                const value = input.value === input.defaultValue ? input.value : input.value.trim();
                return parse(value);
            } catch (error) {
                showError(input, row, error.message);
                throw error;
            }
        }
        async function save(change) {
            try {
                await plugin.updateSettings(change);
                return true;
            } catch {
                new Notice("设置保存失败。");
                return false;
            }
        }
        function saveFields(readFields) {
            let patch;
            try { patch = readFields(); } catch { return; }
            return save(current => {
                if (Object.entries(patch).every(([key, value]) => current[key] === value)) return;
                return { ...current, ...patch };
            });
        }
        function field(parent, key, label, desc, parse) {
            const row = parent.createDiv();
            const item = new Setting(row).setName(label).setDesc(desc);
            const input = textInput(item.controlEl, label, plugin.settings[key]);
            if (parse === vaultPath) noteButton(item.controlEl, plugin, input);
            const getValue = () => read(input, row, parse);
            input.onchange = () => saveFields(() => ({ [key]: getValue() }));
            return { input, getValue };
        }
        const summary = settingsSection(container, "AI 总结笔记");
        field(summary, "singleTemplate", "总结提示词", "留空使用内置提示词。模板可以用 {activeNote} 引用笔记。", vaultPath);
        const model = settingsSection(container, "模型设置");
        const modelSetting = new Setting(model).setName("模型");
        const connection = modelSetting.controlEl.createEl("select", { attr: { "aria-label": "模型" } });
        connection.createEl("option", { text: "请选择模型" }).value = "";
        for (const [id, preset] of Object.entries(modelPresets)) {
            connection.createEl("option", { text: preset.label }).value = id;
        }
        connection.createEl("option", { text: "自定义连接" }).value = "custom";
        connection.value = plugin.settings.modelConnection;

        const custom = model.createDiv();
        const endpointField = field(custom, "endpoint", "模型接口", "兼容 Chat Completions 的完整请求地址。", modelEndpoint);
        const modelField = field(custom, "model", "模型名称", "", required);
        function readCustomConnection(requireComplete = false) {
            if (!requireComplete && !endpointField.input.value.trim() && !modelField.input.value.trim()) {
                clearError(endpointField.input);
                clearError(modelField.input);
                return { endpoint: "", model: "" };
            }
            return { endpoint: endpointField.getValue(), model: modelField.getValue() };
        }

        const keyRow = model.createDiv();
        const keySetting = new Setting(keyRow).setName("API Key");
        const keyInput = textInput(keySetting.controlEl, "API Key", "", "password");
        keyInput.setAttribute("autocomplete", "off");
        function selectedSecretId() {
            return modelSecretId(connection.value, endpointField.input.value.trim());
        }
        function refreshKeyInput() {
            const id = selectedSecretId();
            keyInput.value = "";
            keyInput.placeholder = id && plugin.app.secretStorage.getSecret(id) ? "••••••••" : "API Key";
            clearError(keyInput);
        }
        function showConnection() {
            custom.hidden = connection.value !== "custom";
            keyRow.hidden = custom.hidden && !modelPreset(connection.value);
            refreshKeyInput();
        }
        keySetting.addButton(button => button.setButtonText("保存").onClick(async () => {
            const selection = connection.value;
            const draftKey = keyInput.value;
            let key, config;
            try {
                if (selection === "custom") config = readCustomConnection(true);
                key = read(keyInput, keyRow, required);
            } catch { return; }
            const id = modelSecretId(selection, config?.endpoint);
            if (!id) return;
            button.setDisabled(true);
            try {
                if (config && !await saveFields(() => config)) return;
                plugin.app.secretStorage.setSecret(id, key);
                if (selectedSecretId() === id && keyInput.value === draftKey) refreshKeyInput();
                new Notice("设置已保存。");
            } catch {
                new Notice("设置保存失败。");
            } finally {
                button.setDisabled(false);
            }
        }));

        endpointField.input.onchange = () => {
            refreshKeyInput();
            return saveFields(() => readCustomConnection());
        };
        modelField.input.onchange = () => saveFields(() => readCustomConnection());
        connection.onchange = async () => {
            const modelConnection = connection.value;
            showConnection();
            if (!await saveFields(() => ({ modelConnection })) && connection.value === modelConnection) {
                connection.value = plugin.settings.modelConnection;
                showConnection();
            }
        };
        showConnection();
    }
}
module.exports = {
    loadSettings,
    ManagerSettings,
    harnessTargets,
    NotePicker,
    vaultPath,
    defaultSkillUserTargets,
    defaultSkillProjectTargets,
    skillUserPath,
    skillProjectPath,
    required,
};
