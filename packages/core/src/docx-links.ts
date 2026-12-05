import { dailyLinkKey, type DailyLinkInput } from "./daily-links";
import { load } from "cheerio";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";

export const maxDocxBytes = 5 * 1024 * 1024;
export const maxDocxFiles = 6;
const maxPartBytes = 4 * 1024 * 1024;
const maxXmlBytes = 12 * 1024 * 1024;
const maxLinks = 1500;
const relevantPart =
  /^(?:\[Content_Types\]\.xml|word\/(?:document|header\d+|footer\d+|endnotes|footnotes|comments\d*)\.xml|word\/_rels\/(?:document|header\d+|footer\d+|endnotes|footnotes|comments\d*)\.xml\.rels)$/;

export class DocxProblem extends Error {}

function openDocx(buffer: Buffer) {
  return new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(
      buffer,
      { lazyEntries: true, validateEntrySizes: true },
      (error, zip) => {
        if (error || !zip)
          reject(new DocxProblem("Не удалось открыть файл DOCX."));
        else resolve(zip);
      },
    );
  });
}

function readEntry(zip: ZipFile, entry: Entry) {
  return new Promise<Buffer>((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error ?? new Error("Missing stream"));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxPartBytes)
          stream.destroy(new DocxProblem("Слишком большой раздел DOCX."));
        else chunks.push(chunk);
      });
      stream.once("error", reject);
      stream.once("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

function readParts(
  zip: ZipFile,
  parse: (name: string, buffer: Buffer) => void,
) {
  return new Promise<void>((resolve, reject) => {
    let total = 0;
    const visited = new Set<string>();
    zip.once("error", reject);
    zip.once("end", resolve);
    zip.on("entry", (entry: Entry) => {
      if (!relevantPart.test(entry.fileName)) {
        zip.readEntry();
        return;
      }
      if (visited.has(entry.fileName)) {
        reject(new DocxProblem("В документе есть повторяющиеся разделы."));
        return;
      }
      visited.add(entry.fileName);
      total += entry.uncompressedSize;
      if (entry.uncompressedSize > maxPartBytes || total > maxXmlBytes) {
        reject(
          new DocxProblem("Слишком большой объём распакованных разделов DOCX."),
        );
        return;
      }
      void readEntry(zip, entry)
        .then((buffer) => {
          parse(entry.fileName, buffer);
          zip.readEntry();
        })
        .catch(reject);
    });
    zip.readEntry();
  });
}

function xmlText(buffer: Buffer) {
  const encoding =
    buffer[0] === 255 && buffer[1] === 254
      ? "utf-16le"
      : buffer[0] === 254 && buffer[1] === 255
        ? "utf-16be"
        : "utf-8";
  const xml = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new DocxProblem("Документ содержит неподдерживаемые объявления XML.");
  return xml;
}

function visibleUrl(input: string) {
  let value = input.replace(/[.,!?;:…»”]+$/u, "");
  for (const [open, close] of [
    ["(", ")"],
    ["[", "]"],
  ]) {
    const count = (character: string) => value.split(character).length;
    while (value.endsWith(close) && count(close) > count(open))
      value = value.slice(0, -1);
  }
  return value;
}

export async function collectDocxLinks(
  buffer: Buffer,
): Promise<DailyLinkInput[]> {
  if (buffer.length > maxDocxBytes)
    throw new DocxProblem("Размер файла превышает 5 МБ.");
  const { dailyUrl } = await import("../../../browser-extension/daily-url.mjs");
  const zip = await openDocx(buffer);
  try {
    if (zip.entryCount > 3000)
      throw new DocxProblem("Слишком много разделов DOCX.");
    let document = false;
    let wordPackage = false;
    const links = new Map<string, DailyLinkInput>();
    function add(raw: string) {
      const url = dailyUrl(raw.trim());
      if (!url || links.has(url)) return;
      if (links.size >= maxLinks)
        throw new DocxProblem("В одном файле допускается до 1500 ссылок.");
      links.set(url, {
        key: dailyLinkKey(url),
        url,
      });
    }
    function scanText(text: string) {
      for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'«»“”]+/gi))
        add(visibleUrl(match[0]));
    }

    await readParts(zip, (name, buffer) => {
      const $ = load(xmlText(buffer), { xml: true });
      const local = (tag: string) => tag.split(":").at(-1);
      const nodes = (tag: string) =>
        $("*").filter(
          (_index, element) => "name" in element && local(element.name) === tag,
        );
      if (name === "[Content_Types].xml") {
        wordPackage = nodes("Override")
          .toArray()
          .some(
            (element) =>
              $(element).attr("PartName") === "/word/document.xml" &&
              $(element).attr("ContentType") ===
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
          );
        return;
      }
      if (name.endsWith(".rels")) {
        nodes("Relationship").each((_index, element) => {
          const relationship = $(element);
          if (relationship.attr("Type")?.endsWith("/hyperlink"))
            add(relationship.attr("Target") ?? "");
        });
        return;
      }
      if (name === "word/document.xml") document = nodes("document").length > 0;
      nodes("p").each((_index, element) => {
        let visible = "";
        let instruction = "";
        const pending = $(element).contents().toArray().reverse();
        while (pending.length) {
          const child = pending.pop()!;
          if (!("attribs" in child)) continue;
          const tag = local(child.name);
          if (tag === "p") continue;
          if (tag === "t" || tag === "instrText") {
            const text = child.children
              .flatMap((node) => (node.type === "text" ? [node.data] : []))
              .join("");
            if (tag === "t") visible += text;
            else instruction += text;
            continue;
          }
          if (tag === "br" || tag === "tab" || tag === "cr") visible += " ";
          if (tag === "fldSimple") {
            scanText(
              Object.entries(child.attribs).find(
                ([name]) => local(name) === "instr",
              )?.[1] ?? "",
            );
          }
          for (let index = child.children.length - 1; index >= 0; index--)
            pending.push(child.children[index]);
        }
        scanText(visible);
        scanText(instruction);
      });
    });
    if (!document || !wordPackage)
      throw new DocxProblem("Файл не является документом Word DOCX.");
    return [...links.values()];
  } catch (error) {
    if (error instanceof DocxProblem) throw error;
    throw new DocxProblem("Не удалось прочитать структуру DOCX.");
  } finally {
    zip.close();
  }
}
