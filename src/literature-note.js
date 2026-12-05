const { parseYaml } = require("obsidian");

const types = ["新闻报道", "观点视角", "知识教程"];
const typeProperty = /^(content_type:)([ \t]*)(?:(["'])(新闻报道|观点视角|知识教程)?\3|(新闻报道|观点视角|知识教程))?([ \t]*(?:#.*)?)$/gm;

function hasOpenFence(markdown) {
    let fence;
    for (const line of markdown.split(/\r?\n/)) {
        const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
        if (!match) continue;
        const [, marker, trailing] = match;
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length && !trailing.trim()) fence = undefined;
    }
    return Boolean(fence);
}

function readLiteratureNote(text) {
    const header = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*\r?\n)/m.exec(text);
    if (!header || header.index !== 0) return;
    const [, opening, properties, closing] = header;
    let metadata;
    try {
        metadata = parseYaml(properties);
    } catch {
        return;
    }
    if (metadata?.note_type !== "文献笔记" || !Object.hasOwn(metadata, "content_type")) return;
    if (metadata.content_type !== null && metadata.content_type !== "" && !types.includes(metadata.content_type)) return;
    if ([...properties.matchAll(typeProperty)].length !== 1) return;

    const body = text.slice(header[0].length);
    const section = /^((?:[ \t]*\r?\n)*# 总结提炼[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*\r?\n)([\s\S]*)$/m.exec(body);
    if (!section || section.index !== 0) return;
    const [, heading, existing, separator, source] = section;
    if (!source.trim() || /^#(?:[ \t]|$)/m.test(existing) || hasOpenFence(existing)) return;
    if (existing.trim() && !/\r?\n[ \t]*\r?\n$/.test(existing)) return;

    return { opening, properties, closing, heading, separator, source };
}

function readLiteratureSummary(response) {
    const match = /^内容类型：[ \t]*(新闻报道|观点视角|知识教程)\r?\n[ \t]*\r?\n([\s\S]+)$/.exec(response.trim());
    if (!match) return;
    const [, type, summary] = match;
    if (!/^## [^\r\n]+\r?\n\s*\S/.test(summary)) return;
    if (/^(?:#(?:[ \t]|$)|---[ \t]*$)/m.test(summary) || hasOpenFence(summary)) return;
    return { type, summary };
}

function writeLiteratureSummary(note, result) {
    const { opening, properties, closing, heading, separator, source } = note;
    // 只替换属性值，保留现有 YAML 中的注释、顺序和其它字段。
    const updated = properties.replace(typeProperty, (_, name, space, quote, quotedType, plainType, suffix) => {
        const delimiter = quote || "";
        const comment = suffix.startsWith("#") ? " " + suffix : suffix;
        return [name, space || " ", delimiter, result.type, delimiter, comment].join("");
    });
    const lineBreak = opening.endsWith("\r\n") ? "\r\n" : "\n";
    const summary = result.summary.replace(/\r?\n/g, lineBreak);
    return opening + updated + closing + heading + lineBreak + summary + lineBreak.repeat(2) + separator + source;
}

module.exports = { readLiteratureNote, readLiteratureSummary, writeLiteratureSummary };
