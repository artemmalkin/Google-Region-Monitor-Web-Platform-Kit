import assert from "node:assert/strict";
import { crc32, deflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaClient } from "@prisma/client";
import type { TestContext } from "node:test";
import {
  dailyLinkKey,
  pruneDailyLinks,
} from "../packages/core/src/daily-links";
import { exportData } from "../packages/core/src/data-transfer";
import { dailyMailId, processDailyMail } from "../packages/core/src/daily-mail";
import { randomToken, tokenHash } from "../packages/core/src/identity";

function docx(text: string, relation?: string) {
  const parts: Record<string, string> = {
    "[Content_Types].xml":
      '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "word/document.xml":
      '<w:document xmlns:w="urn:word"><w:body>' +
      text +
      "</w:body></w:document>",
  };
  if (relation)
    parts["word/_rels/document.xml.rels"] =
      '<Relationships><Relationship Type="https://schemas.example.org/hyperlink" Target="' +
      relation +
      '"/></Relationships>';

  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const [part, xml] of Object.entries(parts)) {
    const name = Buffer.from(part);
    const raw = Buffer.from(xml);
    const compressed = deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(name.length, 26);

    const descriptor = Buffer.alloc(46);
    descriptor.writeUInt32LE(0x02014b50);
    descriptor.writeUInt16LE(20, 4);
    header.copy(descriptor, 6, 4);
    descriptor.writeUInt32LE(offset, 42);
    local.push(header, name, compressed);
    central.push(descriptor, name);
    offset += header.length + name.length + compressed.length;
    directorySize += descriptor.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

export async function testDailyLinks(
  t: TestContext,
  base: string,
  origin: string,
  db: PrismaClient,
  adminEmail: string,
) {
  await t.test(
    "daily DOCX batches deduplicate, pair the companion and enforce retention rights",
    async () => {
      const admin = await db.user.findUniqueOrThrow({
        where: { email: adminEmail },
      });
      const standard = await db.permissionGroup.findUniqueOrThrow({
        where: { name: "Standard" },
      });
      const member = await db.user.create({
        data: {
          email: "daily-docx@example.test",
          displayName: "Daily links member",
          status: "ACTIVE",
          groupAssignment: { create: { groupId: standard.id } },
        },
      });
      async function cookie(id: string) {
        const session = randomToken();
        await db.userSession.create({
          data: {
            userId: id,
            tokenHash: tokenHash(session),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        return (
          (origin.startsWith("https:")
            ? "__Host-grm_session="
            : "grm_session=") + session
        );
      }
      const root = await cookie(admin.id);
      const person = await cookie(member.id);
      const request = (path: string, init?: RequestInit) =>
        fetch(base + "/api/v1/" + path, init);
      const article = "https://news.example.org/article";
      const second = "https://news.example.org/second?lang=ru";
      const field = "https://news.example.org/word-field";
      const a = docx(
        "<w:p><w:r><w:t>Источник (https://news.example.</w:t></w:r><w:r><w:t>org/article?utm_medium=feed#top).</w:t></w:r></w:p>" +
          "<w:p><w:r><w:instrText>HYPERLINK &quot;https://news.example.org/</w:instrText></w:r><w:r><w:instrText>word-field&quot;</w:instrText></w:r></w:p>",
        second + "&amp;fbclid=tracking",
      );
      const b = docx(
        '<w:p><w:fldSimple w:instr="HYPERLINK &quot;' +
          field +
          '&quot;"><w:r><w:t>Ссылка</w:t></w:r></w:fldSimple></w:p>',
        article,
      );
      function upload(files: [string, Buffer][], session?: string) {
        const form = new FormData();
        for (const [name, data] of files)
          form.append("files", new Blob([new Uint8Array(data)]), name);
        return request("daily-links/upload", {
          method: "POST",
          headers: { Origin: origin, ...(session && { Cookie: session }) },
          body: form,
        });
      }
      assert.equal((await upload([["test.docx", a]])).status, 401);
      const first = await upload(
        [
          ["Ежедневный.docx", a],
          ["second.docx", b],
          ["broken.docx", Buffer.from("broken")],
        ],
        person,
      );
      assert.equal(first.status, 200);
      const imported = await first.json();
      assert.equal(imported.count, 3);
      assert.deepEqual(imported.files[0], {
        name: "Ежедневный.docx",
        added: 3,
        duplicates: [],
      });
      assert.deepEqual(imported.files[1], {
        name: "second.docx",
        added: 0,
        duplicates: [field, article],
      });
      assert.equal(typeof imported.files[2].error, "string");
      assert.deepEqual(
        new Set(imported.duplicateSources[article]),
        new Set(["Ежедневный.docx", "second.docx"]),
      );
      const repeated = await upload([["repeat.docx", a]], person);
      assert.equal(repeated.status, 200);
      assert.deepEqual(
        new Set((await repeated.json()).files[0].duplicates),
        new Set([article, second, field]),
      );

      const legacyUrl = "https://news.example.org/already-in-history";
      await db.dailyLink.create({
        data: {
          key: dailyLinkKey(legacyUrl),
          url: legacyUrl,
          addedAt: new Date(0),
        },
      });
      function check(text: string, session?: string) {
        return request("daily-links/check", {
          method: "POST",
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            ...(session && { Cookie: session }),
          },
          body: JSON.stringify({ text }),
        });
      }
      const missing = "https://news.example.org/missing";
      const text = [
        article + "?utm_source=team",
        "",
        "  " + article + "#top  ",
        missing,
        legacyUrl,
        "broken url",
        missing,
      ].join("\r\n");
      assert.equal((await check(text)).status, 401);
      const checked = await check(text, person);
      assert.equal(checked.status, 200);
      const batch = await checked.json();
      assert.equal(batch.links[0].url, article);
      assert.deepEqual(batch.links[0].lines, [1, 3]);
      assert.deepEqual(
        new Set(batch.links[0].fileNames),
        new Set(["Ежедневный.docx", "second.docx", "repeat.docx"]),
      );
      assert.deepEqual(batch.links[1], {
        url: missing,
        lines: [4, 7],
        fileNames: null,
      });
      assert.deepEqual(batch.links[2], {
        url: legacyUrl,
        lines: [5],
        fileNames: [],
      });
      assert.deepEqual(batch.invalid, [{ line: 6, text: "broken url" }]);
      assert.equal(await db.dailyLink.count(), 4);
      assert.equal(
        (await check(Array(201).fill(article).join("\n"), person)).status,
        400,
      );

      await db.userPermissionOverride.create({
        data: {
          userId: member.id,
          permissionKey: "daily_links.view",
          scope: "global",
          effect: "DENY",
        },
      });
      assert.equal((await check(text, person)).status, 403);
      const noView = await upload([["repeat.docx", a]], person);
      assert.equal(noView.status, 200);
      assert.equal((await noView.json()).duplicateSources, undefined);
      assert.equal(
        await db.dailyLinkSource.count({
          where: { linkKey: dailyLinkKey(article) },
        }),
        4,
      );
      await db.userPermissionOverride.deleteMany({
        where: { userId: member.id, permissionKey: "daily_links.view" },
      });

      const colleague = await db.user.create({
        data: {
          email: "upload-colleague@example.test",
          displayName: "Upload colleague",
          status: "ACTIVE",
          groupAssignment: { create: { groupId: standard.id } },
        },
      });
      const other = await cookie(colleague.id);
      const adminApi = (
        route: string,
        session: string,
        method = "GET",
        data?: object,
      ) =>
        request(route, {
          method,
          headers: {
            Origin: origin,
            Cookie: session,
            ...(data && { "Content-Type": "application/json" }),
          },
          body: data ? JSON.stringify(data) : undefined,
        });
      const uploadList = (session: string, scope = "own") =>
        adminApi("daily-links/uploads?scope=" + scope, session);
      const undo = (session: string, id: string) =>
        adminApi("daily-links/uploads/" + id, session, "DELETE");
      assert.equal((await uploadList(person, "all")).status, 403);
      await db.userPermissionOverride.create({
        data: {
          userId: member.id,
          permissionKey: "admin.daily_links.manage",
          scope: "global",
          effect: "ALLOW",
        },
      });
      assert.equal((await uploadList(person, "all")).status, 403);
      assert.equal(
        (
          await upload(
            [
              [
                "colleague.docx",
                docx("<w:p><w:r><w:t>" + article + "</w:t></w:r></w:p>"),
              ],
            ],
            other,
          )
        ).status,
        200,
      );
      const colleagueRows = (await (await uploadList(other)).json()).items;
      assert.deepEqual(
        colleagueRows.map(({ fileName }: { fileName: string }) => fileName),
        ["colleague.docx"],
      );
      assert.equal((await undo(person, colleagueRows[0].id)).status, 404);
      assert.equal((await undo(other, colleagueRows[0].id)).status, 200);
      assert.ok(
        await db.dailyLink.findUnique({
          where: { key: dailyLinkKey(article) },
        }),
      );
      const adminRows = (await (await uploadList(root, "all")).json()).items;
      const originalUpload = adminRows.find(
        ({ fileName }: { fileName: string }) => fileName === "Ежедневный.docx",
      );
      assert.equal((await undo(root, originalUpload.id)).status, 200);
      const afterUndo = await (await check(article, person)).json();
      assert.deepEqual(
        new Set(afterUndo.links[0].fileNames),
        new Set(["second.docx", "repeat.docx"]),
      );

      assert.equal(
        (
          await upload(
            [
              [
                "only.docx",
                docx(
                  "<w:p><w:r><w:t>https://news.example.org/only-this-file</w:t></w:r></w:p>",
                ),
              ],
            ],
            person,
          )
        ).status,
        200,
      );
      const own = (await (await uploadList(person)).json()).items;
      const only = own.find(
        ({ fileName }: { fileName: string }) => fileName === "only.docx",
      );
      assert.deepEqual(await (await undo(person, only.id)).json(), {
        removed: 1,
        count: 4,
      });

      assert.equal(
        (
          await adminApi("notices", person, "POST", {
            audience: "everyone",
            title: "Rejected",
            body: "Not sent",
          })
        ).status,
        403,
      );
      assert.equal((await adminApi("notices/recipients", person)).status, 403);
      const target = await adminApi("notices", root, "POST", {
        audience: "selected",
        userIds: [member.id],
        title: "Выбранный",
        body: "Личное уведомление",
      });
      assert.equal(target.status, 201);
      assert.deepEqual(await target.json(), { count: 1 });
      const personNotices = (await (await adminApi("notices", person)).json())
        .items;
      assert.equal(personNotices[0].title, "Выбранный");
      assert.deepEqual(
        (await (await adminApi("notices", other)).json()).items,
        [],
      );
      assert.equal(
        (
          await adminApi("notices/read", other, "POST", {
            id: personNotices[0].id,
          })
        ).status,
        204,
      );
      assert.deepEqual(
        await (await adminApi("notices/unread", person)).json(),
        { count: 1 },
      );
      assert.equal(
        (
          await adminApi("notices/read", person, "POST", {
            id: personNotices[0].id,
          })
        ).status,
        204,
      );
      assert.deepEqual(
        await (await adminApi("notices/unread", person)).json(),
        { count: 0 },
      );
      const notice = personNotices[0].id as string;
      const edit = { title: "Уточнение", body: "Исправленное сообщение" };
      assert.equal((await adminApi("notices/sent", person)).status, 403);
      assert.equal(
        (await adminApi("notices/" + notice, person, "PATCH", edit)).status,
        403,
      );
      const sent = (await (await adminApi("notices/sent", root)).json()).items;
      assert.equal(
        sent.find((item: { id: string }) => item.id === notice).recipientCount,
        1,
      );
      assert.equal(
        (await adminApi("notices/" + notice, root, "PATCH", edit)).status,
        204,
      );
      const changed = (await (await adminApi("notices", person)).json())
        .items[0];
      assert.equal(changed.title, edit.title);
      assert.ok(changed.editedAt);
      assert.equal(changed.readAt, null);
      assert.equal(
        (await adminApi("notices/" + notice, person, "DELETE")).status,
        403,
      );
      assert.equal(
        (await adminApi("notices/" + notice, root, "DELETE")).status,
        204,
      );
      assert.deepEqual(
        (await (await adminApi("notices", person)).json()).items,
        [],
      );
      const everyone = await adminApi("notices", root, "POST", {
        audience: "everyone",
        title: "Для всех",
        body: "Общее уведомление",
      });
      assert.equal(everyone.status, 201);
      assert.equal(
        (await (await adminApi("notices", other)).json()).items[0].title,
        "Для всех",
      );
      await db.userPermissionOverride.deleteMany({
        where: { userId: member.id, permissionKey: "admin.daily_links.manage" },
      });

      async function issue(scope: string) {
        const response = await request("account/api-tokens", {
          method: "POST",
          headers: {
            Origin: origin,
            Cookie: person,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: "Daily companion test",
            scopes: [scope],
          }),
        });
        assert.equal(response.status, 201);
        return (await response.json()).token;
      }
      const token = await issue("daily_links.view");
      const wrongToken = await issue("api.tasks.read");
      const row = await db.dailyLink.findFirstOrThrow({
        where: { url: article },
      });
      const lookup = (secret: string) =>
        request("companion/v1/history/lookup?key=" + row.key, {
          headers: { Authorization: "Bearer " + secret },
        });
      assert.equal((await lookup(wrongToken)).status, 403);
      assert.deepEqual(await (await lookup(token)).json(), { matched: true });
      const lookupMany = (
        secret: string,
        keys: string[],
        sender = "chrome-extension://" + "a".repeat(32),
      ) =>
        request("companion/v1/history/lookup", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + secret,
            "Content-Type": "application/json",
            Origin: sender,
          },
          body: JSON.stringify({ keys }),
        });
      const absent = dailyLinkKey("https://news.example.org/missing");
      assert.equal((await lookupMany(wrongToken, [row.key])).status, 403);
      assert.equal(
        (await lookupMany(token, [row.key], "https://another.example.org"))
          .status,
        403,
      );
      assert.equal(
        (await lookupMany(token, Array(101).fill(row.key))).status,
        400,
      );
      const found = await lookupMany(token, [row.key, absent, row.key]);
      assert.equal(found.status, 200);
      assert.deepEqual(await found.json(), {
        matches: [{ key: row.key, fileNames: ["repeat.docx", "second.docx"] }],
      });
      const standalone = await request("companion/v1/extension/pulse", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ claim: true }),
      });
      assert.equal(standalone.status, 200);
      assert.deepEqual(await standalone.json(), {
        capabilities: { goto: false, history: true },
        job: null,
      });

      const firstBrowser = randomUUID();
      const secondBrowser = randomUUID();
      for (const [clientId, version] of [
        [firstBrowser, "0.5.4"],
        [secondBrowser, "0.5.3"],
        [firstBrowser, "0.5.5"],
      ]) {
        const response = await request("companion/v1/extension/pulse", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
            "X-GRM-Extension-Version": version,
          },
          body: JSON.stringify({ claim: false, batch: { clientId } }),
        });
        assert.equal(response.status, 200);
      }
      const presence = await (await adminApi("admin/presence", root)).json();
      const browsers = presence.accounts.find(
        (account: { id: string }) => account.id === member.id,
      ).browsers;
      assert.deepEqual(
        browsers
          .filter((browser: { version: string | null }) => browser.version)
          .map((browser: { version: string }) => browser.version)
          .sort(),
        ["0.5.3", "0.5.5"],
      );

      const logPath = "admin/users/" + member.id + "/companion-logs";
      assert.equal((await adminApi(logPath, person)).status, 403);
      assert.equal(
        (await adminApi(logPath, person, "PUT", { enabled: true })).status,
        403,
      );
      const off = await (await adminApi(logPath, root)).json();
      assert.deepEqual(off, {
        items: [],
        nextOffset: null,
        enabled: false,
        retentionDays: 7,
      });
      assert.equal(
        (await adminApi(logPath, root, "PUT", { enabled: true })).status,
        200,
      );
      const diagnostic = {
        id: randomUUID(),
        at: Date.now(),
        action: "history",
        reason: "http",
        statusCode: 403,
        count: 2,
      };
      const pulseWith = (events: unknown[]) =>
        request("companion/v1/extension/pulse", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
            "X-GRM-Extension-Version": "0.5.2",
          },
          body: JSON.stringify({ claim: false, events }),
        });
      assert.equal(
        (await pulseWith([{ ...diagnostic, url: article }])).status,
        400,
      );
      for (let attempt = 0; attempt < 2; attempt++)
        assert.deepEqual(await (await pulseWith([diagnostic])).json(), {
          capabilities: { goto: false, history: true },
          diagnostics: true,
          diagnosticsAccepted: true,
          job: null,
        });
      assert.equal((await lookupMany(wrongToken, [row.key])).status, 403);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (
          await db.companionLog.count({
            where: {
              userId: member.id,
              action: "history_request",
              statusCode: 403,
            },
          })
        )
          break;
        await delay(50);
      }
      const logs = await (await adminApi(logPath + "?errors=1", root)).json();
      assert.equal(logs.enabled, true);
      assert.ok(logs.items.every((event: { error: boolean }) => event.error));
      assert.ok(
        logs.items.some(
          (event: { action: string; statusCode: number }) =>
            event.action === "history_request" && event.statusCode === 403,
        ),
      );
      const browserEvents = logs.items.filter(
        (event: { source: string }) => event.source === "browser",
      );
      assert.equal(browserEvents.length, 1);
      assert.equal(browserEvents[0].reason, "http");
      assert.equal(browserEvents[0].version, "0.5.2");
      assert.ok(!JSON.stringify(logs).includes(article));
      assert.ok(!JSON.stringify(logs).includes(token));
      assert.equal(
        (await adminApi(logPath, root, "PUT", { enabled: false })).status,
        200,
      );
      const ignoredId = randomUUID();
      assert.deepEqual(
        await (await pulseWith([{ ...diagnostic, id: ignoredId }])).json(),
        {
          capabilities: { goto: false, history: true },
          job: null,
        },
      );
      assert.equal(
        await db.companionLog.count({ where: { clientEventId: ignoredId } }),
        0,
      );
      assert.equal(
        (await (await adminApi(logPath, root)).json()).enabled,
        false,
      );

      const policy = (session: string) =>
        request("daily-links/policy", {
          method: "PUT",
          headers: {
            Origin: origin,
            Cookie: session,
            "Content-Type": "application/json",
          },
          body: '{"days":14}',
        });
      const clear = (session: string) =>
        request("daily-links", {
          method: "DELETE",
          headers: { Origin: origin, Cookie: session },
        });
      assert.equal((await policy(person)).status, 403);
      assert.equal((await clear(person)).status, 403);
      assert.equal((await policy(root)).status, 200);
      assert.deepEqual(
        (await exportData(db, ["settings"])).settings?.dailyLinks,
        { days: 14 },
      );
      await db.dailyLink.update({
        where: { key: row.key },
        data: { addedAt: new Date(0) },
      });
      await pruneDailyLinks(db);
      assert.deepEqual(await (await lookup(token)).json(), { matched: false });
      assert.deepEqual(await (await lookupMany(token, [row.key])).json(), {
        matches: [],
      });
      assert.equal(await db.dailyLink.count(), 2);
      assert.equal(
        await db.dailyLinkSource.count({ where: { linkKey: row.key } }),
        0,
      );
      assert.deepEqual(await (await clear(root)).json(), { count: 2 });
      assert.equal(await db.dailyLink.count(), 0);
      assert.equal(await db.dailyLinkSource.count(), 0);
      assert.equal(await db.dailyUpload.count(), 0);
    },
  );
  await t.test(
    "IMAP configuration is admin-only and mail imports only DOCX once per UID",
    async () => {
      const owner = await db.user.findUniqueOrThrow({
        where: { email: adminEmail },
      });
      const member = await db.user.findUniqueOrThrow({
        where: { email: "daily-docx@example.test" },
      });
      async function cookie(id: string) {
        const session = randomToken();
        await db.userSession.create({
          data: {
            userId: id,
            tokenHash: tokenHash(session),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
        return (
          (origin.startsWith("https:")
            ? "__Host-grm_session="
            : "grm_session=") + session
        );
      }
      const root = await cookie(owner.id);
      const person = await cookie(member.id);
      const endpoint = base + "/api/v1/daily-links/mail-settings";
      const password = "mail-integration-fixture";
      const settings = {
        enabled: true,
        address: "reports@example.test",
        host: "127.0.0.1",
        port: 13993,
        user: "reports@example.test",
        intervalSeconds: 30,
      };
      const write = (session: string, value: unknown) =>
        fetch(endpoint, {
          method: "PUT",
          headers: {
            Origin: origin,
            Cookie: session,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(value),
        });
      assert.deepEqual(
        await (await fetch(endpoint, { headers: { Cookie: root } })).json(),
        { settings: null },
      );
      assert.equal(
        (await write(person, { ...settings, password })).status,
        403,
      );
      assert.equal((await write(root, { ...settings, password })).status, 200);
      const read = await fetch(endpoint, { headers: { Cookie: root } });
      assert.equal(read.status, 200);
      const { settings: stored } = await read.json();
      assert.deepEqual(stored, {
        ...settings,
        lastCheckedAt: null,
        lastError: false,
      });
      const config = await db.dailyMailSettings.findUniqueOrThrow({
        where: { id: dailyMailId },
      });
      assert.equal(
        Buffer.from(config.secret).includes(Buffer.from(password)),
        false,
      );
      const mailbox = {
        cursorId: tokenHash("fixture-mailbox-cursor"),
        revision: config.revision,
      };
      await db.dailyMailCursor.create({ data: { id: mailbox.cursorId } });

      const source = Buffer.from(
        [
          "From: arbitrary@example.test",
          "Subject: unrelated subject",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="docx-fixture"',
          "",
          "--docx-fixture",
          "Content-Type: text/plain",
          "",
          "https://news.example.org/body-must-not-be-imported",
          "--docx-fixture",
          "Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          'Content-Disposition: attachment; filename="Evening.docx"',
          "Content-Transfer-Encoding: base64",
          "",
          docx(
            "<w:p><w:r><w:t>https://news.example.org/mail-import</w:t></w:r></w:p>",
          ).toString("base64"),
          "--docx-fixture--",
          "",
        ].join("\r\n"),
      );
      await Promise.all([
        processDailyMail(db, mailbox, 1, source),
        processDailyMail(db, mailbox, 1, source),
      ]);
      const upload = await db.dailyUpload.findMany({
        where: { source: "email", fileName: "Evening.docx" },
      });
      assert.equal(upload.length, 1);
      assert.equal(upload[0].ownerId, null);
      assert.deepEqual(
        (await db.dailyLink.findMany()).map(({ url }) => url),
        ["https://news.example.org/mail-import"],
      );
      assert.equal(
        (await write(root, { ...settings, enabled: false })).status,
        200,
      );
      await processDailyMail(db, mailbox, 2, source);
      assert.equal(await db.dailyUpload.count(), 1);
      assert.equal(
        (
          await db.dailyMailCursor.findUniqueOrThrow({
            where: { id: mailbox.cursorId },
          })
        ).lastUid,
        1n,
      );
    },
  );
}
