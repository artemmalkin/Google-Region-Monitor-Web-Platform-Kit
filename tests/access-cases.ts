import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { importCatalog, readCatalog } from "../packages/core/src/catalog";
import { tokenHash } from "../packages/core/src/identity";

type Credentials = { email: string; password: string };

export async function testAccessPhase(
  t: TestContext,
  base: string,
  origin: string,
  db: PrismaClient,
  rootCredentials: Credentials,
) {
  function request(
    path: string,
    method = "GET",
    cookie?: string,
    body?: unknown,
  ) {
    return fetch(base + "/api/v1/" + path, {
      method,
      headers: {
        Origin: origin,
        ...(cookie && { Cookie: cookie }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function success<T>(response: Response, status: number): Promise<T> {
    assert.equal(response.status, status);
    return response.json() as Promise<T>;
  }

  async function signIn(credentials: Credentials) {
    const response = await request(
      "account/login",
      "POST",
      undefined,
      credentials,
    );
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }

  const root = await signIn(rootCredentials);
  const credentials = {
    email: "delegate@example.test",
    password: "example-user-password",
  };
  const path = "account/invitation/accept";
  let current = "";
  let userId = "";
  let groupId = "";
  let privateProfile = "";
  let originalSecret = "";

  await t.test(
    "one-use and reissued invitations, delegated permissions, no secrets in responses",
    async () => {
      const group = await success<{ id: string }>(
        await request("admin/groups", "POST", root, {
          name: "Analysts",
          description: "Test group",
          permissions: [
            "profiles.view",
            "profiles.create_custom",
            "profiles.edit_custom",
          ],
        }),
        201,
      );
      groupId = group.id;
      const invitation = await success<{
        user: { id: string };
        invitationUrl: string;
      }>(
        await request("admin/users", "POST", root, {
          displayName: "Test Analyst",
          email: credentials.email,
          groupId,
        }),
        201,
      );
      userId = invitation.user.id;
      assert.equal("passwordHash" in invitation.user, false);
      assert.equal(new URL(invitation.invitationUrl).origin, origin);
      const token = (url: string) =>
        new URLSearchParams(new URL(url).hash.slice(1)).get("invite") ?? "";
      originalSecret = token(invitation.invitationUrl);
      const newInvite = await success<{ invitationUrl: string }>(
        await request("admin/users/" + userId + "/invitation", "POST", root),
        200,
      );
      const activeToken = token(newInvite.invitationUrl);
      assert.match(activeToken, /^[\w-]{43}$/);
      assert.notEqual(activeToken, originalSecret);
      assert.equal(
        await db.invitation.count({
          where: { userId, tokenHash: tokenHash(activeToken) },
        }),
        1,
      );
      assert.equal(
        (
          await request(path, "POST", undefined, {
            token: originalSecret,
            password: credentials.password,
          })
        ).status,
        404,
      );

      const attempts = await Promise.all(
        [0, 1].map(() =>
          request(path, "POST", undefined, {
            token: activeToken,
            password: credentials.password,
          }),
        ),
      );
      assert.deepEqual(
        attempts.map((response) => response.status).sort(),
        [204, 404],
      );

      current = await signIn(credentials);
      assert.equal((await request("admin/users", "GET", current)).status, 403);
      assert.equal((await request("admin/users", "GET")).status, 401);
      assert.equal(
        (await request("profiles/japan", "GET", current)).status,
        200,
      );
      const rule = "admin/users/" + userId + "/permission";
      assert.equal(
        (
          await request(rule, "PUT", root, {
            permission: "profiles.view",
            profileId: "japan",
            effect: "DENY",
          })
        ).status,
        204,
      );
      assert.equal(
        (await request("profiles/japan", "GET", current)).status,
        404,
      );
      assert.equal(
        (
          await request(rule, "PUT", root, {
            permission: "profiles.view",
            profileId: "japan",
            effect: null,
          })
        ).status,
        204,
      );
      assert.equal(
        (await request("profiles/japan", "GET", current)).status,
        200,
      );
      assert.equal(
        (
          await request("admin/groups/" + groupId, "PATCH", root, {
            isArchived: true,
          })
        ).status,
        200,
      );
      assert.deepEqual(
        await success<unknown[]>(
          await request("profiles", "GET", current),
          200,
        ),
        [],
      );
      assert.equal(
        (
          await request("admin/groups/" + groupId, "PATCH", root, {
            isArchived: false,
          })
        ).status,
        200,
      );
    },
  );

  await t.test(
    "private profiles, publication, stale drafts and catalog import preserve the active revision",
    async () => {
      const config = {
        name: "Private test",
        region: "JP",
        resultLangs: ["ja"],
        queryGroups: [{ name: "News", queries: ["site:.jp"] }],
      };
      const custom = await success<{
        id: string;
        revision: number;
        visibility: string;
      }>(await request("profiles", "POST", current, { config }), 201);
      privateProfile = custom.id;
      assert.equal(custom.visibility, "PRIVATE");
      assert.equal(
        (
          await request("profiles/" + privateProfile, "PATCH", current, {
            visibility: "SHARED",
          })
        ).status,
        403,
      );

      const standard = "profiles/mexico";
      const original = await success<{
        revision: number;
        config: { name: string };
      }>(await request(standard, "GET", root), 200);
      assert.equal(
        (
          await request(standard + "/revisions", "POST", current, {
            baseRevision: original.revision,
            config,
          })
        ).status,
        403,
      );
      const writeDraft = (name: string) =>
        request(standard + "/revisions", "POST", root, {
          baseRevision: original.revision,
          config: { ...original.config, name },
        });
      const first = await success<{ revision: number }>(
        await writeDraft("Mexico editorial"),
        201,
      );
      const second = await success<{ revision: number }>(
        await writeDraft("Mexico stale draft"),
        201,
      );
      const active = await success<{ revision: number }>(
        await request(standard, "GET", current),
        200,
      );
      assert.equal(active.revision, original.revision);
      assert.equal(
        (
          await request(
            standard + "/revisions/" + first.revision + "/publish",
            "POST",
            root,
          )
        ).status,
        201,
      );
      assert.equal(
        (
          await request(
            standard + "/revisions/" + second.revision + "/publish",
            "POST",
            root,
          )
        ).status,
        409,
      );

      const catalog = await readCatalog();
      const update = {
        ...catalog,
        profiles: catalog.profiles
          .filter((profile) => profile.id === "mexico")
          .map((profile) => ({ ...profile, name: "Mexico new source" })),
      };
      assert.equal((await importCatalog(db, update)).revised, 1);
      assert.equal((await importCatalog(db, update)).revised, 0);
      const after = await success<{ name: string; revision: number }>(
        await request(standard, "GET", root),
        200,
      );
      assert.deepEqual(
        { name: after.name, revision: after.revision },
        { name: "Mexico editorial", revision: first.revision },
      );
      assert.ok(
        await db.profileRevision.findFirst({
          where: { profileId: "mexico", catalogVersion: 1, publishedAt: null },
        }),
      );
    },
  );

  await t.test(
    "profile removal protects active tasks and disables the schedule",
    async () => {
      const ownerProfile = await success<{ id: string }>(
        await request("profiles", "POST", current, {
          config: { name: "To remove", queries: ["fixture"] },
        }),
        201,
      );
      const profilePath = "profiles/" + ownerProfile.id;
      assert.equal(
        (await request("profiles/mexico", "DELETE", current)).status,
        403,
      );
      const queued = await db.task.create({
        data: {
          type: "USER_REPORT",
          priority: 1,
          profileId: ownerProfile.id,
          profileRevision: 1,
          dedupeKey: "profile-removal-fixture",
          requestConfig: {},
        },
      });
      assert.equal((await request(profilePath, "DELETE", current)).status, 409);
      await db.task.update({
        where: { id: queued.id },
        data: { status: "CANCELLED" },
      });
      const isolatedSchedule = await db.profileSchedule.create({
        data: {
          id: "profile:" + ownerProfile.id,
          profileId: ownerProfile.id,
          policy: "CUSTOM",
          kind: "INTERVAL",
          intervalMins: 60,
          timezone: "UTC",
          settings: {},
          nextRunAt: new Date(),
        },
      });
      assert.equal((await request(profilePath, "DELETE", current)).status, 204);
      assert.equal((await request(profilePath, "GET", root)).status, 404);
      const profiles = await success<{ id: string }[]>(
        await request("profiles", "GET", root),
        200,
      );
      assert.ok(!profiles.some(({ id }) => id === ownerProfile.id));
      const retained = await db.task.findUniqueOrThrow({
        where: { id: queued.id },
      });
      assert.equal(retained.status, "CANCELLED");
      const schedule = await db.profileSchedule.findUniqueOrThrow({
        where: { id: isolatedSchedule.id },
      });
      assert.equal(schedule.policy, "DISABLED");
      assert.equal(schedule.nextRunAt, null);
    },
  );

  await t.test(
    "session revocation, protected administration, cross-account privacy and audit",
    async () => {
      const secondary = await signIn(credentials);
      const sessions = await success<{ id: string; current: boolean }[]>(
        await request("account/sessions", "GET", current),
        200,
      );
      assert.equal(sessions.length, 2);
      assert.equal(
        (
          await request(
            "account/sessions/" +
              sessions.find((session) => !session.current)?.id +
              "/revoke",
            "POST",
            current,
          )
        ).status,
        204,
      );
      assert.equal((await request("account/me", "GET", secondary)).status, 401);
      const alternate = await signIn(credentials);
      const password = "replacement-password-for-test";
      assert.equal(
        (
          await request("account/password", "POST", current, {
            currentPassword: credentials.password,
            password,
          })
        ).status,
        204,
      );
      for (const cookie of [current, alternate])
        assert.equal((await request("account/me", "GET", cookie)).status, 401);
      current = await signIn({ ...credentials, password });

      const adminGroup = await db.permissionGroup.findUniqueOrThrow({
        where: { name: "Admin" },
      });
      const systemGroup = await db.permissionGroup.findUniqueOrThrow({
        where: { name: "Super Admin" },
      });
      const rootAccount = await db.user.findUniqueOrThrow({
        where: { email: rootCredentials.email },
      });
      assert.equal(
        (
          await request("admin/users/" + rootAccount.id, "PATCH", root, {
            status: "BLOCKED",
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await request("admin/users/" + rootAccount.id, "PATCH", root, {
            groupId: adminGroup.id,
          })
        ).status,
        409,
      );
      const delegatedCredentials = {
        email: "operator@example.test",
        password: "example-operator-password",
      };
      const invite = await success<{ invitationUrl: string }>(
        await request("admin/users", "POST", root, {
          email: delegatedCredentials.email,
          displayName: "Operator",
          groupId: adminGroup.id,
        }),
        201,
      );
      assert.equal(
        (
          await request(path, "POST", undefined, {
            token: new URLSearchParams(
              new URL(invite.invitationUrl).hash.slice(1),
            ).get("invite"),
            password: delegatedCredentials.password,
          })
        ).status,
        204,
      );
      const operator = await signIn(delegatedCredentials);
      assert.equal(
        (
          await request("admin/users/" + userId, "PATCH", operator, {
            groupId: systemGroup.id,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await request("admin/users/" + rootAccount.id, "PATCH", operator, {
            status: "DISABLED",
          })
        ).status,
        403,
      );

      const viewerGroup = await db.permissionGroup.findUniqueOrThrow({
        where: { name: "Standard" },
      });
      const pending = await success<{ invitationUrl: string }>(
        await request("admin/users", "POST", root, {
          email: "viewer@example.test",
          displayName: "Viewer",
          groupId: viewerGroup.id,
        }),
        201,
      );
      const viewerPassword = "example-viewer-password";
      assert.equal(
        (
          await request(path, "POST", undefined, {
            token: new URLSearchParams(
              new URL(pending.invitationUrl).hash.slice(1),
            ).get("invite"),
            password: viewerPassword,
          })
        ).status,
        204,
      );
      const viewer = await signIn({
        email: "viewer@example.test",
        password: viewerPassword,
      });
      assert.equal(
        (await request("profiles/" + privateProfile, "GET", viewer)).status,
        404,
      );
      assert.equal(
        (
          await request(
            "profiles/" + privateProfile + "/revisions",
            "GET",
            viewer,
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await request("profiles/" + privateProfile, "PATCH", root, {
            visibility: "SHARED",
          })
        ).status,
        200,
      );
      assert.equal(
        (await request("profiles/" + privateProfile, "GET", viewer)).status,
        200,
      );
      assert.equal(
        (
          await request(
            "profiles/" + privateProfile + "/revisions",
            "GET",
            viewer,
          )
        ).status,
        403,
      );

      const other = await signIn({ ...credentials, password });
      assert.equal(
        (
          await request("admin/users/" + userId, "PATCH", operator, {
            status: "BLOCKED",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await request("admin/users/" + userId, "PATCH", operator, {
            status: "ACTIVE",
          })
        ).status,
        200,
      );
      for (const cookie of [current, other])
        assert.equal((await request("account/me", "GET", cookie)).status, 401);
      const log = await success<{ action: string }[]>(
        await request("admin/audit", "GET", root),
        200,
      );
      for (const event of [
        "account.invited",
        "account.password_changed",
        "profile.published",
        "account.updated",
      ])
        assert.ok(log.some((row) => row.action === event));
      assert.ok(!JSON.stringify(log).includes(originalSecret));
      assert.ok(!JSON.stringify(log).includes(password));
      assert.equal((await request("admin/audit", "GET", viewer)).status, 403);
    },
  );
}
