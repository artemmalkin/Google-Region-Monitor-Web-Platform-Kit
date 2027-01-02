import { readFile } from "node:fs/promises";
import { crc32 } from "node:zlib";
import type { Plugin } from "vite";

const root = new URL("../../browser-extension/", import.meta.url);
const files = [
  "manifest.json",
  "background.js",
  "connection.js",
  "rss.js",
  "rss-url.mjs",
  "diagnostics.js",
  "content-runtime.js",
  "permissions.js",
  "protocol.js",
  "site-bridge.js",
  "popup.html",
  "popup.css",
  "popup.js",
  "clean-tracking.js",
  "history.js",
  "history-badge.js",
  "history-badge.css",
  "daily-url.mjs",
  ...[16, 32, 48, 128].map((size) => `icons/icon-${size}.png`),
];

async function assets() {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let size = 0;
  let directorySize = 0;
  let version = "";
  for (const file of files) {
    const data = await readFile(new URL(file, root));
    if (file === "manifest.json") version = JSON.parse(data.toString()).version;
    const name = Buffer.from("Google-Region-Monitor-Browser-Companion/" + file);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(46);
    descriptor.writeUInt32LE(0x02014b50);
    descriptor.writeUInt16LE(20, 4);
    header.copy(descriptor, 6, 4);
    descriptor.writeUInt32LE(size, 42);
    local.push(header, name, data);
    central.push(descriptor, name);
    size += header.length + name.length + data.length;
    directorySize += descriptor.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(size, 16);
  return [
    {
      fileName: "downloads/companion.zip",
      source: Buffer.concat([...local, ...central, end]),
      mime: "application/zip",
    },
    {
      fileName: "downloads/companion.json",
      source: JSON.stringify({ version, download: "/downloads/companion.zip" }),
      mime: "application/json",
    },
  ];
}

export function companionAssets(): Plugin {
  return {
    name: "grm-companion-assets",
    async generateBundle() {
      for (const { fileName, source } of await assets())
        this.emitFile({ type: "asset", fileName, source });
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (
          !["/downloads/companion.zip", "/downloads/companion.json"].includes(
            request.url ?? "",
          )
        )
          return next();
        void assets()
          .then((items) => {
            const item = items.find(
              ({ fileName }) => "/" + fileName === request.url,
            )!;
            response.setHeader("Content-Type", item.mime);
            response.end(item.source);
          })
          .catch(next);
      });
    },
  };
}
