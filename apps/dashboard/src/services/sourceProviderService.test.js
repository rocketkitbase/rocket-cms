import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import sourceProviderService, {
  bindRuntimeWebsiteId,
  ensureReactCmsContentLoader,
  ensureRouteDeletionBootstrapHtml,
  ensureSpaHtaccess,
  ensureVercelSpaConfig,
  mergeReactCmsGitContent,
  parseReactCmsGitContent,
  routeDeletionBootstrapSource,
  readLiveDocumentTitle,
  verifyExistingLiveRouting,
  verifyPublishedUrlRedirect,
  verifyLiveNativePage,
  versionLocalBuildAssets
} from "./sourceProviderService";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("connected source providers", () => {
  it("reads the live HTML title instead of the page name", async () => {
    const { window } = new JSDOM();
    vi.stubGlobal("DOMParser", window.DOMParser);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      '<title>AI Prompt Engineering Course in Kerala | Monkey Tribe</title><h1>Home</h1>'
    )));
    try {
      await expect(readLiveDocumentTitle({ domain: "https://example.com" }, "/")).resolves.toEqual({
        title: "AI Prompt Engineering Course in Kerala | Monkey Tribe",
        usesPublishedTitle: false
      });
    } finally {
      window.close();
    }
  });
  it("rejects a matching live page when its menu runtime is stale", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      '<script id="rcms-page-data" type="application/json">{"websiteId":"site","pageKey":"edited"}</script>'
    )));
    await expect(verifyLiveNativePage({ id: 'site', domain: 'https://example.com' }, '/edited/', 'edited', 18))
      .rejects.toThrow('older page runtime');
  });

  it("accepts the deployed menu runtime version", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      '<script id="rcms-page-data" type="application/json">{"websiteId":"site","pageKey":"edited","runtimeVersion":18}</script>'
    )));
    await expect(verifyLiveNativePage({ id: 'site', domain: 'https://example.com' }, '/edited/', 'edited', 18))
      .resolves.toEqual({ verified: true });
  });

  it("rejects a successful HTTP response that serves the original React app", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<div id="root"></div>')));
    await expect(verifyLiveNativePage({ id: 'site', domain: 'https://example.com' }, '/edited/', 'edited'))
      .rejects.toThrow('not serving this CMS page');
  });

  it("verifies that the live route belongs to the published CMS page", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      '<script id="rcms-page-data" type="application/json">{"websiteId":"site","pageKey":"edited"}</script>'
    )));
    await expect(verifyLiveNativePage({ id: 'site', domain: 'https://example.com' }, '/edited/', 'edited'))
      .resolves.toEqual({ verified: true });
    const request = new URL(fetch.mock.calls[0][0], 'https://cms.example.com');
    expect(new URL(request.searchParams.get('target')).pathname).toBe('/edited/');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rebinds source and compiled runtime providers to the connected website", () => {
    const currentId = "-OyvyiRgLl6QPoiQ9edi";
    const previousId = "-Oy2TPk_l2cl0Fe-H1h1";
    const source = [
      `<RuntimeProvider websiteId="${previousId}" apiKey="key">`,
      `jsx(RuntimeProvider,{websiteId:\`${previousId}\`,apiKey:\`key\`})`,
      `const unrelated = "${previousId}";`
    ].join("\n");

    const result = bindRuntimeWebsiteId(source, currentId);

    expect(result.changed).toBe(true);
    expect(result.previousWebsiteIds).toEqual([previousId]);
    expect(result.content).toContain(`websiteId="${currentId}"`);
    expect(result.content).toContain(`websiteId:\`${currentId}\``);
    expect(result.content).toContain(`unrelated = "${previousId}"`);
  });

  it("versions local JavaScript and CSS references without changing remote assets", () => {
    const html = [
      '<link rel="stylesheet" href="/assets/index.css?theme=dark#app">',
      '<script src="./assets/index.js"></script>',
      '<script data-reactcms-app="/assets/app.js?theme=dark"></script>',
      '<script src="https://cdn.example.com/library.js"></script>',
      '<img src="/assets/logo.png">'
    ].join("");

    const result = versionLocalBuildAssets(html, 12345);

    expect(result.changedReferences).toBe(3);
    expect(result.content).toContain('/assets/index.css?theme=dark&rcms=12345#app');
    expect(result.content).toContain('./assets/index.js?rcms=12345');
    expect(result.content).toContain('/assets/app.js?theme=dark&rcms=12345');
    expect(result.content).toContain('https://cdn.example.com/library.js');
    expect(result.content).toContain('/assets/logo.png');
  });

  it("merges page values into a deterministic Git content manifest", () => {
    const existing = 'window.__REACTCMS_GIT_CONTENT__ = {"home":{"home.title":"Home"}};\n';
    const content = mergeReactCmsGitContent(existing, "ad", {
      "ad.title": "API KEY",
      "ad.hero": { background: "#fff" }
    });

    expect(parseReactCmsGitContent(content)).toEqual({
      home: { "home.title": "Home" },
      ad: {
        "ad.title": "API KEY",
        "ad.hero": { background: "#fff" }
      }
    });
  });

  it("clears one page's template text without changing another page", () => {
    const existing = 'window.__REACTCMS_GIT_CONTENT__ = {"ad":{"ad.heading":{"text":"About Advertisement"}},"shop":{"shop.heading":{"text":"About Shop"}}};\n';
    const content = mergeReactCmsGitContent(existing, "ad", {
      "ad.heading": { text: "" }
    });

    expect(parseReactCmsGitContent(content)).toEqual({
      ad: { "ad.heading": { text: "" } },
      shop: { "shop.heading": { text: "About Shop" } }
    });
  });

  it("loads the Git content manifest before the application module", () => {
    const html = '<body>\n  <div id="root"></div>\n  <script type="module" src="/src/main.jsx"></script>\n</body>';
    const result = ensureReactCmsContentLoader(html);

    expect(result.changed).toBe(true);
    expect(result.content.indexOf('/reactcms-content.js')).toBeLessThan(
      result.content.indexOf('/src/main.jsx')
    );
    expect(ensureReactCmsContentLoader(result.content).changed).toBe(false);
  });

  it("replaces the deployed application module with a deleted-route bootstrap", () => {
    const html = '<div id="root"></div><script type="module" crossorigin src="/assets/index.js?theme=dark&amp;rcms=1"></script>';
    const result = ensureRouteDeletionBootstrapHtml(html, "website-1", undefined, 12345);

    expect(result.changed).toBe(true);
    expect(result.applicationSource).toBe("/assets/index.js?theme=dark&rcms=1");
    expect(result.content).toContain('src="/reactcms-route-bootstrap.js?rcms=12345"');
    expect(result.content).toContain('data-reactcms-app="/assets/index.js?theme=dark&amp;rcms=1"');
    expect(result.content).toContain('data-reactcms-website="website-1"');
    expect(result.content).not.toContain("reactcms-launch-");
    const installedPreloader = '<style data-reactcms-launch-styles>old styles</style><script data-reactcms-launch-init>old init</script><reactcms-launch-screen>Old loading screen</reactcms-launch-screen>';
    expect(ensureRouteDeletionBootstrapHtml(result.content + installedPreloader, "website-1").content).toBe(result.content);
    expect(ensureRouteDeletionBootstrapHtml(result.content, "website-1").changed).toBe(false);
  });

  it("reveals published content on load and navigation without waiting for fonts", async () => {
    const html = '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';
    const { content } = ensureRouteDeletionBootstrapHtml(html, "website-1", "https://data.example.com");
    const { window } = new JSDOM(content, {
      url: "https://example.com/brandx", runScripts: "dangerously", pretendToBeVisual: true
    });
    const { document } = window;
    window.requestAnimationFrame = (callback) => window.setTimeout(callback, 16);
    const root = document.getElementById("root");
    const pending = () => document.documentElement.hasAttribute("data-reactcms-page-pending");
    Object.defineProperty(document, "fonts", { value: { ready: new Promise(() => {}) } });
    const regionId = "__rcms_auto__" + encodeURIComponent("#message");
    let courseTitle = "BrandX | Monkey Tribe";
    let refreshPublished;
    window.setInterval = (callback) => { refreshPublished = callback; };
    window.fetch = vi.fn(async (url) => ({
      ok: !url.endsWith("/failed.json"),
      status: url.endsWith("/failed.json") ? 503 : 200,
      json: async () => url.endsWith("/routes.json") ? {} : {
        regions: { [regionId]: url.endsWith("/brandx.json") ? "Published BrandX" : "Published About" },
        seo: { metaTitle: url.endsWith("/brandx.json") ? courseTitle : "About | Monkey Tribe" }
      }
    }));
    window.console.error = vi.fn();
    window.loadTestApplication = () => {
      expect(pending()).toBe(true);
      root.innerHTML = '<h1 id="message">Old BrandX</h1>';
    };
    try {
      window.eval(routeDeletionBootstrapSource().replaceAll("import(applicationUrl)", "Promise.resolve(window.loadTestApplication())"));
      expect(window.getComputedStyle(root).visibility).toBe("hidden");
      await vi.waitFor(() => expect(pending()).toBe(false));
      expect(root.textContent).toBe("Published BrandX");
      expect(document.title).toBe(courseTitle);
      document.title = "Application default";
      await vi.waitFor(() => expect(document.title).toBe(courseTitle));
      courseTitle = "Tribe Signature | Monkey Tribe";
      await refreshPublished();
      expect(document.title).toBe(courseTitle);

      window.history.pushState({}, "", "/about");
      root.innerHTML = '<h1 id="message">Old About</h1>';
      expect(pending()).toBe(true);
      await vi.waitFor(() => expect(pending()).toBe(false));
      expect(root.textContent).toBe("Published About");
      expect(document.title).toBe("About | Monkey Tribe");

      window.history.pushState({}, "", "/failed");
      await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("Try again"));
      expect(pending()).toBe(false);
    } finally {
      window.close();
    }
  });

  it("redirects the old imported URL and renders its application at the published URL", async () => {
    const redirect = { sourceRoute: "/brandx", path: "/tribe-signature", published: true, cmsAlias: true };
    const { content } = ensureRouteDeletionBootstrapHtml(
      '<html><head></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
      "site", "https://data.example.com", "", [redirect]
    );
    const routes = { brandx: { path: "/brandx", title: "BrandX" } };
    const source = routeDeletionBootstrapSource()
      .replace("location.replace(destination + location.search + location.hash)", "window.replaceTestLocation(destination + location.search + location.hash)")
      .replace("location.assign(url.href)", "window.assignTestLocation(url.href)")
      .replaceAll("import(applicationUrl)", "Promise.resolve(window.loadTestApplication())");
    const run = (path) => {
      const { window } = new JSDOM(content, {
        url: "https://monkeytribe.in" + path, runScripts: "dangerously", pretendToBeVisual: true
      });
      window.requestAnimationFrame = (callback) => window.setTimeout(callback, 16);
      window.fetch = vi.fn(async (url) => path === "/" && url.endsWith("/routes.json") ? new Promise(() => {}) : ({
        ok: true,
        json: async () => url.endsWith("/routes.json") ? routes : null
      }));
      window.replaceTestLocation = vi.fn();
      window.assignTestLocation = vi.fn();
      window.legacyCourseClick = vi.fn();
      window.loadTestApplication = vi.fn(() => {
        if (path === "/") {
          window.document.getElementById("root").innerHTML = '<article class="course-card course-card--brandx"><a class="course-card__button" href="#">Enrol Now</a></article><article class="course-card course-card--copycraft"><a class="course-card__button" href="#">Enrol Now</a></article>';
          window.document.querySelector(".course-card--brandx a").addEventListener("click", window.legacyCourseClick);
          return;
        }
        const root = window.document.getElementById("root");
        root.innerHTML = '<section class="home-carousel">Homepage fallback</section>';
        window.mountCourse = () => {
          expect(window.location.pathname).toBe("/brandx");
          root.innerHTML = '<section class="course-hero" style="background-image:url(/course-hero.webp)"><h1>Tribe Signature</h1><a href="/brandx?course=1#apply">Course</a><a href="https://elsewhere.test/brandx">External</a></section>';
          root.querySelector("section").getBoundingClientRect = () => ({ width: 800, height: 500, top: 0, bottom: 500 });
          const computedStyle = window.getComputedStyle.bind(window);
          window.getComputedStyle = (element, pseudo) => pseudo ? { backgroundImage: "none" } : computedStyle(element);
          window.Image = class {
            decode() {
              return new Promise((resolve) => { window.finishHero = resolve; });
            }
          };
        };
        expect(window.location.pathname).toBe("/brandx");
      });
      window.eval(source);
      return window;
    };
    const oldPage = run("/brandx/?utm_source=course#apply");
    const newPage = run("/tribe-signature");
    const home = run("/");
    try {
      await vi.waitFor(() => expect(oldPage.replaceTestLocation).toHaveBeenCalledWith("/tribe-signature?utm_source=course#apply"));
      expect(oldPage.loadTestApplication).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(newPage.document.querySelector(".home-carousel")).not.toBeNull());
      expect(newPage.document.documentElement.hasAttribute("data-reactcms-page-pending")).toBe(true);
      expect(newPage.getComputedStyle(newPage.document.getElementById("root")).visibility).toBe("hidden");
      newPage.mountCourse();
      await vi.waitFor(() => expect(newPage.finishHero).toBeTypeOf("function"));
      expect(newPage.getComputedStyle(newPage.document.body).opacity).toBe("0");
      expect(newPage.getComputedStyle(newPage.document.documentElement).backgroundColor).toBe("rgb(255, 255, 255)");
      newPage.finishHero();
      await vi.waitFor(() => expect(newPage.document.documentElement.hasAttribute("data-reactcms-page-pending")).toBe(false));
      expect(newPage.location.pathname).toBe("/tribe-signature");
      expect(newPage.document.querySelector("h1").textContent).toBe("Tribe Signature");
      expect(newPage.document.querySelector("#root a").href).toBe("https://monkeytribe.in/tribe-signature?course=1#apply");
      expect(newPage.document.querySelector("#root a + a").href).toBe("https://elsewhere.test/brandx");
      await vi.waitFor(() => expect(home.document.documentElement.hasAttribute("data-reactcms-page-pending")).toBe(false));
      const courseButton = home.document.querySelector(".course-card--brandx a");
      expect(courseButton.href).toBe("https://monkeytribe.in/tribe-signature");
      // A React render can restore the placeholder before the next rewrite.
      courseButton.setAttribute("href", "#");
      courseButton.dispatchEvent(new home.MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(home.assignTestLocation).toHaveBeenCalledWith("https://monkeytribe.in/tribe-signature");
      expect(home.legacyCourseClick).not.toHaveBeenCalled();
      expect(home.document.querySelector(".course-card--copycraft a").getAttribute("href")).toBe("#");
    } finally {
      oldPage.close();
      newPage.close();
      home.close();
    }
  });

  it("writes the renamed URL ahead of existing Apache rewrites and preserves the editor route", () => {
    const original = "RewriteEngine On\nRewriteRule . /index.html [L]\n";
    const redirects = [{ sourceRoute: "/brandx", path: "/tribe-signature" }];
    const { content } = ensureSpaHtaccess(original, redirects);
    const rule = "RewriteRule ^brandx/?$ /tribe-signature [R=302,L]";
    expect(content).toContain(rule);
    expect(content).toContain("RewriteCond %{QUERY_STRING} !(^|&)rcms_(edit|preview)=1(&|$)");
    expect(content.indexOf(rule)).toBeLessThan(content.indexOf("RewriteRule ^(.+?)/?$"));
    expect(content.indexOf(rule)).toBeLessThan(content.indexOf("RewriteRule . /index.html"));
    expect(ensureSpaHtaccess(content, redirects).changed).toBe(false);
    expect(ensureSpaHtaccess(content, []).content).not.toContain(rule);
  });

  it("checks the final live address after following the old URL", async () => {
    const site = { domain: "https://example.com" };
    const page = { id: "course", sourceRoute: "/brandx", route: "/tribe-signature" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, url: "https://example.com/brandx" }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, url: "https://example.com/tribe-signature?rcms_verify=123" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(verifyPublishedUrlRedirect(site, page)).rejects.toThrow("still serves /brandx");
    await expect(verifyPublishedUrlRedirect(site, page)).resolves.toBeUndefined();
    const probe = new URL(fetchMock.mock.calls[0][0], "https://cms.example.com").searchParams.get("probe");
    expect(new URL(probe).pathname).toBe("/brandx");
  });

  it("builds a route guard that checks tombstones before importing the app", () => {
    const source = routeDeletionBootstrapSource();

    expect(() => new Function(source)).not.toThrow();
    expect(source).toContain('page?.deleted === true');
    expect(source).toContain('await routeExists(pageKey, page)');
    expect(source).toContain('data-reactcms-deleted-route');
    expect(source).toContain('data-reactcms-published-section-styles');
    expect(source).toContain('data-reactcms-runtime-style-v2');
    expect(source).toContain('data-reactcms-border-id');
    expect(source).toContain('border-color');
    expect(source).toContain('element.style.setProperty("background", value.background, "important")');
    expect(source).not.toContain('sendRuntimeMessage("rcms/v1/enter-edit-mode")');
    expect(source).toContain('window.self === window.top');
    expect(source.indexOf('await routeExists(pageKey, page)')).toBeLessThan(
      source.indexOf('await loadCourseTemplateApplication(new URL(applicationSource')
    );
    expect(source).toContain("await import(applicationUrl)");
  });

  it("writes page content and its loader to the connected Git source", async () => {
    const remoteFiles = new Map([
      ["index.html", '<script type="module" src="/src/main.jsx"></script>']
    ]);
    vi.spyOn(sourceProviderService, "readFile").mockImplementation(
      async (_website, path) => {
        if (!remoteFiles.has(path)) throw new Error("Not Found");
        return { path, content: remoteFiles.get(path) };
      }
    );
    vi.spyOn(sourceProviderService, "writeFiles").mockImplementation(
      async (_website, files) => {
        files.forEach((file) => remoteFiles.set(file.path, file.content));
        return { provider: "github", revision: "content-commit", files };
      }
    );

    const result = await sourceProviderService.writeContentManifest({
      domain: "https://triosis.vercel.app",
      connection: { provider: "github" }
    }, "ad", { "ad.title": "API KEY" });

    expect(result).toEqual(expect.objectContaining({
      provider: "github",
      revision: "content-commit",
      deploymentPending: true
    }));
    expect(parseReactCmsGitContent(remoteFiles.get("public/reactcms-content.js")))
      .toEqual({ ad: { "ad.title": "API KEY" } });
    expect(remoteFiles.get("index.html")).toContain('/reactcms-content.js');
  });

  it("verifies StackCP writes, reconnects the runtime, and refreshes asset URLs", async () => {
    const currentId = "-OyvyiRgLl6QPoiQ9edi";
    const previousId = "-Oy2TPk_l2cl0Fe-H1h1";
    const remoteFiles = new Map([
      ["index.html", '<script type="module" src="/assets/index.js"></script>']
    ]);
    vi.spyOn(sourceProviderService, "writeFile").mockImplementation(
      async (_website, path, content) => {
        remoteFiles.set(path, content);
        return { provider: "sftp", path, revision: 10, url: null };
      }
    );
    vi.spyOn(sourceProviderService, "readFile").mockImplementation(
      async (_website, path) => ({ path, content: remoteFiles.get(path) })
    );

    const result = await sourceProviderService.writeFiles(
      {
        id: currentId,
        connection: { provider: "sftp", rootDirectory: "." }
      },
      [{
        path: "assets/index.js",
        content: `render({websiteId:\`${previousId}\`})`
      }]
    );

    expect(remoteFiles.get("assets/index.js")).toContain(currentId);
    expect(remoteFiles.get("assets/index.js")).not.toContain(previousId);
    expect(remoteFiles.get("index.html")).toMatch(
      /data-reactcms-app="\/assets\/index\.js\?rcms=\d+"/
    );
    expect(remoteFiles.get("index.html")).toMatch(
      /src="\/reactcms-route-bootstrap\.js\?rcms=\d+"/
    );
    expect(remoteFiles.get("reactcms-route-bootstrap.js"))
      .toContain("page?.deleted === true");
    expect(result).toEqual(expect.objectContaining({
      provider: "sftp",
      verified: true,
      runtimeRebound: true,
      cacheBusted: true
    }));
  });

  it("reads and commits the actual GitHub source file", async () => {
    const calls = [];
    const original = "export default function Contact(){ return <h1>Hello</h1>; }";
    const encoded = btoa(original);
    const fetchMock = vi.fn(async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if ((options.method || "GET") === "PUT") {
        return jsonResponse({
          content: { html_url: "https://github.com/example/repo/blob/main/src/Contact.jsx" },
          commit: {
            sha: "next-revision",
            html_url: "https://github.com/example/repo/commit/next-revision"
          }
        });
      }
      return jsonResponse({
        type: "file",
        sha: "current-revision",
        encoding: "base64",
        content: encoded
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const connection = {
      repository: "example/repo",
      branch: "main",
      rootDirectory: ""
    };
    const read = await sourceProviderService.readGitHubFile(
      connection,
      "src/Contact.jsx"
    );
    expect(read.content).toBe(original);

    const result = await sourceProviderService.writeGitHubFile(
      connection,
      "src/Contact.jsx",
      "export default function Contact(){ return <h1>Updated</h1>; }",
      "Update Contact",
      "write-token"
    );
    expect(result.revision).toBe("next-revision");
    const put = calls.find((call) => call.options.method === "PUT");
    expect(put.options.headers.Authorization).toBe("Bearer write-token");
    expect(JSON.parse(put.options.body)).toEqual(expect.objectContaining({
      message: "Update Contact",
      branch: "main",
      sha: "current-revision"
    }));
  });

  it("refuses GitHub publishing without a write token", async () => {
    await expect(sourceProviderService.writeGitHubFile(
      { repository: "example/repo", branch: "main" },
      "src/App.jsx",
      "content",
      "Update",
      ""
    )).rejects.toThrow("Contents: Read and write");
  });

  it("uses the same-origin cPanel connector for file writes", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: { mtime: 1234 }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sourceProviderService.writeCPanelFile(
      {
        endpoint: "https://cpanel.example.com:2083",
        username: "account",
        token: "cpanel-token"
      },
      "public_html/index.html",
      "<h1>Updated</h1>"
    );

    expect(result).toEqual(expect.objectContaining({
      provider: "cpanel",
      path: "public_html/index.html"
    }));
    const request = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(request).toEqual(expect.objectContaining({
      authMethod: "api-token",
      credential: "cpanel-token",
      operation: "write",
      parameters: {
        filePath: "public_html/index.html",
        content: "<h1>Updated</h1>"
      }
    }));
  });

  it("uses password authentication without trimming the cPanel password", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await sourceProviderService.listCPanelFiles(
      {
        endpoint: "https://cpanel.example.com:2083",
        username: "account",
        authMethod: "password",
        credential: " password with spaces "
      },
      "public_html"
    );

    const request = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(request).toEqual(expect.objectContaining({
      authMethod: "password",
      credential: " password with spaces "
    }));
  });

  it("uses the same-origin StackCP SFTP connector for file writes", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      data: { mtime: 4321 }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await sourceProviderService.writeSftpFile(
      {
        host: "ftp.stackcp.com",
        port: 22,
        username: "example.com",
        credential: "ftp-password"
      },
      "public_html/index.html",
      "<h1>Updated through SFTP</h1>"
    );

    expect(result).toEqual(expect.objectContaining({
      provider: "sftp",
      revision: 4321,
      path: "public_html/index.html"
    }));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/live-preview?sftp=1");
    const request = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(request).toEqual(expect.objectContaining({
      host: "ftp.stackcp.com",
      port: 22,
      username: "example.com",
      credential: "ftp-password",
      operation: "write",
      parameters: {
        filePath: "public_html/index.html",
        content: "<h1>Updated through SFTP</h1>"
      }
    }));
  });

  it("detects public_html when a client's StackCP account opens above the website root", async () => {
    vi.spyOn(sourceProviderService, "listSftpFiles").mockImplementation(
      async (_credentials, directory) => {
        if (directory === ".") {
          return [{ name: "public_html", type: "directory" }];
        }
        if (directory === "public_html") {
          return [
            { name: "index.html", type: "file" },
            { name: "assets", type: "directory" }
          ];
        }
        throw new Error("The selected StackCP project root was not found.");
      }
    );

    await expect(sourceProviderService.resolveSftpDocumentRoot({
      host: "ftp.stackcp.com",
      username: "example.com",
      credential: "ftp-password"
    }, ".")).resolves.toBe("public_html");
  });

  it("keeps the StackCP account root when it contains the live index file", async () => {
    const list = vi.spyOn(sourceProviderService, "listSftpFiles")
      .mockResolvedValue([{ name: "index.html", type: "file" }]);

    await expect(sourceProviderService.resolveSftpDocumentRoot({
      host: "ftp.stackcp.com",
      username: "example.com",
      credential: "ftp-password"
    }, ".")).resolves.toBe(".");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("does not hide StackCP authentication errors while detecting the document root", async () => {
    vi.spyOn(sourceProviderService, "listSftpFiles").mockRejectedValue(
      new Error("StackCP SFTP rejected the username or password.")
    );

    await expect(sourceProviderService.resolveSftpDocumentRoot({
      host: "ftp.stackcp.com",
      username: "example.com",
      credential: "bad-password"
    }, "public_html")).rejects.toThrow("rejected the username or password");
  });

  it("generates SPA rewrite rules in .htaccess for cPanel/SFTP servers without duplicating", () => {
    const fresh = ensureSpaHtaccess("");
    expect(fresh.changed).toBe(true);
    expect(fresh.content).toContain("RewriteEngine On");
    expect(fresh.content).toContain("RewriteRule . /index.html [L]");

    const existing = ensureSpaHtaccess(fresh.content);
    expect(existing.changed).toBe(false);
  });

  it("prioritizes published page directories over an existing SPA catch-all", () => {
    const original = 'Options -Indexes\nRewriteEngine On\nRewriteRule . /index.html [L]\n';
    const result = ensureSpaHtaccess(original);
    expect(result.changed).toBe(true);
    expect(result.content).toContain('RewriteCond %{REQUEST_FILENAME}/index.html -f');
    expect(result.content.indexOf('RewriteRule ^(.+?)/?$ $1/index.html [L]'))
      .toBeLessThan(result.content.indexOf('RewriteRule . /index.html [L]'));
    expect(result.content).toContain(original);
    expect(ensureSpaHtaccess(result.content).changed).toBe(false);
  });

  it("merges a Vercel SPA rewrite without replacing existing project configuration", () => {
    const result = ensureVercelSpaConfig(JSON.stringify({
      framework: "vite",
      headers: [{ source: "/assets/:path*", headers: [] }]
    }));
    const config = JSON.parse(result.content);

    expect(result.changed).toBe(true);
    expect(config.framework).toBe("vite");
    expect(config.headers).toHaveLength(1);
    expect(config.rewrites).toContainEqual({
      source: "/:path*",
      destination: "/"
    });
    expect(ensureVercelSpaConfig(result.content).changed).toBe(false);
  });

  it("repairs a cleanUrls rewrite that incorrectly targets index.html", () => {
    const result = ensureVercelSpaConfig(JSON.stringify({
      cleanUrls: true,
      rewrites: [{ source: "/(.*)", destination: "/index.html" }]
    }));

    expect(result.changed).toBe(true);
    expect(JSON.parse(result.content).rewrites).toEqual([
      { source: "/:path*", destination: "/" }
    ]);
  });

  it("rejects an invalid connected vercel.json instead of overwriting it", () => {
    expect(() => ensureVercelSpaConfig("{ invalid"))
      .toThrow("vercel.json is not valid JSON");
  });

  it("writes and verifies SPA routing for a connected StackCP website", async () => {
    let remoteContent = null;
    vi.spyOn(sourceProviderService, "readFile").mockImplementation(
      async (_website, path) => {
        if (path !== ".htaccess") throw new Error("Unexpected path");
        if (remoteContent === null) throw new Error("The source file was not found.");
        return { path, content: remoteContent };
      }
    );
    vi.spyOn(sourceProviderService, "writeFile").mockImplementation(
      async (_website, path, content) => {
        remoteContent = content;
        return { provider: "sftp", path, revision: 10 };
      }
    );

    const result = await sourceProviderService.ensureSpaRouting({
      connection: { provider: "sftp" }
    });

    expect(result).toEqual(expect.objectContaining({
      changed: true,
      configured: true,
      provider: "sftp",
      path: ".htaccess"
    }));
    expect(remoteContent).toContain("RewriteRule . /index.html [L]");
  });

  it("does not report publish routing success when StackCP cannot be reached", async () => {
    vi.spyOn(sourceProviderService, "readFile").mockRejectedValue(
      new Error("Reconnect the StackCP SFTP session before publishing.")
    );
    const write = vi.spyOn(sourceProviderService, "writeFile");

    await expect(sourceProviderService.ensureSpaRouting({
      connection: { provider: "sftp" }
    })).rejects.toThrow("Reconnect the StackCP SFTP session");
    expect(write).not.toHaveBeenCalled();
  });

  it("skips the visual-only routing check when StackCP credentials are unavailable", async () => {
    const read = vi.spyOn(sourceProviderService, "readFile");
    const write = vi.spyOn(sourceProviderService, "writeFile");

    const result = await sourceProviderService.ensureSpaRouting({
      id: "client-site",
      connection: { provider: "sftp" }
    }, {
      skipIfCredentialsUnavailable: true
    });

    expect(result).toEqual(expect.objectContaining({
      changed: false,
      configured: false,
      skipped: true,
      reason: "credentials-unavailable",
      provider: "sftp",
      path: ".htaccess"
    }));
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("verifies existing customer routes without exposing hosting credentials", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        ok: true,
        status: 200,
        url: "https://triosis.in/reactcms-route-check-test"
      }))
      .mockResolvedValueOnce(new Response(
        'document.querySelector("script[data-reactcms-route-bootstrap]"); data-reactcms-deleted-route await routeExists(pageKey, page) data-reactcms-published-section-styles data-reactcms-runtime-style-v2',
        { status: 200, headers: { "Content-Type": "text/javascript" } }
      ));
    vi.stubGlobal("fetch", fetchMock);

    const result = await verifyExistingLiveRouting({
      domain: "https://triosis.in",
      connection: { provider: "sftp", spaRoutingPath: ".htaccess" }
    });

    expect(result).toEqual(expect.objectContaining({
      configured: true,
      deletionGuardConfigured: true,
      publishedStyleBridgeConfigured: true,
      verified: true,
      provider: "sftp",
      path: ".htaccess"
    }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("%2Freactcms-route-check-");
    expect(fetchMock.mock.calls[1][0]).toContain("reactcms-route-bootstrap.js");
  });

  it("does not trust a failed nested route probe", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      jsonResponse({ ok: false, status: 404, url: "https://triosis.in/missing" })
    ));

    await expect(verifyExistingLiveRouting({
      domain: "https://triosis.in",
      connection: { provider: "sftp" }
    })).rejects.toThrow("HTTP 404");
  });

  it.each([false, true])("checks automatic publishing support on the live bridge (%s)", async (supportsAutomaticEditing) => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 200 }))
      .mockResolvedValueOnce(new Response(supportsAutomaticEditing
        ? routeDeletionBootstrapSource()
        : "data-reactcms-route-bootstrap data-reactcms-deleted-route await routeExists(pageKey, page) data-reactcms-runtime-style-v2"))
    );

    const verification = verifyExistingLiveRouting({ domain: "https://triosis.in" }, { requireAutomaticEditing: true });
    if (supportsAutomaticEditing) {
      await expect(verification).resolves.toMatchObject({ verified: true });
    } else {
      await expect(verification).rejects.toThrow("needs an update to apply automatic edits");
    }
  });

  it("does not mark customer routing complete when the deletion guard is absent", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 200 }))
      .mockResolvedValueOnce(new Response("console.log('site asset')", { status: 200 }))
    );

    await expect(verifyExistingLiveRouting({
      domain: "https://triosis.in",
      connection: { provider: "sftp" }
    })).rejects.toThrow("deleted-route guard is not installed");
  });

  it("requires a route repair when the published section-style bridge is outdated", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, status: 200 }))
      .mockResolvedValueOnce(new Response(
        'data-reactcms-route-bootstrap data-reactcms-deleted-route await routeExists(pageKey, page)',
        { status: 200 }
      ))
    );

    await expect(verifyExistingLiveRouting({
      domain: "https://triosis.in",
      connection: { provider: "sftp" }
    })).rejects.toThrow("published-style bridge is outdated");
  });

  it("commits and verifies SPA routing for a GitHub-connected Vercel site", async () => {
    let remoteContent = null;
    vi.spyOn(sourceProviderService, "readFile").mockImplementation(
      async (_website, path) => {
        if (path !== "vercel.json") throw new Error("Unexpected path");
        if (remoteContent === null) throw new Error("Not Found");
        return { path, content: remoteContent };
      }
    );
    vi.spyOn(sourceProviderService, "writeFile").mockImplementation(
      async (_website, path, content) => {
        remoteContent = content;
        return {
          provider: "github",
          path,
          revision: "routing-commit",
          url: "https://github.com/example/site/commit/routing-commit"
        };
      }
    );

    const result = await sourceProviderService.ensureSpaRouting({
      domain: "https://triosis.vercel.app",
      connection: { provider: "github" }
    });

    expect(result).toEqual(expect.objectContaining({
      changed: true,
      configured: true,
      deploymentPending: true,
      provider: "github",
      path: "vercel.json",
      revision: "routing-commit"
    }));
    expect(JSON.parse(remoteContent).rewrites).toContainEqual({
      source: "/:path*",
      destination: "/"
    });
  });
});
