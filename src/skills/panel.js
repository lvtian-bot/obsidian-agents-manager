const fs = require("fs");
const { Component, getFrontMatterInfo, MarkdownRenderer, Menu, Notice, setIcon, ToggleComponent } = require("obsidian");
const { createWorkspaceToolbar, createWorkspaceFooter } = require("../workspace-controls");
const { readText, replaceText } = require("../instructions/storage");
const { skillUserPath, skillProjectPath, required } = require("../settings");
const {
    resolveStateRoot,
    skillCreationTarget,
    skillSourceChange,
    parseSourceInput,
    parseSkillFrontmatter,
    validateSkill,
    scanAllSkillScopes,
} = require("./model");
const {
    inspectScopeHarnesses,
    createSkillsHistory,
    createSkill,
    saveSelfSkillEdit,
    distributeSingleSkill,
    unlinkSingleSkill,
    cleanBrokenLink,
    convertWholeDirToPerSkill,
    distributeAllSkills,
} = require("./links");
const { parseGitHubUrl, createUpdateChecks, updateGitHubSkill, importGitHubSkill } = require("./github");
const { parseClawHubUrl, createClawHubUpdateChecks, importClawHubSkill, updateClawHubSkill, versionLabel } = require("./clawhub");

const TAB_BASE_STYLE =
    "flex:1 1 auto;padding:8px 10px;border-radius:6px;cursor:pointer;font-size:var(--am-font-control);box-shadow:none;" +
    "background:transparent;border:1px solid transparent;color:var(--text-muted);";
const TAB_ACTIVE_STYLE =
    "flex:1 1 auto;padding:8px 10px;border-radius:6px;cursor:pointer;font-size:var(--am-font-control);box-shadow:none;" +
    "background:var(--background-secondary);border:1px solid var(--background-modifier-border);" +
    "color:var(--text-normal);font-weight:600;";
const SKILL_CELL_STYLE =
    "padding:5px 8px;border:0;border-bottom:1px solid var(--background-modifier-border);" +
    "vertical-align:middle;font-size:var(--am-font-control);";
const SKILL_ACTION_STYLE =
    "font-size:var(--am-font-control);padding:3px 7px;min-height:28px;height:auto;white-space:nowrap;";
const SKILL_NAME_MIN_WIDTH = 188;
const SKILL_TYPE_WIDTH = "calc(16px + var(--font-ui-small, 13px) * 6.75)";
const SKILL_ACTION_WIDTH = 48;
const SKILL_HARNESS_WIDTH = 76;
const TRUNCATE_STYLE = "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
const UPSTREAMS = {
    github: { name: "GitHub", linkLabel: "GitHub 上游地址", example: "https://github.com/owner/repo/tree/ref/path",
        importSkill: importGitHubSkill, updateSkill: updateGitHubSkill },
    clawhub: { name: "ClawHub", linkLabel: "ClawHub 技能链接", example: "https://clawhub.ai/owner/skills/slug",
        importSkill: importClawHubSkill, updateSkill: updateClawHubSkill },
};

function el(tag, cssText, textContent) {
    const node = document.createElement(tag);
    if (cssText) node.style.cssText = cssText;
    if (textContent !== undefined && textContent !== null) node.textContent = textContent;
    return node;
}

function mountSkills(plugin, host) {
    let closed = false;
    let activeScopeKey = null;
    let area = null;
    let renderToken = 0;
    let stateRoot = null;
    let history = null;
    let scopes = [];
    const checks = plugin.skillUpdateChecks ??= {
        github: createUpdateChecks(plugin.app),
        clawhub: createClawHubUpdateChecks(plugin.app),
        dispose() {
            this.github.dispose();
            this.clawhub.dispose();
        },
    };
    const updateRows = [];
    const checkUpdateButtons = [];
    let manualCheckRunning = false;

    host.empty?.();
    const content = el("div", "flex:1;overflow:auto;scrollbar-gutter:stable;padding:16px 18px;min-height:0;");
    host.appendChild(content);
    const { tabs: tabBar, actions: listActions } = createWorkspaceToolbar(content);
    const { last, record, actions } = createWorkspaceFooter(host,
        "技能来自用户主目录、当前 Obsidian 库和已登记项目下的 .agents/skills。每个技能放在单独的子目录中，目录内须有 SKILL.md。");

    function createModal(options) {
        const dialog = plugin.openDialog(options.title, options.onClose);
        dialog.modalEl.style.width = "min(" + options.width + "px, " + options.widthVw + "vw)";
        dialog.modalEl.style.maxHeight = options.maxHeight + "vh";
        const modalFooter = el("div", null);
        modalFooter.className = "modal-button-container";
        dialog.modalEl.appendChild(modalFooter);
        return { header: dialog.titleEl, body: dialog.contentEl, footer: modalFooter, close: () => dialog.close() };
    }

    function showConfirm(title, message, confirmLabel) {
        return new Promise(resolve => {
            const modal = createModal({
                title, width: 540, widthVw: 90, maxHeight: 75,
                onClose: () => resolve(false),
            });
            modal.body.style.cssText =
                "padding:16px 18px;overflow:auto;white-space:pre-wrap;line-height:1.6;font-size:13px;";
            modal.body.textContent = message;
            const cancelBtn = el("button", null, "取消");
            cancelBtn.onclick = () => modal.close();
            const okBtn = el("button", null, confirmLabel || "确认");
            okBtn.className = "mod-cta";
            okBtn.onclick = () => {
                resolve(true);
                modal.close();
            };
            modal.footer.appendChild(cancelBtn);
            modal.footer.appendChild(okBtn);
        });
    }

    function showMessage(title, message) {
        return new Promise(resolve => {
            const modal = createModal({
                title, width: 680, widthVw: 92, maxHeight: 80,
                onClose: resolve,
            });
            modal.body.style.cssText =
                "padding:18px;overflow:auto;white-space:pre-wrap;line-height:1.6;font-size:13px;";
            modal.body.textContent = message;
            const closeBtn = el("button", null, "关闭");
            closeBtn.className = "mod-cta";
            closeBtn.onclick = () => modal.close();
            modal.footer.appendChild(closeBtn);
        });
    }

    let refreshHistory = () => {};
    async function exclusive(action) {
        if (plugin.skillsBusy) throw new Error("正在处理其他技能操作。");
        plugin.skillsBusy = true;
        try {
            return await action();
        } finally {
            plugin.skillsBusy = false;
            refreshHistory();
        }
    }

    function ensureState() {
        if (!stateRoot) {
            stateRoot = resolveStateRoot(plugin);
            history = createSkillsHistory(stateRoot);
        }
    }

    function loadScopes() {
        ensureState();
        const loaded = scanAllSkillScopes(plugin, stateRoot);
        for (const scope of loaded) {
            scope.harnessStates = inspectScopeHarnesses(scope);
        }
        return loaded;
    }

    function scopeField(parent, initialScope) {
        const label = el("label", "display:grid;gap:4px;");
        label.appendChild(el("span", "font-weight:600;", "范围"));
        const select = el("select");
        select.setAttribute("aria-label", "范围");
        for (const scope of scanAllSkillScopes(plugin, stateRoot, { includeEmpty: true })) {
            const option = el("option", null, scope.name);
            option.value = scope.key;
            option.title = scope.sourceRoot;
            select.appendChild(option);
        }
        select.value = initialScope.key;
        label.appendChild(select);
        parent.appendChild(label);
        return () => {
            const scope = scanAllSkillScopes(plugin, stateRoot, { includeEmpty: true }).find(item => item.key === select.value);
            if (!scope) throw new Error("找不到所选范围，请刷新后重试。");
            return scope;
        };
    }

    function skillTypeSelect(label, value) {
        const select = el("select", "font-size:var(--font-ui-small,13px);max-width:100%;padding-inline:.45em 1.6em;");
        select.className = "dropdown";
        select.setAttribute("aria-label", label);
        const types = [["self", "自建"], ...Object.entries(UPSTREAMS).map(([kind, source]) => [kind, source.name])];
        for (const [kind, name] of types) {
            const option = el("option", null, name);
            option.value = kind;
            select.appendChild(option);
        }
        select.value = value;
        return select;
    }

    function openCreateMenu(button, scope) {
        const menu = new Menu();
        menu.addItem(item => item.setTitle("自建").onClick(() => openEditSkillModal(null, scope)));
        for (const [kind, source] of Object.entries(UPSTREAMS)) {
            menu.addItem(item => item.setTitle(source.name).onClick(() => openSourceLinkModal(kind, null, scope)));
        }
        const bounds = button.getBoundingClientRect();
        menu.showAtPosition({ x: bounds.left, y: bounds.bottom }, button.ownerDocument);
    }

    async function openViewSkillModal(skill) {
        const component = new Component();
        const dialog = plugin.openDialog("查看技能：" + skill.name, () => component.unload());
        dialog.modalEl.style.width = "min(820px, 94vw)";
        dialog.modalEl.style.maxHeight = "88vh";
        dialog.contentEl.style.cssText = "min-height:0;overflow:auto;overflow-wrap:anywhere;";
        const preview = el("div");
        preview.className = "markdown-rendered";
        dialog.contentEl.appendChild(preview);
        component.load();
        try {
            const text = readText(skill.skillMdPath);
            if (text === null) throw new Error("找不到 SKILL.md：" + skill.skillMdPath);
            const { contentStart } = getFrontMatterInfo(text);
            await MarkdownRenderer.render(plugin.app, text.slice(contentStart), preview, "", component);
        } catch (error) {
            preview.textContent = error.message || String(error);
        }
    }

    function openEditSkillModal(skill, creationScope) {
        const beforeText = skill ? readText(skill.skillMdPath) : "---\nname: \ndescription: \n---\n\n";
        if (beforeText === null) {
            showMessage("无法编辑", "找不到 SKILL.md：" + skill.skillMdPath);
            return;
        }
        const modal = createModal({ title: skill ? "编辑技能：" + skill.name : "新建技能", width: 840, widthVw: 94, maxHeight: 88 });
        modal.body.style.cssText = "padding:16px 18px;overflow:auto;display:flex;flex-direction:column;gap:10px;";
        let destination;
        let nameInput;
        if (skill) {
            modal.body.appendChild(el("div",
                "font-family:var(--font-monospace);font-size:12px;color:var(--text-muted);word-break:break-all;",
                skill.skillMdPath));
        } else {
            destination = scopeField(modal.body, creationScope);
            const label = el("label", "display:grid;gap:4px;");
            label.appendChild(el("span", "font-weight:600;", "技能名称"));
            nameInput = el("input");
            nameInput.type = "text";
            nameInput.value = "";
            nameInput.setAttribute("aria-label", "技能名称");
            label.appendChild(nameInput);
            modal.body.appendChild(label);
        }
        const issueLine = el("div", "font-size:12px;line-height:1.5;");
        const editor = document.createElement("textarea");
        editor.value = beforeText;
        editor.style.cssText =
            "width:100%;min-height:360px;flex:1;padding:10px;border:1px solid var(--background-modifier-border);" +
            "border-radius:6px;font-family:var(--font-monospace);font-size:var(--font-ui-medium,15px);line-height:1.6;resize:vertical;";

        const updateLint = () => {
            const parsed = parseSkillFrontmatter(editor.value);
            const issues = validateSkill(skill?.dir, skill?.name || nameInput.value.trim(), parsed);
            if (issues.length) {
                issueLine.style.color = "var(--text-error)";
                issueLine.textContent = "规范检查提示：" + issues.join("；");
            } else {
                issueLine.style.color = "var(--text-muted)";
                issueLine.textContent = "规范检查通过（name 与目录名一致，含 description）。";
            }
        };
        editor.oninput = updateLint;
        if (nameInput) {
            let previousName = "";
            nameInput.oninput = () => {
                const name = nameInput.value.trim();
                if (/^[a-z0-9-]*$/.test(name)) {
                    const oldLine = "---\nname: " + previousName + "\n";
                    if (editor.value.startsWith(oldLine)) {
                        editor.value = "---\nname: " + name + "\n" + editor.value.slice(oldLine.length);
                        previousName = name;
                    }
                }
                updateLint();
            };
        }
        updateLint();

        modal.body.appendChild(issueLine);
        modal.body.appendChild(editor);

        const cancelBtn = el("button", null, "取消");
        cancelBtn.onclick = () => modal.close();
        const saveBtn = el("button", null, "保存");
        saveBtn.className = "mod-cta";
        saveBtn.onclick = async () => {
            saveBtn.disabled = cancelBtn.disabled = true;
            try {
                if (!skill) {
                    await exclusive(async () => {
                        const scope = destination();
                        const target = skillCreationTarget(scope, nameInput.value.trim());
                        const issues = validateSkill(target.dir, target.name, parseSkillFrontmatter(editor.value));
                        if (issues.length) throw new Error(issues.join("；"));
                        const files = [{ rel: "SKILL.md", base64: Buffer.from(editor.value, "utf8").toString("base64"), mode: 0o644 }];
                        await createSkill(history, target, files, skillSourceChange(stateRoot, target.sourceKey, null));
                        activeScopeKey = scope.key;
                    });
                    modal.close();
                    await safeRefresh();
                    return;
                }
                const changed = await exclusive(() => saveSelfSkillEdit(history, skill, beforeText, editor.value));
                modal.close();
                if (changed) {
                    new Notice("已保存 " + skill.name);
                    await safeRefresh();
                }
            } catch (error) {
                saveBtn.disabled = cancelBtn.disabled = false;
                await showMessage("保存失败", error.message || String(error));
            }
        };
        modal.footer.appendChild(cancelBtn);
        modal.footer.appendChild(saveBtn);
    }

    function openSourceLinkModal(kind, skill, creationScope) {
        const upstream = UPSTREAMS[kind];
        const sameSource = skill?.source.kind === kind ? skill.source : null;
        const title = !skill ? "新建技能" : sameSource ? "修改链接" : upstream.linkLabel;
        const modal = createModal({ title, width: 620, widthVw: 92, maxHeight: 80 });
        modal.body.style.cssText = "padding:16px 18px;overflow:auto;display:flex;flex-direction:column;gap:12px;";
        const destination = skill ? null : scopeField(modal.body, creationScope);
        const urlLabel = el("label", "display:flex;flex-direction:column;gap:4px;font-size:13px;");
        urlLabel.appendChild(el("span", "font-weight:600;", upstream.linkLabel));
        const urlInput = el("input",
            "padding:6px 10px;border:1px solid var(--background-modifier-border);border-radius:6px;font-size:13px;");
        urlInput.type = "text";
        urlInput.setAttribute("aria-label", upstream.linkLabel);
        urlInput.placeholder = upstream.example + (skill && kind === "github" ? "（也可直接粘贴「地址 @ commit」）" : "");
        urlInput.value = sameSource?.url || "";
        urlLabel.appendChild(urlInput);

        const commitLabel = el("label", "display:flex;flex-direction:column;gap:4px;font-size:13px;");
        commitLabel.appendChild(el("span", "font-weight:600;", "已复制 Commit SHA（可选）"));
        const commitInput = el("input",
            "padding:6px 10px;border:1px solid var(--background-modifier-border);border-radius:6px;font-size:13px;");
        commitInput.type = "text";
        commitInput.setAttribute("aria-label", "已复制 Commit SHA");
        commitInput.placeholder = "留空则点击检查更新时视为基线未知";
        commitInput.value = sameSource?.commit || "";
        commitLabel.appendChild(commitInput);

        const errorEl = el("div", "color:var(--text-error);font-size:12px;");
        modal.body.appendChild(urlLabel);
        if (skill && kind === "github") modal.body.appendChild(commitLabel);
        modal.body.appendChild(errorEl);

        const cancelBtn = el("button", null, "取消");
        cancelBtn.onclick = () => modal.close();
        const saveBtn = el("button", null, skill ? "保存" : "导入");
        saveBtn.className = "mod-cta";
        saveBtn.onclick = async () => {
            errorEl.textContent = "";
            saveBtn.disabled = cancelBtn.disabled = true;
            try {
                await exclusive(async () => {
                    let source;
                    if (kind === "github") {
                        const commit = sameSource && urlInput.value.trim() !== sameSource.url &&
                            commitInput.value === sameSource.commit ? "" : commitInput.value;
                        const parsed = parseSourceInput(urlInput.value, commit);
                        parseGitHubUrl(parsed.url);
                        source = { url: parsed.url, commit: parsed.commit };
                    } else {
                        const { url } = parseClawHubUrl(urlInput.value);
                        source = { url, version: sameSource?.url === url ? sameSource.version : "" };
                    }
                    if (!skill) {
                        const scope = destination();
                        await upstream.importSkill(history, stateRoot, scope, source.url, checks[kind]);
                        activeScopeKey = scope.key;
                        return;
                    }
                    const change = skillSourceChange(stateRoot, skill.sourceKey, {
                        kind,
                        ...source,
                        updatedAt: new Date().toISOString(),
                    });
                    replaceText(change.sourcesPath, change.afterSourcesText);
                });
                modal.close();
                if (skill) new Notice("已更新来源设置：" + skill.name);
                await safeRefresh();
            } catch (error) {
                errorEl.textContent = error.message || String(error);
                saveBtn.disabled = cancelBtn.disabled = false;
            }
        };
        modal.footer.appendChild(cancelBtn);
        modal.footer.appendChild(saveBtn);
    }

    async function changeSkillType(select, skill) {
        const next = select.value;
        select.value = skill.source.kind;
        if (next === skill.source.kind) return;
        if (Object.hasOwn(UPSTREAMS, next)) {
            openSourceLinkModal(next, skill);
            return;
        }
        try {
            await exclusive(() => {
                const change = skillSourceChange(stateRoot, skill.sourceKey, null);
                if (change.sourcesPath) replaceText(change.sourcesPath, change.afterSourcesText);
            });
            await safeRefresh();
        } catch (error) {
            await showMessage("保存失败", error.message || String(error));
        }
    }

    function openTargetsModal(isUser) {
        const config = isUser ? {
            key: "skillUserTargets",
            validator: skillUserPath,
            title: "管理用户级技能分发目标",
            desc: "填写工具名称及技能目录（须以 ~/ 开头或使用绝对路径）；保存只更新分发目标列表，不删除已有技能文件或软链接。",
            pathLabel: "技能目录",
            notice: "已更新用户级技能分发目标。",
        } : {
            key: "skillProjectTargets",
            validator: skillProjectPath,
            title: "管理项目级技能分发目标（对所有项目生效）",
            desc: "此处配置对当前仓库及所有已登记项目共同生效；填写相对于项目根目录的路径（不能为 .agents/skills 本身），保存不删除已有文件或软链接。",
            pathLabel: "相对技能目录",
            notice: "已更新项目级技能分发目标（对所有项目生效）。",
        };

        const modal = createModal({ title: config.title, width: 680, widthVw: 92, maxHeight: 84 });
        modal.body.style.cssText = "padding:16px 18px;overflow:auto;display:flex;flex-direction:column;gap:12px;";
        modal.body.appendChild(el("div", "font-size:13px;line-height:1.55;color:var(--text-muted);", config.desc));

        const toolbar = el("div", "display:flex;justify-content:flex-end;");
        const addBtn = el("button", null, "添加目标");
        addBtn.type = "button";
        toolbar.appendChild(addBtn);
        modal.body.appendChild(toolbar);

        const list = el("div", "display:flex;flex-direction:column;gap:8px;");
        modal.body.appendChild(list);

        const errorEl = el("div", "color:var(--text-error);font-size:12px;min-height:1em;");
        errorEl.setAttribute("role", "alert");
        modal.body.appendChild(errorEl);

        const rows = [];
        let invalidInput = null;
        function clearError() {
            invalidInput?.removeAttribute("aria-invalid");
            invalidInput = null;
            errorEl.textContent = "";
        }

        function addRow(name, value) {
            const row = el("div", "display:flex;flex-wrap:wrap;gap:8px;align-items:end;");
            function column(label, initial, flex) {
                const cell = el("label", `display:grid;gap:4px;min-width:0;flex:${flex} 1 120px;font-size:12px;`);
                cell.appendChild(el("span", "color:var(--text-muted);", label));
                const input = el("input",
                    "min-width:0;max-width:100%;padding:6px 10px;border:1px solid var(--background-modifier-border);border-radius:6px;font-size:13px;");
                input.type = "text";
                input.setAttribute("aria-label", label);
                input.placeholder = label;
                input.value = initial || "";
                cell.appendChild(input);
                row.appendChild(cell);
                return input;
            }
            const nameInput = column("工具名称", name, 1);
            const pathInput = column(config.pathLabel, value, 2);
            const removeBtn = el("button", null, "移除");
            removeBtn.type = "button";
            const entry = { row, nameInput, pathInput };
            removeBtn.onclick = () => {
                clearError();
                const idx = rows.indexOf(entry);
                if (idx >= 0) rows.splice(idx, 1);
                row.remove();
            };
            row.appendChild(removeBtn);
            rows.push(entry);
            list.appendChild(row);
            return nameInput;
        }

        for (const [name, value] of Object.entries(plugin.settings[config.key] || {})) {
            addRow(name, value);
        }
        addBtn.onclick = () => {
            clearError();
            addRow("", "").focus();
        };

        const cancelBtn = el("button", null, "取消");
        cancelBtn.onclick = () => modal.close();
        const saveBtn = el("button", null, "保存");
        saveBtn.className = "mod-cta";
        saveBtn.onclick = async () => {
            clearError();
            const entries = new Map();
            function fail(input, error) {
                errorEl.textContent = error.message || String(error);
                invalidInput = input;
                input.setAttribute("aria-invalid", "true");
                input.focus();
            }
            for (const { nameInput, pathInput } of rows) {
                let keyName;
                try {
                    keyName = required(String(nameInput.value || "").trim());
                    if (entries.has(keyName)) throw new Error("工具名称不能重复。");
                } catch (error) {
                    fail(nameInput, error);
                    return;
                }
                let parsedPath;
                try {
                    parsedPath = config.validator(required(String(pathInput.value || "").trim()));
                } catch (error) {
                    fail(pathInput, error);
                    return;
                }
                entries.set(keyName, parsedPath);
            }

            saveBtn.disabled = true;
            cancelBtn.disabled = true;
            try {
                const nextMap = Object.fromEntries(entries);
                await exclusive(() => plugin.updateSettings(current => ({
                    ...current,
                    [config.key]: nextMap,
                })));
                modal.close();
                new Notice(config.notice);
                await safeRefresh();
            } catch (error) {
                saveBtn.disabled = false;
                cancelBtn.disabled = false;
                errorEl.textContent = error.message || String(error);
            }
        };
        modal.footer.appendChild(cancelBtn);
        modal.footer.appendChild(saveBtn);
    }

    function formatCheckStatus(cached, kind) {
        if (!cached) return "";
        if (cached.error) return "检查失败：" + cached.error;
        const label = kind === "github" ? cached.latestRevision.slice(0, 7) : versionLabel(cached.latestRevision);
        if (cached.status === "up-to-date") return "已是最新（" + label + "）";
        if (cached.status === "update-available") {
            return "发现新版本：" + label + (cached.commitMessage ? " — " + cached.commitMessage : "");
        }
        return (kind === "github" ? "基线未知，最新提交：" : "最新版本：") + label;
    }

    function renderHarnessSummary(parent, scope) {
        if (!scope.harnessStates.length) {
            parent.appendChild(el("div",
                "margin-bottom:12px;padding:10px 12px;border:1px solid var(--background-modifier-border);" +
                "border-radius:6px;font-size:var(--am-font-secondary);color:var(--text-muted);",
                "尚未配置分发目标，可点击上方「管理分发目标」添加。"));
            return;
        }
        const box = el("div",
            "display:flex;flex-direction:column;gap:8px;margin-bottom:12px;");
        for (const hState of scope.harnessStates) {
            const row = el("div",
                "display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;" +
                "border:1px solid var(--background-modifier-border);border-radius:6px;" +
                "background:var(--background-secondary);");
            const info = el("div", "flex:1;min-width:0;");
            info.appendChild(el("div", "font-weight:600;", hState.name));
            const targetPath = el("div", TRUNCATE_STYLE +
                "font-family:var(--font-monospace);font-size:var(--am-font-secondary);color:var(--text-muted);", hState.targetDir);
            targetPath.title = hState.targetDir;
            info.appendChild(targetPath);

            const statusEl = el("span", TRUNCATE_STYLE + "max-width:55%;font-size:var(--am-font-control);");
            row.appendChild(info);

            if (hState.status === "whole-dir-linked") {
                statusEl.style.color = "var(--text-accent)";
                statusEl.textContent = "整目录已链接";
                row.appendChild(statusEl);
                const convertBtn = el("button", "font-size:var(--am-font-control);", "转为逐个链接");
                convertBtn.className = "mod-cta";
                convertBtn.onclick = async () => {
                    const msg = "将把 " + hState.name + " 的整目录链接（" + hState.targetDir + "）替换为真实目录，" +
                        "并为当前 " + scope.skills.length + " 个技能逐个建立链接。\n" +
                        "源目录中的技能文件不会改动；转换若中途中断，该工具会暂时看不到技能（可通过「撤销上次操作」恢复）。";
                    if (!await showConfirm("转为逐个链接", msg, "确认转换")) return;
                    convertBtn.disabled = true;
                    try {
                        await exclusive(() => {
                            const freshScope = loadScopes().find(item => item.key === scope.key) || scope;
                            const freshHarness = freshScope.harnessStates.find(item => item.name === hState.name) || hState;
                            return convertWholeDirToPerSkill(history, freshScope, freshHarness);
                        });
                        new Notice(hState.name + " 已转为逐个链接");
                        await safeRefresh();
                    } catch (error) {
                        convertBtn.disabled = false;
                        await showMessage("转换失败", error.message || String(error));
                    }
                };
                row.appendChild(convertBtn);
            } else if (hState.status === "dir-conflict") {
                statusEl.style.color = "var(--text-error)";
                statusEl.title = statusEl.textContent = "目录冲突：" + hState.reason;
                row.appendChild(statusEl);
            } else {
                let linkedCount = 0;
                let conflictCount = 0;
                let brokenCount = hState.brokenLinks.length;
                for (const skill of scope.skills) {
                    const st = hState.skills[skill.name].status;
                    if (st === "linked") linkedCount += 1;
                    else if (st === "conflict") conflictCount += 1;
                    else if (st === "broken") brokenCount += 1;
                }
                const parts = ["已链接 " + linkedCount + " / " + scope.skills.length];
                if (conflictCount) parts.push(conflictCount + " 冲突");
                if (brokenCount) parts.push(brokenCount + " 失效");
                statusEl.style.color = (conflictCount || brokenCount) ? "var(--text-warning)" : "var(--text-muted)";
                statusEl.title = statusEl.textContent = parts.join(" · ");
                row.appendChild(statusEl);
            }
            box.appendChild(row);
        }
        parent.appendChild(box);
    }

    function renderBrokenLinks(parent, scope) {
        const items = [];
        for (const hState of scope.harnessStates) {
            for (const broken of hState.brokenLinks) {
                items.push({ harnessName: hState.name, broken });
            }
        }
        if (!items.length) return;

        const card = el("div",
            "border:1px solid var(--background-modifier-border);border-radius:6px;padding:12px 14px;margin-top:12px;");
        card.appendChild(el("div", "font-weight:600;margin-bottom:8px;color:var(--text-warning);",
            "失效链接（" + items.length + "）"));
        for (const item of items) {
            const row = el("div",
                "display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0;" +
                "border-top:1px solid var(--background-modifier-border);");
            const meta = el("div", "flex:1;min-width:200px;");
            meta.appendChild(el("div", null, item.harnessName + " / " + item.broken.name));
            meta.appendChild(el("div",
                "font-family:var(--font-monospace);font-size:var(--am-font-secondary);color:var(--text-muted);word-break:break-all;",
                item.broken.linkPath));
            const cleanBtn = el("button", "font-size:var(--am-font-control);", "清理");
            cleanBtn.onclick = async () => {
                cleanBtn.disabled = true;
                try {
                    await exclusive(() => cleanBrokenLink(history, item.broken, item.harnessName));
                    new Notice("已清理失效链接：" + item.broken.name);
                    await safeRefresh();
                } catch (error) {
                    cleanBtn.disabled = false;
                    await showMessage("清理失败", error.message || String(error));
                }
            };
            row.appendChild(meta);
            row.appendChild(cleanBtn);
            card.appendChild(row);
        }
        parent.appendChild(card);
    }

    function renderLinkSwitch(parent, scope, skill, harness, linked) {
        const toggle = new ToggleComponent(parent).setValue(linked);
        const control = toggle.toggleEl;
        control.setAttribute("role", "switch");
        control.setAttribute("aria-label", skill.name + " 链接到 " + harness.name);
        control.setAttribute("aria-checked", String(linked));
        toggle.onChange(async enable => {
            control.setAttribute("aria-checked", String(enable));
            if (enable === linked) return;
            toggle.setDisabled(true);
            try {
                await exclusive(() => enable
                    ? distributeSingleSkill(history, scope, skill, harness)
                    : unlinkSingleSkill(history, skill, harness));
                linked = enable;
                new Notice(enable ? "已分发 " + skill.name + " → " + harness.name : "已取消链接：" + skill.name);
            } catch (error) {
                toggle.setValue(linked);
                await showMessage(enable ? "分发失败" : "取消链接失败", error.message || String(error));
            }
            await safeRefresh();
            toggle.setDisabled(false);
        });
    }

    function appendEmptyCells(row, count, tag) {
        if (!count) return;
        const spacer = el(tag, SKILL_CELL_STYLE);
        spacer.colSpan = count;
        spacer.setAttribute("aria-hidden", "true");
        row.appendChild(spacer);
    }

    function renderSkillRow(parent, scope, skill, emptyHarnessColumns) {
        const row = el("tr");
        const info = el("th", SKILL_CELL_STYLE + "text-align:left;font-weight:400;");
        info.setAttribute("scope", "row");
        const infoLine = el("div", "display:flex;align-items:center;gap:8px;");
        const infoText = el("div", "flex:1;min-width:0;");
        infoLine.appendChild(infoText);
        info.appendChild(infoLine);
        const titleLine = el("div", "display:flex;align-items:baseline;gap:8px;line-height:1.5;");
        const name = el("button", TRUNCATE_STYLE +
            "display:block;text-align:left;padding:0;height:auto;min-height:0;border:0;box-shadow:none;" +
            "background:transparent;color:var(--text-accent);font:inherit;font-weight:600;" +
            "font-size:var(--am-font-primary);cursor:pointer;", skill.name);
        name.type = "button";
        name.title = skill.name;
        name.onclick = () => openViewSkillModal(skill);
        titleLine.appendChild(name);
        infoText.appendChild(titleLine);

        const descriptionLine = el("div",
            "display:flex;align-items:baseline;gap:8px;line-height:1.5;font-size:var(--am-font-secondary);");
        const summary = skill.description || "（无 description 说明）";
        const description = el("span", TRUNCATE_STYLE + "color:var(--text-muted);", summary);
        description.title = summary;
        descriptionLine.appendChild(description);
        infoText.appendChild(descriptionLine);

        if (skill.issues.length) {
            const warning = el("button",
                "display:inline-flex;align-items:center;gap:4px;flex-shrink:0;padding:0;height:auto;min-height:0;" +
                "border:0;background:transparent;box-shadow:none;font:inherit;white-space:nowrap;cursor:pointer;" +
                "color:var(--text-error);", "检查异常（" + skill.issues.length + "）");
            warning.type = "button";
            warning.setAttribute("aria-expanded", "false");
            const arrow = el("span", "border:4px solid transparent;border-left-color:currentColor;border-right:0;");
            arrow.setAttribute("aria-hidden", "true");
            warning.prepend(arrow);
            const issues = el("div", "color:var(--text-error);overflow-wrap:anywhere;", "问题：" + skill.issues.join("；"));
            issues.hidden = true;
            warning.onclick = () => {
                issues.hidden = !issues.hidden;
                warning.setAttribute("aria-expanded", String(!issues.hidden));
                arrow.style.transform = issues.hidden ? "" : "rotate(90deg)";
            };
            titleLine.appendChild(warning);
            infoText.appendChild(issues);
        }
        row.appendChild(info);

        const kind = skill.source.kind;
        const upstream = UPSTREAMS[kind];
        if (upstream) renderUpstreamUpdate(infoLine, descriptionLine, skill, upstream);

        const typeCell = el("td", SKILL_CELL_STYLE);
        const typeSelect = skillTypeSelect("类型", skill.source.kind);
        typeSelect.title = skill.name;
        typeSelect.onchange = () => changeSkillType(typeSelect, skill);
        typeCell.appendChild(typeSelect);
        row.appendChild(typeCell);

        const actionCell = el("td", SKILL_CELL_STYLE + "text-align:center;");
        const editBtn = el("button", SKILL_ACTION_STYLE +
            "display:inline-flex;align-items:center;justify-content:center;width:28px;padding:0;--icon-size:14px;");
        editBtn.type = "button";
        editBtn.title = upstream ? "修改链接" : "编辑";
        editBtn.setAttribute("aria-label", editBtn.title);
        setIcon(editBtn, "pencil");
        editBtn.onclick = () => upstream ? openSourceLinkModal(kind, skill) : openEditSkillModal(skill);
        actionCell.appendChild(editBtn);
        row.appendChild(actionCell);

        appendEmptyCells(row, emptyHarnessColumns, "td");

        if (scope.harnessStates.length) {
            for (const hState of scope.harnessStates) {
                const cell = el("td", SKILL_CELL_STYLE);
                const line = el("div", "display:flex;align-items:center;justify-content:center;gap:4px;flex-wrap:wrap;text-align:center;");
                cell.appendChild(line);
                if (hState.status === "whole-dir-linked") {
                    const status = el("span", "color:var(--text-muted);", "整目录已链接");
                    status.title = "整目录已链接（需先转换再单独分发）";
                    line.appendChild(status);
                } else if (hState.status === "dir-conflict") {
                    const status = el("span", "color:var(--text-error);", "目录冲突");
                    status.title = hState.reason;
                    line.appendChild(status);
                } else {
                    const sState = hState.skills[skill.name];
                    if (sState.status === "linked" || sState.status === "unlinked") {
                        renderLinkSwitch(line, scope, skill, hState, sState.status === "linked");
                    } else if (sState.status === "broken") {
                        const status = el("span", "color:var(--text-warning);", "失效");
                        status.title = sState.reason;
                        line.appendChild(status);
                        const cleanBtn = el("button", SKILL_ACTION_STYLE, "清理");
                        cleanBtn.onclick = async () => {
                            cleanBtn.disabled = true;
                            try {
                                await exclusive(() => cleanBrokenLink(history, { name: skill.name, linkPath: sState.linkPath }, hState.name));
                                new Notice("已清理失效链接：" + skill.name);
                                await safeRefresh();
                            } catch (error) {
                                cleanBtn.disabled = false;
                                await showMessage("清理失败", error.message || String(error));
                            }
                        };
                        line.appendChild(cleanBtn);
                    } else {
                        const status = el("span", TRUNCATE_STYLE + "color:var(--text-error);", "冲突：" + sState.reason);
                        status.title = status.textContent;
                        line.appendChild(status);
                    }
                }
                row.appendChild(cell);
            }
        }

        parent.appendChild(row);
    }

    function renderUpstreamUpdate(infoLine, descriptionLine, skill, upstream) {
        const kind = skill.source.kind;
        const checker = checks[kind];
        const updateBtn = el("button", SKILL_ACTION_STYLE + "flex-shrink:0;", "更新");
        updateBtn.type = "button";
        updateBtn.className = "mod-cta";
        const updateInfo = el("span", TRUNCATE_STYLE + "max-width:55%;flex-shrink:0;");
        descriptionLine.appendChild(updateInfo);

        const canUpdate = result => result?.status === "update-available" || result?.status === "unknown-baseline";
        const updateStatus = () => {
            const result = checker.status(skill.source);
            const available = canUpdate(result);
            if (available && !updateBtn.parentElement) infoLine.appendChild(updateBtn);
            if (!available && updateBtn.parentElement) updateBtn.remove();
            updateInfo.textContent = updateInfo.title = formatCheckStatus(result, kind);
            updateInfo.hidden = !updateInfo.textContent;
            updateInfo.style.color = available ? "var(--text-accent)" : "var(--text-muted)";
        };
        updateBtn.onclick = async () => {
            if (updateBtn.disabled || !canUpdate(checker.status(skill.source))) {
                updateStatus();
                return;
            }
            updateBtn.disabled = true;
            try {
                const res = await exclusive(() => upstream.updateSkill(history, stateRoot, skill, checker));
                if (res) new Notice("已更新 " + skill.name + "（" + res.label + "）");
                await safeRefresh();
            } catch (error) {
                await showMessage("更新失败", error.message || String(error));
            } finally {
                updateBtn.disabled = false;
                updateStatus();
            }
        };
        updateStatus();
        updateRows.push(updateStatus);
    }

    function renderSkillTable(parent, scope, harnessColumns) {
        const scroll = el("div", "overflow-x:auto;max-width:100%;");
        scroll.tabIndex = 0;
        scroll.setAttribute("aria-label", "技能");
        const fixedWidth = SKILL_NAME_MIN_WIDTH + SKILL_ACTION_WIDTH + harnessColumns * SKILL_HARNESS_WIDTH;
        const table = el("table", "width:100%;border-collapse:collapse;table-layout:fixed;margin:0;" +
            "min-width:calc(" + fixedWidth + "px + " + SKILL_TYPE_WIDTH + ");");
        const colgroup = el("colgroup");
        colgroup.appendChild(el("col"));
        colgroup.appendChild(el("col", "width:" + SKILL_TYPE_WIDTH + ";"));
        colgroup.appendChild(el("col", "width:" + SKILL_ACTION_WIDTH + "px;"));
        if (harnessColumns) {
            const harnessCols = el("col", "width:" + SKILL_HARNESS_WIDTH + "px;");
            harnessCols.span = harnessColumns;
            colgroup.appendChild(harnessCols);
        }
        table.appendChild(colgroup);

        const head = el("thead");
        const columns = el("tr");
        const appendHeader = (label, alignment) => {
            const header = el("th", SKILL_CELL_STYLE + TRUNCATE_STYLE + "text-align:" + alignment + ";", label);
            header.setAttribute("scope", "col");
            header.title = label;
            columns.appendChild(header);
        };
        const emptyHarnessColumns = harnessColumns - scope.harnessStates.length;
        appendHeader("技能", "left");
        appendHeader("类型", "left");
        appendHeader("操作", "center");
        appendEmptyCells(columns, emptyHarnessColumns, "th");
        for (const tool of scope.harnessStates) appendHeader(tool.name, "center");
        head.appendChild(columns);
        table.appendChild(head);
        const body = el("tbody");
        for (const skill of scope.skills) renderSkillRow(body, scope, skill, emptyHarnessColumns);
        table.appendChild(body);
        scroll.appendChild(table);
        parent.appendChild(scroll);
    }

    function renderInitError(error) {
        const nextArea = el("div");
        tabBar.empty();
        checkUpdateButtons.length = 0;
        const card = el("div",
            "border:1px solid var(--background-modifier-border);border-radius:6px;padding:14px;");
        card.appendChild(el("div", "font-weight:600;margin-bottom:6px;", "技能管理不可用"));
        card.appendChild(el("div", "color:var(--text-error);white-space:pre-wrap;line-height:1.6;",
            error && error.message ? error.message : String(error)));
        nextArea.appendChild(card);
        if (area) area.remove();
        area = nextArea;
        content.appendChild(area);
    }

    function render(nextScopes) {
        scopes = nextScopes;
        updateRows.length = 0;
        checkUpdateButtons.length = 0;
        const prevScroll = content.scrollTop || 0;
        const nextArea = el("div");
        const harnessColumns = scopes.reduce((count, scope) => Math.max(count, scope.harnessStates.length), 0);

        tabBar.empty();
        const tabs = {};
        const panes = {};

        const activateTab = key => {
            activeScopeKey = key;
            for (const scope of scopes) {
                const active = scope.key === key;
                tabs[scope.key].style.cssText = active ? TAB_ACTIVE_STYLE : TAB_BASE_STYLE;
                panes[scope.key].style.display = active ? "" : "none";
            }
        };

        for (const scope of scopes) {
            const tab = el("button", null, scope.name + "（" + scope.skills.length + "）");
            tab.onclick = () => activateTab(scope.key);
            tabs[scope.key] = tab;
            const pane = el("div");
            panes[scope.key] = pane;
            tabBar.appendChild(tab);
            nextArea.appendChild(pane);

            const secHeader = el("div",
                "margin:6px 0 10px;padding:8px 12px;background:var(--background-secondary);border-radius:6px;" +
                "display:flex;align-items:center;gap:10px;flex-wrap:wrap;");
            const secMeta = el("div", "flex:1 1 160px;min-width:0;");
            secMeta.appendChild(el("div", "font-weight:600;", scope.name));
            const sourcePath = el("div", TRUNCATE_STYLE +
                "font-size:var(--am-font-secondary);color:var(--text-muted);margin-top:3px;font-family:var(--font-monospace);",
                "源目录：" + scope.sourceRoot);
            sourcePath.title = scope.sourceRoot;
            secMeta.appendChild(sourcePath);
            const manageBtn = el("button", "flex-shrink:0;font-size:var(--am-font-control);", "管理分发目标");
            manageBtn.type = "button";
            manageBtn.onclick = () => openTargetsModal(scope.kind === "user");
            const createBtn = el("button", "flex-shrink:0;font-size:var(--am-font-control);", "新建技能");
            createBtn.type = "button";
            createBtn.onclick = () => openCreateMenu(createBtn, scope);
            const checkBtn = el("button", "flex-shrink:0;font-size:var(--am-font-control);", "检查更新");
            checkBtn.type = "button";
            checkBtn.title = "检查所有仓库的 GitHub 和 ClawHub 技能";
            checkBtn.onclick = runManualUpdateCheck;
            checkUpdateButtons.push(checkBtn);
            const scopeActions = el("div", "display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-left:auto;max-width:100%;");
            scopeActions.appendChild(createBtn);
            scopeActions.appendChild(manageBtn);
            scopeActions.appendChild(checkBtn);
            secHeader.appendChild(secMeta);
            secHeader.appendChild(scopeActions);
            pane.appendChild(secHeader);

            renderHarnessSummary(pane, scope);

            if (!scope.skills.length) {
                const emptyCard = el("div",
                    "border:1px solid var(--background-modifier-border);border-radius:6px;padding:14px;" +
                    "font-size:var(--am-font-secondary);color:var(--text-muted);",
                    "当前目录中尚未发现含 SKILL.md 的技能子文件夹。");
                pane.appendChild(emptyCard);
            } else {
                renderSkillTable(pane, scope, harnessColumns);
            }
            renderBrokenLinks(pane, scope);
        }

        const defaultKey = scopes.some(scope => scope.key === activeScopeKey)
            ? activeScopeKey
            : (scopes[0]?.key || null);
        if (defaultKey) activateTab(defaultKey);

        if (area) area.remove();
        area = nextArea;
        content.appendChild(area);
        content.scrollTop = prevScroll;
    }

    async function refreshPanel() {
        const token = ++renderToken;
        const nextScopes = loadScopes();
        if (closed || token !== renderToken) return;
        render(nextScopes);
        refreshHistory();
    }

    async function safeRefresh() {
        try {
            await refreshPanel();
        } catch (error) {
            if (!stateRoot && !closed) {
                renderInitError(error);
                refreshHistory();
                return;
            }
            if (!closed) await showMessage("刷新失败", error && error.message ? error.message : String(error));
        }
    }

    const refreshButton = el("button", "font-size:var(--am-font-control);", "刷新");
    const undoButton = el("button", "font-size:var(--am-font-control);", "撤销上次操作");
    const bulkButton = el("button", "font-size:var(--am-font-control);", "一键分发");
    listActions.appendChild(refreshButton);

    function refreshUpdateButtons() {
        const hasUpstream = scopes.some(scope => scope.skills.some(skill => Object.hasOwn(UPSTREAMS, skill.source.kind)));
        const disabled = !stateRoot || !hasUpstream || manualCheckRunning;
        const label = manualCheckRunning ? "检查中" : "检查更新";
        for (const button of checkUpdateButtons) {
            button.disabled = disabled;
            button.textContent = label;
        }
    }

    refreshHistory = () => {
        const op = history ? history.latest() : null;
        last.textContent = op ? "上次操作：" + op.label : "";
        undoButton.disabled = !op;
        refreshUpdateButtons();
        bulkButton.disabled = !stateRoot;
    };

    refreshButton.onclick = async () => {
        if (plugin.skillsBusy) return;
        refreshButton.disabled = true;
        try {
            await safeRefresh();
        } finally {
            if (!closed) refreshButton.disabled = false;
        }
    };

    async function checkUpdates(force) {
        const sources = scopes.flatMap(scope => scope.skills.map(skill => skill.source))
            .filter(source => Object.hasOwn(UPSTREAMS, source.kind));
        const uniqueSources = new Map(sources.map(source => [source.kind + ":" + source.url, source]));
        for (const source of uniqueSources.values()) {
            if (closed) return;
            const checker = checks[source.kind];
            if (!force && checker.status(source)?.latestRevision) continue;
            try {
                await checker.fetchLatest(source.url);
            } catch {
                // 查询错误由对应技能行展示，其余来源继续检查。
            }
            if (closed) return;
            for (const update of updateRows) update();
        }
        if (force && !closed) {
            const results = sources.map(source => checks[source.kind].status(source));
            const updates = results.filter(result => result?.status === "update-available").length;
            const failed = results.filter(result => result?.error).length;
            const latest = results.length - updates - failed;
            new Notice(`检查完成：${updates} 个有更新，${latest} 个无更新或待建基线` +
                (failed ? `，${failed} 个失败` : ""));
        }
    }

    async function runManualUpdateCheck() {
        if (manualCheckRunning) return;
        manualCheckRunning = true;
        refreshUpdateButtons();
        try {
            await checkUpdates(true);
        } finally {
            manualCheckRunning = false;
            if (!closed) refreshUpdateButtons();
        }
    }

    undoButton.onclick = async () => {
        if (!history) return;
        try {
            const restored = await exclusive(() => history.undo(files => showConfirm(
                "撤销上次操作",
                "以下目标在操作后又有修改。继续撤销会覆盖这些修改：\n" + files.join("\n"),
                "继续撤销"
            )));
            if (restored) await safeRefresh();
        } catch (error) {
            await showMessage("撤销失败", error.message || String(error));
        }
    };

    bulkButton.onclick = async () => {
        if (!stateRoot) return;
        try {
            const result = await exclusive(() => distributeAllSkills(history, loadScopes()));
            if (result.createdCount > 0) {
                new Notice("一键分发完成：新建 " + result.createdCount + " 个链接" +
                    (result.skippedWholeDir ? "（跳过 " + result.skippedWholeDir + " 个整目录链接）" : ""));
                await safeRefresh();
            } else {
                const msg = result.skippedWholeDir || result.skippedConflicts
                    ? `没有可新建的链接（跳过 ${result.skippedWholeDir} 个整目录链接、${result.skippedConflicts} 处冲突或失效）。`
                    : "所有技能链接均已就绪。";
                await showMessage("一键分发技能", msg);
            }
        } catch (error) {
            await showMessage("一键分发失败", error.message || String(error));
        }
    };

    record.appendChild(undoButton);
    actions.appendChild(bulkButton);

    async function enterPanel() {
        await safeRefresh();
        if (!closed) void checkUpdates(false);
    }

    return {
        ready: enterPanel(),
        refresh: enterPanel,
        destroy: () => { closed = true; },
        isBusy: () => Boolean(plugin.skillsBusy),
    };
}

module.exports = { mountSkills };
