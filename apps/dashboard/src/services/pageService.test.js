import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/firebase", () => ({ database: {} }));
vi.mock("firebase/database", () => ({
  get: vi.fn(),
  onValue: vi.fn(),
  push: vi.fn(),
  ref: vi.fn(),
  remove: vi.fn(),
  serverTimestamp: vi.fn(),
  set: vi.fn(),
  update: vi.fn()
}));
vi.mock("./activityLogService", () => ({ default: {} }));
vi.mock("./contentSyncService", () => ({ default: {} }));
vi.mock("./revisionService", () => ({ default: {} }));
vi.mock("./searchService", () => ({ default: {} }));

import {
  createDeletedPageTombstone,
  createPageDeletionUpdates,
  pageService
} from "./pageService";
import { get, ref, update } from "firebase/database";

describe("page details", () => {
  it("writes a browser title without replacing published content", async () => {
    vi.mocked(get).mockResolvedValue({
      exists: () => true,
      val: () => ({ page: { title: "Home", route: "/", routeId: "home", status: "published" } })
    });
    await pageService.updatePageDetails("site", "page", "en", { title: "Home", slug: "home", metaTitle: " Monkey Tribe Academy " });
    expect(update).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      "pages/site/page/locales/en/seo/metaTitle": "Monkey Tribe Academy",
      "content/site/sync/draft/pages/home/seo/metaTitle": "Monkey Tribe Academy",
      "content/site/sync/published/pages/home/seo/metaTitle": "Monkey Tribe Academy"
    }));
  });

  it("publishes the renamed URL under a separate key from source route discovery", async () => {
    await pageService.markPublished("site", "page", "brandx", {
      sourceRoute: "/brandx",
      route: "/tribe-signature"
    });
    expect(update).toHaveBeenCalledWith(undefined, expect.objectContaining({
      "registry/site/routes/brandx/published": true,
      "registry/site/routes/__rcms_alias_page": {
        sourceRoute: "/brandx", path: "/tribe-signature", published: true, cmsAlias: true
      }
    }));
  });

  it("keeps an imported page's source route and copies its content to the new URL", async () => {
    vi.mocked(ref).mockImplementation((_database, path) => path);
    vi.mocked(get).mockImplementation(async (path) => {
      const value = path === "pages/site" ? {
        page: { title: "Courses", slug: "courses", route: "/courses", routeId: "courses", isImported: true }
      } : path.includes("/draft/") ? { title: "Courses", regions: { heading: "Existing content" } } : null;
      return { exists: () => value !== null, val: () => value };
    });
    await pageService.updatePageDetails("site", "page", "en", { title: "Training", slug: "/training" });
    expect(update).toHaveBeenCalledWith(undefined, expect.objectContaining({
      "pages/site/page/title": "Training",
      "pages/site/page/route": "/training",
      "pages/site/page/sourceRoute": "/courses",
      "registry/site/routes/courses/path": "/training",
      "registry/site/routes/courses/sourceRoute": "/courses",
      "content/site/sync/draft/pages/training": expect.objectContaining({
        slug: "training", regions: { heading: "Existing content" }
      })
    }));
  });
});

describe("page deletion cleanup", () => {
  it("cleans content by route slug and leaves a live 404 tombstone", () => {
    const updates = createPageDeletionUpdates(
      "website-1",
      "-firebase-page-id",
      {
        title: "Ad",
        slug: "ad",
        route: "/ad",
        routeId: "ad",
        source: "cms",
        isImported: false
      },
      1234
    );

    expect(updates["pages/website-1/-firebase-page-id"]).toBeNull();
    expect(updates["content/website-1/sync/draft/pages/ad"]).toBeNull();
    expect(updates["registry/website-1/routes/ad"]).toBeNull();
    expect(updates["registry/website-1/editableRegions/ad"]).toBeNull();
    expect(updates["revisions/website-1/page/-firebase-page-id"]).toBeNull();
    expect(updates["searchIndex/website-1/-firebase-page-id"]).toBeNull();
    expect(updates["content/website-1/sync/published/pages/ad"]).toMatchObject({
      deleted: true,
      deletedAt: 1234,
      tree: {
        type: "page",
        version: 2,
        metadata: { deleted: true, deletedAt: 1234 }
      }
    });
  });

  it("does not mask a source-owned imported route", () => {
    const updates = createPageDeletionUpdates(
      "website-1",
      "source-page-id",
      {
        slug: "services",
        route: "/services",
        routeId: "services",
        source: "imported",
        isImported: true
      }
    );

    expect(updates["content/website-1/sync/published/pages/services"]).toBeNull();
  });

  it("creates a renderer-compatible deleted page tree", () => {
    const tombstone = createDeletedPageTombstone("nested/page", 99);

    expect(tombstone.tree).toMatchObject({
      id: "deleted-nested-page",
      type: "page",
      version: 2,
      title: "Page not found",
      children: [{
        id: "nested-page-not-found",
        type: "container"
      }]
    });
  });
});
