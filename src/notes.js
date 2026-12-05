const { Notice } = require("obsidian");
const https = require("node:https");
const { Readable } = require("node:stream");
const { json } = require("node:stream/consumers");
const { getModelConnection } = require("./models");
const { readLiteratureNote, readLiteratureSummary, writeLiteratureSummary } = require("./literature-note");

const defaultSummary = [
    "通读原文，从新闻报道、观点视角、知识教程中选择一个最符合的类型。",
    "第一行按「内容类型：观点视角」的格式输出类型，空一行后输出 Markdown 二级标题和中文摘要，保留关键事实、数字和结论。",
    "如果原文不完整，只输出「内容不完整」。",
    "",
    "{activeNote}",
].join("\n");

function requestHttps(endpoint, { method, headers, body, signal }) {
    return new Promise((resolve, reject) => {
        const request = https.request(endpoint, { method, headers, signal }, response => {
            const status = response.statusCode;
            if (status < 200 || status >= 300) {
                response.destroy();
                resolve({ ok: false, status });
                return;
            }
            const isJson = response.headers["content-type"]?.includes("application/json");
            resolve({
                ok: true,
                body: isJson ? undefined : Readable.toWeb(response),
                json: () => json(response),
            });
        });
        request.on("error", reject);
        request.end(body);
    });
}

async function requestText({ endpoint, model, credential, requestOptions }, prompt, signal, onText, requireComplete = false) {
    const payload = {
        model, messages: [{ role: "user", content: prompt }],
        stream: true, temperature: 0.3, max_tokens: 2000,
        ...requestOptions,
    };
    const isSiliconFlow = new URL(endpoint).hostname === "api.siliconflow.cn";
    if (isSiliconFlow) payload.enable_thinking = false;
    // 硅基流动的跨域预检未明确放行 Authorization。桌面端 HTTPS 请求仍可流式读取。
    const send = isSiliconFlow ? requestHttps : fetch;
    const response = await send(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
        body: JSON.stringify(payload), signal,
    });
    if (!response.ok) throw new Error("模型接口返回 HTTP " + response.status + "。");
    if (response.headers?.get("content-type")?.includes("application/json") || !response.body?.getReader) {
        const result = await response.json();
        if (result.error) throw new Error("模型接口返回错误。");
        const choice = result.choices?.[0];
        if (choice?.message?.content) onText(choice.message.content);
        if (requireComplete && choice?.finish_reason && choice.finish_reason !== "stop") {
            throw new Error("模型在生成时返回错误。");
        }
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let completed = false;
    function consume(line) {
        if (!line.startsWith("data:")) return false;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
            completed = true;
            return true;
        }
        if (!data) return false;
        const item = JSON.parse(data);
        if (item.error) throw new Error("模型在生成时返回错误。");
        const choice = item.choices?.[0];
        if (choice?.delta?.content) onText(choice.delta.content);
        if (requireComplete && choice?.finish_reason) {
            if (choice.finish_reason !== "stop") throw new Error("模型在生成时返回错误。");
            completed = true;
        }
        return false;
    }
    try {
        while (true) {
            const { value, done } = await reader.read();
            pending += decoder.decode(value, { stream: !done });
            const lines = pending.split("\n");
            pending = lines.pop();
            if (lines.some(consume)) break;
            if (done) { consume(pending); break; }
        }
        if (requireComplete && !completed) throw new Error("模型在生成时返回错误。");
    } finally {
        try { await reader.cancel?.(); } catch {}
        reader.releaseLock?.();
    }
}

async function summaryPrompt(app, templatePath, source) {
    let template = defaultSummary;
    if (templatePath) {
        const templateFile = app.vault.getAbstractFileByPath(templatePath);
        if (!templateFile) throw new Error("找不到总结模板：" + templatePath);
        template = (await app.vault.read(templateFile)).replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
        // 兼容同时含旧版包装占位符和普通占位符的提示词。
        if (template.replace(/<text>\{activeNote\}<\/text>/g, "").includes("{activeNote}")) {
            template = template.replace(/<text>\{activeNote\}<\/text>\r?\n?/g, "");
        }
    }
    return template.includes("{activeNote}") ? template.replaceAll("{activeNote}", () => source) : template + "\n\n" + source;
}

function showSummaryResult(plugin, response) {
    const modal = plugin.openDialog("AI 总结笔记");
    const preview = modal.contentEl.createEl("textarea");
    preview.readOnly = true;
    preview.value = response;
    preview.style.cssText = "width:100%;min-height:34vh;resize:vertical";
    const buttons = modal.contentEl.createDiv();
    buttons.className = "modal-button-container";
    buttons.createEl("button", { text: "放弃" }).onclick = () => modal.close();
}

async function summarizeNote(plugin) {
    const { app, settings, summaryRequests } = plugin;
    const file = app.workspace.getActiveFile();
    if (!file) throw new Error("请先打开笔记。");
    if (summaryRequests.has(file)) return;

    const controller = new AbortController();
    summaryRequests.set(file, controller);
    let response = "";
    let timer;
    try {
        const connection = getModelConnection(app, settings);
        const editor = app.workspace.activeEditor?.editor;
        const original = editor?.getValue?.() ?? await app.vault.read(file);
        const note = readLiteratureNote(original);
        const prompt = await summaryPrompt(app, settings.singleTemplate, note?.source ?? original);
        if (controller.signal.aborted) return;
        timer = setTimeout(() => controller.abort(), 60000);
        await requestText(connection, prompt, controller.signal, delta => { response += delta; }, true);
        if (controller.signal.aborted) throw new Error("请求超时。");
        clearTimeout(timer);
        if (!response.trim()) throw new Error("模型未返回内容。");

        const result = readLiteratureSummary(response);
        if (!note || !result) {
            showSummaryResult(plugin, response);
            return;
        }
        const sameText = (first, second) => first.replace(/\r\n/g, "\n") === second.replace(/\r\n/g, "\n");
        await app.vault.process(file, current => {
            if (controller.signal.aborted || app.workspace.getActiveFile() !== file ||
                app.workspace.activeEditor?.editor !== editor || !sameText(current, original) ||
                (editor?.getValue && !sameText(editor.getValue(), original))) {
                throw new Error("原笔记或编辑器已变化，请重新运行。");
            }
            const currentNote = readLiteratureNote(current);
            if (!currentNote) throw new Error("原笔记或编辑器已变化，请重新运行。");
            return writeLiteratureSummary(currentNote, result);
        });
    } catch (error) {
        if (!summaryRequests.has(file)) return;
        if (response.trim()) showSummaryResult(plugin, response);
        throw error;
    } finally {
        clearTimeout(timer);
        summaryRequests.delete(file);
    }
}

async function translateSelection(plugin) {
    const { app, settings } = plugin;
    const file = app.workspace.getActiveFile();
    if (!file) throw new Error("请先打开笔记。");
    const editor = app.workspace.activeEditor?.editor;
    const originalSelection = editor?.getSelection() || "";
    if (!originalSelection.trim()) throw new Error("请先选中要翻译的外文。");
    const connection = getModelConnection(app, settings);
    const from = editor?.getCursor?.("from");
    const to = editor?.getCursor?.("to");
    const original = editor?.getValue?.() ?? await app.vault.read(file);
    const prompt = ["请将下面的外文翻译为中文，已有中文保留原文。忠实保留原意、语气和术语，只输出译文。", originalSelection.trim()].join("\n");

    const controller = new AbortController();
    let closed = false;
    const modal = plugin.openDialog("AI 翻译为中文", () => { closed = true; controller.abort(); });
    const body = modal.contentEl;
    const preview = document.createElement("textarea");
    preview.readOnly = true;
    preview.placeholder = "生成中……";
    preview.value = "";
    preview.style.cssText = "width:100%;min-height:34vh;resize:vertical";
    body.appendChild(preview);
    const buttons = document.createElement("div");
    buttons.className = "modal-button-container";
    body.appendChild(buttons);
    function button(label, action) {
        const element = document.createElement("button");
        element.textContent = label;
        element.onclick = action;
        buttons.appendChild(element);
        return element;
    }
    function write(append) {
        if (app.workspace.getActiveFile()?.path !== file.path || app.workspace.activeEditor?.editor !== editor ||
            (editor.getValue && editor.getValue() !== original)) {
            new Notice("原笔记或编辑器已变化，请重新运行。");
            return;
        }
        const text = (append ? originalSelection : "") + preview.value;
        if (from && to) editor.replaceRange(text, from, to);
        else editor.replaceSelection(text);
        modal.close();
    }
    button("放弃", () => modal.close());
    const replace = button("替换", () => write(false));
    const insert = button("插入", () => write(true));
    replace.disabled = insert.disabled = true;
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
        await requestText(connection, prompt, controller.signal, delta => { if (!closed) preview.value += delta; });
        if (!preview.value.trim()) throw new Error("模型未返回内容。");
    } catch (error) {
        if (closed) return;
        if (!controller.signal.aborted || !preview.value) {
            preview.value = controller.signal.aborted ? "请求超时。" : error.message;
            return;
        }
        new Notice("请求超时，可保留已生成的部分。");
    } finally {
        clearTimeout(timer);
    }
    if (!closed) {
        preview.readOnly = false;
        replace.disabled = insert.disabled = !editor;
    }
}
module.exports = { summarizeNote, translateSelection };
