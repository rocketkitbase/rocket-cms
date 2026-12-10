import sourceCredentialService from "./sourceCredentialService";
import { installAutomaticEditing } from "../../api/automatic-editing.js";

function normalizeRepository(value) {
  const repository = String(value || "")
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new Error("The GitHub repository connection is invalid.");
  }
  return repository;
}

function normalizePath(value) {
  const path = String(value || "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
  if (!path || path.split("/").some((segment) => segment === "..")) {
    throw new Error("The source file path is invalid.");
  }
  return path;
}

function providerPath(connection, filePath) {
  const root = String(connection?.rootDirectory || "")
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  const path = normalizePath(filePath);
  return root ? `${root}/${path}` : path;
}

function normalizeDocumentRoot(value, fallback = "public_html") {
  return String(value || fallback)
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "") || fallback;
}

function githubHeaders(token, accept = "application/vnd.github+json") {
  return {
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
}

function bytesToBase64(content) {
  const bytes = new TextEncoder().encode(content);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function base64ToText(content) {
  const binary = atob(String(content || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new TextDecoder("utf-8").decode(bytes);
}

async function githubJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...githubHeaders(token),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  if (response.status === 401) {
    throw new Error("GitHub rejected the write token. Reconnect with a valid fine-grained token.");
  }
  if (response.status === 403) {
    throw new Error("GitHub denied this operation. Grant the token Contents: Read and write permission.");
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message || `GitHub source operation failed (${response.status}).`);
  }
  return response.json();
}

async function cpanelRequest(credentials, operation, parameters = {}) {
  const authMethod = credentials?.authMethod === "password" ? "password" : "api-token";
  const suppliedCredential = credentials?.credential ?? credentials?.token ?? "";
  const credential = authMethod === "password"
    ? String(suppliedCredential)
    : String(suppliedCredential).trim();
  const response = await fetch("/api/cpanel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      endpoint: credentials.endpoint,
      username: credentials.username,
      authMethod,
      credential,
      operation,
      parameters
    })
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || `cPanel operation failed (${response.status}).`);
  }
  return payload.data;
}

async function sftpRequest(credentials, operation, parameters = {}) {
  const response = await fetch("/api/live-preview?sftp=1", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      host: credentials.host,
      port: credentials.port || 22,
      username: credentials.username,
      credential: credentials.credential,
      operation,
      parameters
    })
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(payload?.error || `StackCP SFTP operation failed (${response.status}).`);
  }
  return payload.data;
}

function hasSftpCredentials(credentials) {
  return Boolean(
    credentials?.host
    && credentials?.username
    && credentials?.credential
  );
}

function hasCpanelCredentials(credentials) {
  return Boolean(
    credentials?.endpoint
    && credentials?.username
    && (credentials?.credential ?? credentials?.token)
  );
}

const FIREBASE_PUSH_ID_PATTERN = "-[A-Za-z0-9_-]{19}";

export function bindRuntimeWebsiteId(content, websiteId) {
  const source = String(content ?? "");
  const nextWebsiteId = String(websiteId || "").trim();
  if (!new RegExp(`^${FIREBASE_PUSH_ID_PATTERN}$`).test(nextWebsiteId)) {
    return { content: source, changed: false, previousWebsiteIds: [] };
  }

  const previousWebsiteIds = new Set();
  const runtimeWebsiteId = new RegExp(
    "(\\bwebsiteId\\s*[:=]\\s*)([\"'\\x60])(" + FIREBASE_PUSH_ID_PATTERN + ")\\2",
    "g"
  );
  const updated = source.replace(
    runtimeWebsiteId,
    (match, prefix, quote, currentWebsiteId) => {
      if (currentWebsiteId === nextWebsiteId) return match;
      previousWebsiteIds.add(currentWebsiteId);
      return `${prefix}${quote}${nextWebsiteId}${quote}`;
    }
  );

  return {
    content: updated,
    changed: updated !== source,
    previousWebsiteIds: Array.from(previousWebsiteIds)
  };
}

export function versionLocalBuildAssets(html, version = Date.now()) {
  const source = String(html ?? "");
  const cacheVersion = String(version);
  let changedReferences = 0;
  const updated = source.replace(
    /(\b(?:src|href|data-reactcms-app)\s*=\s*)(["'])([^"']+)(\2)/gi,
    (match, prefix, quote, resource, closingQuote) => {
      if (
        /^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(resource)
        || /^(?:data|blob):/i.test(resource)
      ) return match;

      const hashIndex = resource.indexOf("#");
      const hash = hashIndex >= 0 ? resource.slice(hashIndex) : "";
      const withoutHash = hashIndex >= 0 ? resource.slice(0, hashIndex) : resource;
      const queryIndex = withoutHash.indexOf("?");
      const path = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
      if (!/\.(?:js|css)$/i.test(path)) return match;

      const params = new URLSearchParams(
        queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : ""
      );
      params.set("rcms", cacheVersion);
      const nextResource = `${path}?${params.toString()}${hash}`;
      if (nextResource === resource) return match;
      changedReferences += 1;
      return `${prefix}${quote}${nextResource}${closingQuote}`;
    }
  );

  return {
    content: updated,
    changed: updated !== source,
    changedReferences,
    version: cacheVersion
  };
}

const REDIRECTS_START = "# BEGIN ReactCMS Published URL Redirects";
const REDIRECTS_END = "# END ReactCMS Published URL Redirects";

function publishedUrlRedirects(pages, publishingPageId) {
  if (!Array.isArray(pages)) return undefined;
  const safePath = (path) => typeof path === "string" && /^\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/?$/i.test(path);
  const redirects = new Map();
  for (const page of pages) {
    if ((page.status !== "published" && page.id !== publishingPageId)
      || !safePath(page.sourceRoute) || !safePath(page.route)) continue;
    const sourceRoute = page.sourceRoute.replace(/\/$/, "");
    const path = page.route.replace(/\/$/, "");
    if (sourceRoute !== path) redirects.set(sourceRoute, { sourceRoute, path, published: true, cmsAlias: true });
  }
  return [...redirects.values()].sort((left, right) => left.sourceRoute.localeCompare(right.sourceRoute));
}

export function ensureSpaHtaccess(existingContent = "", redirects) {
  const content = String(existingContent || "");
  let base = content;
  if (redirects) {
    const generated = new RegExp(REDIRECTS_START + "\\r?\\n[\\s\\S]*?" + REDIRECTS_END + "(?:\\r?\\n){0,2}", "g");
    base = content.replace(generated, "");
    if (redirects.length) {
      const rules = redirects.map(({ sourceRoute, path }) => (
        // Keep the original application route available to the editor.
        "  RewriteCond %{QUERY_STRING} !(^|&)rcms_(edit|preview)=1(&|$)\n"
        + `  RewriteRule ^${sourceRoute.slice(1)}/?$ ${path} [R=302,L]`
      ));
      base = [REDIRECTS_START, "<IfModule mod_rewrite.c>", "  RewriteEngine On", ...rules, "</IfModule>", REDIRECTS_END, "", base].join("\n");
    }
  }
  // Serve CMS page directories before an existing SPA catch-all can rewrite
  // their URLs to the original application. Preserve the site's other rules.
  const pageRule = "RewriteRule ^(.+?)/?$ $1/index.html [L]";
  const pageBlock = `# ReactCMS Published Page Routing
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteCond %{REQUEST_FILENAME}/index.html -f
  ${pageRule}
</IfModule>
`;
  const hasPageRule = base.includes(pageRule);
  // Keep redirects ahead of both the static-page and SPA rewrite blocks.
  const redirectsEnd = base.indexOf(REDIRECTS_END);
  const insertAt = redirectsEnd === -1 ? 0 : redirectsEnd + REDIRECTS_END.length + 2;
  const routedContent = hasPageRule ? base : `${base.slice(0, insertAt)}${pageBlock}\n${base.slice(insertAt)}`;
  if (
    base.includes("RewriteEngine On")
    && (
      base.includes("RewriteRule . /index.html")
      || base.includes("RewriteRule ^ index.html")
      || base.includes("RewriteRule . index.html")
      || base.includes("RewriteRule ^/ index.html")
    )
  ) {
    return { content: routedContent, changed: routedContent !== content };
  }

  const spaBlock = `# ReactCMS SPA Routing
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /
  RewriteRule ^index\\.html$ - [L]
  RewriteCond %{REQUEST_FILENAME} !-f
  RewriteCond %{REQUEST_FILENAME} !-d
  RewriteCond %{REQUEST_FILENAME} !-l
  RewriteRule . /index.html [L]
</IfModule>
`;

  const updated = `${routedContent.trimEnd()}\n\n${spaBlock}`;
  return { content: updated, changed: true };
}

export const ROUTE_BOOTSTRAP_PATH = "reactcms-route-bootstrap.js";
const DEFAULT_FIREBASE_DATABASE_URL = "https://react-cms-pro-default-rtdb.firebaseio.com";

function normalizedLiveOrigin(domain) {
  const value = String(domain || "").trim();
  const url = new URL(value.includes("://") ? value : `https://${value}`);
  if (url.protocol !== "https:") {
    throw new Error("The connected website must use HTTPS before its live routes can be verified.");
  }
  return url.origin;
}

export async function readLiveDocumentTitle(website, route, signal) {
  const target = new URL(normalizedLiveOrigin(website?.domain));
  target.pathname = route;
  const params = new URLSearchParams({ target: target.href, route: target.pathname, mode: "preview" });
  const response = await fetch(`/api/live-preview?${params}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error("The current browser title could not be read.");
  const document = new DOMParser().parseFromString(await response.text(), "text/html");
  return {
    title: document.title.trim(),
    usesPublishedTitle: document.querySelector("script[data-reactcms-browser-title]") !== null
  };
}

export async function verifyPublishedUrlRedirect(website, page) {
  const [redirect] = publishedUrlRedirects([page], page.id);
  if (!redirect) return;
  const origin = normalizedLiveOrigin(website.domain);
  const source = new URL(redirect.sourceRoute, origin);
  source.searchParams.set("rcms_verify", String(Date.now()));
  const response = await fetch(`/api/live-preview?probe=${encodeURIComponent(source.href)}`, { cache: "no-store" });
  const result = await response.json().catch(() => null);
  const finalUrl = result?.url ? new URL(result.url) : null;
  if (!response.ok || !result?.ok || finalUrl?.hostname.replace(/^www\./, "") !== source.hostname.replace(/^www\./, "")
    || finalUrl.pathname.replace(/\/$/, "") !== redirect.path) {
    throw new Error(`Hosting still serves ${redirect.sourceRoute} without redirecting to ${redirect.path}.`);
  }
}

export async function verifyExistingLiveRouting(website, { requireAutomaticEditing = false, requireCourseCopy = false, requireSourceRoute = false, requireCarouselSlides = false, requireCarouselSettings = false, requireCarouselImagePosition = false, requireCarouselVisibility = false, requireElementVisibility = false, requireItemOrder = false } = {}) {
  const origin = normalizedLiveOrigin(website?.domain);
  const verificationId = Date.now().toString(36);
  const nestedRoute = new URL(`/reactcms-route-check-${verificationId}`, origin);
  nestedRoute.searchParams.set("rcms_route_check", verificationId);
  const routeResponse = await fetch(
    `/api/live-preview?probe=${encodeURIComponent(nestedRoute.toString())}`,
    { method: "GET", cache: "no-store" }
  );
  const routeResult = await routeResponse.json().catch(() => null);
  if (!routeResponse.ok || !routeResult?.ok) {
    throw new Error(
      routeResult?.error
      || `The live server returned HTTP ${routeResult?.status || routeResponse.status || "unknown"} for a nested route.`
    );
  }

  const bootstrapUrl = new URL(`/${ROUTE_BOOTSTRAP_PATH}`, origin);
  bootstrapUrl.searchParams.set("rcms_verify", verificationId);
  const bootstrapResponse = await fetch(
    `/api/live-preview?asset=${encodeURIComponent(bootstrapUrl.toString())}`,
    { method: "GET", cache: "no-store" }
  );
  const bootstrapSource = bootstrapResponse.ok
    ? await bootstrapResponse.text()
    : "";
  const deletionGuardConfigured = Boolean(
    bootstrapResponse.ok
    && bootstrapSource.includes("data-reactcms-route-bootstrap")
    && bootstrapSource.includes("data-reactcms-deleted-route")
    && bootstrapSource.includes("await routeExists(pageKey, page)")
  );
  if (!deletionGuardConfigured) {
    throw new Error(
      "The nested live route works, but the ReactCMS deleted-route guard is not installed."
    );
  }
  const publishedStyleBridgeConfigured = bootstrapSource
    .includes("data-reactcms-runtime-style-v2");
  if (!publishedStyleBridgeConfigured) {
    throw new Error(
      "The live route is working, but its ReactCMS published-style bridge is outdated."
    );
  }
  if (requireAutomaticEditing && !bootstrapSource.includes("automaticEditing.applyRegions(publishedRegions)")) {
    throw new Error("The live publishing bridge needs an update to apply automatic edits.");
  }
  if (requireCourseCopy && !bootstrapSource.includes("loadCourseTemplateApplication")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable copied course pages on this website.");
  }
  if (requireSourceRoute && !bootstrapSource.includes("rewritePublishedRouteLinks")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable the imported page's new URL.");
  }
  if (requireCarouselSlides && !bootstrapSource.includes("__rcms_auto__carousel_slides")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable added carousel slides on this website.");
  }
  if (requireCarouselSettings && !bootstrapSource.includes("__rcms_auto__carousel_settings")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable slide removal and banner buttons.");
  }
  if (requireCarouselVisibility && !bootstrapSource.includes("data-rocket-carousel-hidden")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable banner visibility controls. Your draft is saved.");
  }
  if (requireElementVisibility && !bootstrapSource.includes("data-rocket-element-hidden")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable element visibility controls. Your draft is saved.");
  }
  if (requireItemOrder && !bootstrapSource.includes("data-rocket-order-flow")) {
    throw new Error("Run Set Up Live Publishing in Rocket to enable the new item order. Your draft is saved.");
  }
  if (requireCarouselImagePosition && !bootstrapSource.includes("coordinateSpace")) {
    throw new Error("Run Set Up Live Publishing in Rocket to update banner button positioning. Your draft is saved.");
  }

  return {
    changed: false,
    configured: true,
    deploymentPending: false,
    verified: true,
    provider: website?.connection?.provider || null,
    path: website?.connection?.spaRoutingPath || ".htaccess",
    deletionGuardConfigured,
    publishedStyleBridgeConfigured
  };
}

export async function verifyLiveNativePage(website, route, pageKey, expectedRuntimeVersion = 0) {
  const origin = normalizedLiveOrigin(website?.domain);
  const pageUrl = new URL(route, origin);
  pageUrl.pathname = `${pageUrl.pathname.replace(/\/+$/, '')}/`;
  pageUrl.search = '';
  pageUrl.hash = '';
  pageUrl.searchParams.set('rcms_verify', String(Date.now()));
  const response = await fetch(
    `/api/live-preview?target=${encodeURIComponent(pageUrl.toString())}&route=${encodeURIComponent(route)}&mode=preview`,
    { cache: "no-store" }
  );
  const html = await response.text();
  const embedded = html.match(/<script\b[^>]*\bid=["']rcms-page-data["'][^>]*>([\s\S]*?)<\/script>/i);
  let data = null;
  try { data = embedded ? JSON.parse(embedded[1]) : null; } catch { /* Invalid page data fails verification. */ }
  if (!response.ok || data?.websiteId !== website.id || data?.pageKey !== pageKey) {
    throw new Error(`The live route ${route} is not serving this CMS page. Reconnect hosting, check the website document root, and publish again. CMS content alone cannot replace the original React page.`);
  }
  if (expectedRuntimeVersion && (Number(data.runtimeVersion) || 0) < expectedRuntimeVersion) {
    throw new Error(`The live route ${route} is still serving an older page runtime. Reconnect hosting and publish again to install the mobile menu fix. If already published, refresh the hosting cache.`);
  }
  return { verified: true };
}

function escapeHtmlAttribute(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function decodeHtmlAttribute(value) {
  return String(value || "")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

const PAGE_PENDING_CSS = "html[data-reactcms-page-pending]{background:#fff!important}html[data-reactcms-page-pending] body{visibility:hidden!important;opacity:0!important;transition:none!important}";
const EARLY_PAGE_GUARD = `<style data-reactcms-page-guard>${PAGE_PENDING_CSS}</style><script data-reactcms-page-guard-init>
if (window === window.top && /^(www\\.)?monkeytribe\\.in$/.test(location.hostname) && location.pathname !== "/") {
  document.documentElement.setAttribute("data-reactcms-page-pending", "");
  window.addEventListener("error", function (event) {
    if (!event.target?.matches?.("script[data-reactcms-route-bootstrap]")) return;
    const error = document.createElement("p");
    error.setAttribute("role", "alert");
    error.textContent = "This page could not load. Please reload to try again.";
    (document.getElementById("root") || document.body).replaceChildren(error);
    document.documentElement.removeAttribute("data-reactcms-page-pending");
  }, true);
}
</script>`;

export function ensureRouteDeletionBootstrapHtml(
  existingContent,
  websiteId,
  databaseUrl = DEFAULT_FIREBASE_DATABASE_URL,
  bootstrapVersion = "",
  redirects
) {
  const content = String(existingContent || "");
  const modulePattern = /<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=["'][^"']+["'])[^>]*>\s*<\/script>/gi;
  const moduleScripts = Array.from(content.matchAll(modulePattern));
  const existingBootstrap = moduleScripts.find((match) => (
    /\bdata-reactcms-route-bootstrap(?:\s|=|>)/i.test(match[0])
  ));
  const applicationScript = existingBootstrap || moduleScripts.find((match) => (
    !/reactcms-route-bootstrap\.js/i.test(match[0])
  ));
  if (!applicationScript) {
    throw new Error(
      "ReactCMS could not find the website application module in index.html. Confirm that the document root contains the deployed Vite index.html file."
    );
  }

  const sourceAttribute = applicationScript[0].match(/\bsrc=["']([^"']+)["']/i);
  const currentAppAttribute = applicationScript[0].match(/\bdata-reactcms-app=["']([^"']+)["']/i);
  const applicationSource = decodeHtmlAttribute(
    currentAppAttribute?.[1] || sourceAttribute?.[1]
  );
  if (!applicationSource || /reactcms-route-bootstrap\.js/i.test(applicationSource)) {
    throw new Error("ReactCMS could not identify the original website application module.");
  }
  const currentBootstrapSource = existingBootstrap?.[0]
    .match(/\bsrc=["']([^"']+)["']/i)?.[1];
  const version = String(bootstrapVersion || "").trim();
  const bootstrapSource = version
    ? `/${ROUTE_BOOTSTRAP_PATH}?rcms=${encodeURIComponent(version)}`
    : decodeHtmlAttribute(currentBootstrapSource) || `/${ROUTE_BOOTSTRAP_PATH}`;
  const redirectsAttribute = redirects === undefined
    ? existingBootstrap?.[0].match(/\sdata-reactcms-route-redirects=["']([^"']+)["']/i)?.[0] || ""
    : redirects.length ? ` data-reactcms-route-redirects="${escapeHtmlAttribute(JSON.stringify(redirects))}"` : "";

  const replacement = [
    '<script type="module"',
    ` src="${escapeHtmlAttribute(bootstrapSource)}"`,
    ' data-reactcms-route-bootstrap="true"',
    ' data-reactcms-browser-title="true"',
    ` data-reactcms-app="${escapeHtmlAttribute(applicationSource)}"`,
    ` data-reactcms-website="${escapeHtmlAttribute(websiteId)}"`,
    ` data-reactcms-database="${escapeHtmlAttribute(String(databaseUrl).replace(/\/$/, ""))}"`,
    redirectsAttribute,
    '></script>'
  ].join("");
  const start = applicationScript.index;
  const end = start + applicationScript[0].length;
  const updated = content.slice(0, start) + replacement + content.slice(end);
  let cleaned = updated
    .replace(/<style\b[^>]*\bdata-reactcms-launch-styles\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*\bdata-reactcms-launch-init\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<reactcms-launch-screen\b[^>]*>[\s\S]*?<\/reactcms-launch-screen>/gi, "");
  if (/<head\b[^>]*>/i.test(cleaned) && !cleaned.includes("data-reactcms-page-guard-init")) {
    cleaned = cleaned.replace(/<head\b[^>]*>/i, (head) => head + EARLY_PAGE_GUARD);
  }

  return {
    content: cleaned,
    changed: cleaned !== content,
    applicationSource,
    bootstrapSource
  };
}

export function routeDeletionBootstrapSource() {
  return `const automaticEditing = (${installAutomaticEditing.toString()})();
const bootstrap = document.querySelector("script[data-reactcms-route-bootstrap]");
const applicationSource = bootstrap?.dataset.reactcmsApp || "";
const websiteId = bootstrap?.dataset.reactcmsWebsite || "";
const databaseUrl = (bootstrap?.dataset.reactcmsDatabase || "").replace(/\\/$/, "");
const LIVE_STYLE_BRIDGE = "data-reactcms-published-section-styles";
const LIVE_TYPOGRAPHY_BRIDGE = "data-reactcms-runtime-style-v2";
let activePageKey = "";
let publishedSignature = "";
let publishedBrowserTitle = "";
let originalBrowserTitle = document.title;
let publishedRegions = {};
let runtimeTypographyTree = null;
let navigationVersion = 0;
let loadingPage = false;
const preloadedRegionIds = new Set();
const liveRegionElements = new Map();

function routePageKey() {
  try {
    const queryPage = new URLSearchParams(location.search).get("page");
    if (queryPage) return queryPage.replace(/^\\/+|\\/+$/g, "") || "home";
  } catch {}
  return decodeURIComponent(location.pathname).replace(/^\\/+|\\/+$/g, "") || "home";
}

function firebasePath(value) {
  return String(value).split("/").map(encodeURIComponent).join("/");
}

function decodeFirebaseKey(value) {
  return String(value)
    .replace(/~5D/g, "]")
    .replace(/~5B/g, "[")
    .replace(/~2F/g, "/")
    .replace(/~24/g, "$")
    .replace(/~23/g, "#")
    .replace(/~2E/g, ".")
    .replace(/~7E/g, "~");
}

function publishedPageUrl(pageKey) {
  return databaseUrl + "/content/" + encodeURIComponent(websiteId)
    + "/sync/published/pages/" + firebasePath(pageKey) + ".json";
}

async function fetchPublishedPage(pageKey) {
  if (!websiteId || !databaseUrl) return null;
  const response = await fetch(publishedPageUrl(pageKey), {
    cache: "no-store", signal: AbortSignal.timeout?.(10000)
  });
  if (!response.ok) throw new Error("Published content request failed: " + response.status);
  return response.json();
}

let startupRoutes;
const publishedRouteAliases = new Map();
const publishedAliasSources = new Map();

function loadPublishedRouteAliases(routes) {
  // Prefer the publish record over metadata discovered from the application.
  const entries = Object.values(routes || {}).sort((left, right) => Number(Boolean(left?.cmsAlias)) - Number(Boolean(right?.cmsAlias)));
  for (const entry of entries) {
    if (entry?.published !== true) continue;
    const validPath = (value) => typeof value === "string" && /^\\/[a-z0-9_-]+(?:\\/[a-z0-9_-]+)*\\/?$/i.test(value);
    if (!validPath(entry.sourceRoute) || !validPath(entry.path)) continue;
    const source = entry.sourceRoute.replace(/\\/$/, "");
    const destination = entry.path.replace(/\\/$/, "");
    if (source === destination) continue;
    publishedRouteAliases.set(source, destination);
  }
  publishedRouteAliases.forEach((destination, source) => publishedAliasSources.set(destination, source));
}

function updatePublishedAliases(routes) {
  const entries = Object.values(routes || {});
  const hosted = JSON.parse(bootstrap.dataset.reactcmsRouteRedirects || "[]");
  publishedRouteAliases.clear();
  publishedAliasSources.clear();
  loadPublishedRouteAliases([
    ...entries.filter((route) => !route?.cmsAlias),
    ...hosted,
    ...entries.filter((route) => route?.cmsAlias)
  ]);
  for (const redirect of hosted) {
    const current = publishedRouteAliases.get(redirect.sourceRoute);
    if (current && current !== redirect.path && !publishedAliasSources.has(redirect.path)) {
      publishedRouteAliases.set(redirect.path, current);
    }
  }
}

function publishedRouteLink(anchor) {
  if (!anchor?.hasAttribute("href") || anchor.hasAttribute("download")) return null;
  try {
    // Imported course cards may use href="#" and navigate in an app click handler.
    if (anchor.getAttribute("href").trim() === "#") {
      const card = anchor.closest(".course-card__button, .courses-list-card__button")
        ?.closest(".course-card, .courses-list-card");
      if (!card) return null;
      for (const [source, destination] of publishedRouteAliases) {
        const slug = source.slice(1);
        if (card.classList.contains("course-card--" + slug) || card.classList.contains("courses-list-card--" + slug)) {
          return new URL(destination, location.origin);
        }
      }
      return null;
    }
    const url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin) return null;
    const path = url.pathname.replace(/\\/$/, "");
    const destination = publishedRouteAliases.get(path);
    if (destination) {
      url.pathname = destination;
      return url;
    }
    return publishedAliasSources.has(path) ? url : null;
  } catch {
    return null;
  }
}

function rewritePublishedRouteLinks() {
  if (!publishedRouteAliases.size) return;
  document.querySelectorAll("a[href]").forEach((anchor) => {
    const url = publishedRouteLink(anchor);
    if (url && anchor.href !== url.href) anchor.href = url.href;
  });
}

function redirectPublishedSourceRoute() {
  const destination = publishedRouteAliases.get(location.pathname.replace(/\\/$/, ""));
  if (!destination) return false;
  location.replace(destination + location.search + location.hash);
  return true;
}

async function fetchRegisteredRoutes() {
  if (!websiteId || !databaseUrl) return null;
  const url = databaseUrl + "/registry/" + encodeURIComponent(websiteId) + "/routes.json";
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout?.(10000) });
  return response.ok ? await response.json() || {} : null;
}

async function routeExists(pageKey, publishedPage) {
  if (pageKey === "home" || publishedPage || publishedAliasSources.has("/" + pageKey)) return true;
  const routes = startupRoutes;
  if (!routes) return true;
  return Object.values(routes).some((route) => {
    const path = String(route?.path || "").replace(/^\\/+|\\/+$/g, "");
    const sourcePath = String(route?.sourceRoute || "").replace(/^\\/+|\\/+$/g, "");
    if (path === pageKey || sourcePath === pageKey) return true;
    if (!path.includes("*")) return false;
    const prefix = path.split("*")[0].replace(/\\/+$/, "");
    return !prefix || pageKey === prefix || pageKey.startsWith(prefix + "/");
  });
}

function pageRegions(page) {
  const raw = page?.regions && typeof page.regions === "object"
    ? page.regions
    : {};
  return Object.fromEntries(
    Object.entries(raw).map(([regionId, value]) => [decodeFirebaseKey(regionId), value])
  );
}

function applyPublishedBrowserTitle() {
  if (publishedBrowserTitle && document.title !== publishedBrowserTitle) document.title = publishedBrowserTitle;
}

function setPublishedBrowserTitle(page) {
  const previous = publishedBrowserTitle;
  publishedBrowserTitle = typeof page?.seo?.metaTitle === "string" ? page.seo.metaTitle.trim() : "";
  if (document.title !== previous) originalBrowserTitle = document.title;
  if (!publishedBrowserTitle && previous && document.title === previous) document.title = originalBrowserTitle;
  applyPublishedBrowserTitle();
}

function publishedPageSignature(pageKey, page) {
  return pageKey + ":" + JSON.stringify([page?.regions || {}, page?.seo?.metaTitle || ""]);
}

function sectionStyleValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return typeof value.background === "string"
    || typeof value.paddingY === "number"
    || value.layout === "flex"
    || value.layout === "grid"
    || value.layout === "full";
}

function applySectionStyle(element, value) {
  if (!element?.isConnected || !sectionStyleValue(value)) return;
  if (typeof value.background === "string") {
    element.style.setProperty("background", value.background, "important");
  }
  if (typeof value.paddingY === "number") {
    const padding = Math.max(0, value.paddingY) + "px";
    element.style.setProperty("padding-top", padding, "important");
    element.style.setProperty("padding-bottom", padding, "important");
  }
  if (value.layout === "flex" || value.layout === "grid") {
    element.style.setProperty("display", value.layout, "important");
  }
  if (value.layout === "full") {
    element.style.setProperty("width", "100%", "important");
  }
}

function applyKnownSectionStyles() {
  document.querySelectorAll("[data-reactcms-live-region]").forEach((element) => {
    liveRegionElements.set(element.getAttribute("data-reactcms-live-region"), element);
  });
  Object.entries(publishedRegions).forEach(([regionId, value]) => {
    const element = liveRegionElements.get(regionId);
    if (!element?.isConnected) {
      liveRegionElements.delete(regionId);
      return;
    }
    applySectionStyle(element, value);
  });
}

function collectRuntimeTypography(nodes, result) {
  (nodes || []).forEach((node) => {
    const styles = Object.assign({}, node?.styles?.base || {}, node?.styles?.desktop || {});
    const textDeclarations = [];
    const borderDeclarations = [];
    const probe = document.createElement("span");
    ["color", "font-family", "font-size", "font-weight", "letter-spacing", "line-height", "text-align", "border-color", "border-width", "border-style"]
      .forEach((property) => {
        const key = property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        if (styles[key] === undefined || styles[key] === "") return;
        probe.style.setProperty(property, String(styles[key]));
        const value = probe.style.getPropertyValue(property);
        if (value) {
          const target = property.startsWith("border-") ? borderDeclarations : textDeclarations;
          target.push(property + ": " + value + " !important;");
        }
      });
    if (styles.borderColor && !styles.borderWidth) borderDeclarations.push("border-width: 1px !important;");
    if (styles.borderColor && !styles.borderStyle) borderDeclarations.push("border-style: solid !important;");
    if (node?.id && (textDeclarations.length || borderDeclarations.length)) {
      result.set(String(node.id), { text: textDeclarations.join(" "), border: borderDeclarations.join(" ") });
    }
    collectRuntimeTypography(node?.children, result);
  });
}

function applyRuntimeTypography() {
  let stylesheet = document.querySelector("style[" + LIVE_TYPOGRAPHY_BRIDGE + "]");
  if (!stylesheet) {
    stylesheet = document.createElement("style");
    stylesheet.setAttribute(LIVE_TYPOGRAPHY_BRIDGE, "true");
    document.head.appendChild(stylesheet);
  }
  document.querySelectorAll("[data-reactcms-typography-id]").forEach((element) => {
    element.removeAttribute("data-reactcms-typography-id");
  });
  const typography = new Map();
  collectRuntimeTypography(runtimeTypographyTree?.children, typography);
  const rules = [];
  document.querySelectorAll("[data-rcms-node-id]").forEach((element) => {
    const declarations = typography.get(element.getAttribute("data-rcms-node-id"));
    if (!declarations?.text) return;
    const id = String(rules.length);
    element.setAttribute("data-reactcms-typography-id", id);
    const selector = "[data-reactcms-typography-id='" + id + "']";
    rules.push(selector + ", " + selector + " * { " + declarations.text + " }");
  });
  document.querySelectorAll("[data-rcms-node]").forEach((element) => {
    const declarations = typography.get(element.getAttribute("data-rcms-node"));
    if (!declarations?.border) return;
    const id = String(rules.length);
    element.setAttribute("data-reactcms-border-id", id);
    const selector = "[data-reactcms-border-id='" + id + "']";
    rules.push(selector + " { " + declarations.border + " }");
    if (element.getAttribute("data-rcms-type") === "button") {
      rules.push(selector + " a, " + selector + " button { " + declarations.border + " }");
    }
  });
  stylesheet.textContent = rules.join(" ");
}

function setRuntimeTypographyTree(tree) {
  runtimeTypographyTree = tree?.children ? tree : null;
  window.requestAnimationFrame(applyRuntimeTypography);
}

function sendRuntimeMessage(type, payload = {}) {
  window.postMessage({
    rcms: true,
    version: "v1",
    type,
    websiteId,
    payload,
    timestamp: Date.now()
  }, "*");
}

function broadcastPublishedRegions(pageKey, regions) {
  Object.entries(regions).forEach(([regionId, value]) => {
    sendRuntimeMessage("rcms/v1/field-update", { pageId: pageKey, regionId, value });
  });
}

function preloadPublishedRegions(pageKey, regions) {
  const store = window.__RCMS_REGION_STORE__ ||= new Map();
  preloadedRegionIds.forEach((regionId) => store.delete(regionId));
  preloadedRegionIds.clear();
  for (const [regionId, value] of Object.entries(regions)) {
    store.set(pageKey + ":" + regionId, value);
    store.set(regionId, value);
    preloadedRegionIds.add(regionId);
  }
}

function waitForPageRender(pageKey) {
  const root = document.getElementById("root");
  const monkeyTribeInnerPage = pageKey !== "home" && /^(www\\.)?monkeytribe\\.in$/.test(location.hostname);
  const hasContent = () => {
    if (!monkeyTribeInnerPage) return root.childElementCount > 0 || root.textContent.trim() !== "";
    return !root.querySelector(".home-carousel") && Boolean(root.querySelector("h1, main section, article"));
  };
  if (!root || hasContent()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!hasContent()) return;
      window.clearTimeout(deadline);
      observer.disconnect();
      resolve();
    });
    const deadline = window.setTimeout(() => {
      observer.disconnect();
      reject(new Error("The application did not render page content."));
    }, 4500);
    observer.observe(root, { childList: true, subtree: monkeyTribeInnerPage });
  });
}

function setPagePending(pending) {
  document.documentElement.toggleAttribute("data-reactcms-page-pending", pending);
}

async function waitForCourseHero(pageKey) {
  if (pageKey === "home" || !/^(www\\.)?monkeytribe\\.in$/.test(location.hostname)) return;
  const root = document.getElementById("root");
  const heading = root?.querySelector("h1");
  if (!heading) return;
  const hero = heading.closest('[class*="hero"], section') || heading.parentElement;
  const inViewport = (element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
  };
  const backgrounds = new Set();
  const layers = new Set([hero, hero.parentElement, ...hero.querySelectorAll('[class*="hero"], [class*="background"], [style]')]);
  for (const layer of layers) {
    if (!layer || !inViewport(layer)) continue;
    for (const pseudo of [null, "::before", "::after"]) {
      const background = getComputedStyle(layer, pseudo).backgroundImage;
      for (const match of (background || "").matchAll(/url\\(["']?([^"')]+)["']?\\)/g)) backgrounds.add(match[1]);
    }
  }
  const images = [...hero.querySelectorAll("img")].filter((image) => image.loading !== "lazy" && inViewport(image));
  for (const url of backgrounds) {
    const image = new Image();
    image.src = url;
    images.push(image);
  }
  if (!images.length) return;
  let deadline;
  try {
    await Promise.race([
      Promise.allSettled(images.map((image) => image.decode?.())),
      new Promise((resolve) => { deadline = window.setTimeout(resolve, 1800); })
    ]);
  } finally {
    window.clearTimeout(deadline);
  }
}

function reportLoadError(error) {
  console.error("[ReactCMS] Page loading failed.", error);
  if (window.self !== window.top) return;
  const status = document.createElement("p");
  status.setAttribute("role", "alert");
  status.textContent = "This page could not load. ";
  const retry = document.createElement("a");
  retry.href = location.href;
  retry.textContent = "Try again";
  status.appendChild(retry);
  (document.getElementById("root") || document.body).replaceChildren(status);
  loadingPage = false;
  setPagePending(false);
}

function discoverSectionElements() {
  document.querySelectorAll("[data-rcms-region]").forEach((element) => {
    const regionId = element.getAttribute("data-rcms-region");
    if (!sectionStyleValue(publishedRegions[regionId])) return;
    element.setAttribute("data-reactcms-live-region", regionId);
    liveRegionElements.set(regionId, element);
  });
  applyKnownSectionStyles();
}

function hydratePublishedPage(pageKey, page) {
  if (page?.deleted === true) return;
  activePageKey = pageKey;
  setPublishedBrowserTitle(page);
  publishedRegions = pageRegions(page);
  preloadPublishedRegions(pageKey, publishedRegions);
  automaticEditing.applyRegions(publishedRegions);
  rewritePublishedRouteLinks();
  setRuntimeTypographyTree(publishedRegions.__rcms_runtime_additions__);
  broadcastPublishedRegions(pageKey, publishedRegions);
  discoverSectionElements();
}

async function refreshPublishedPage() {
  if (loadingPage) return;
  const pageKey = routePageKey();
  const version = navigationVersion;
  try {
    const page = await fetchPublishedPage(pageKey);
    if (version !== navigationVersion) return;
    const nextSignature = publishedPageSignature(pageKey, page);
    if (nextSignature === publishedSignature) return;
    publishedSignature = nextSignature;
    if (pageKey !== activePageKey) liveRegionElements.clear();
    hydratePublishedPage(pageKey, page);
  } catch (error) {
    console.warn("[ReactCMS] Published content refresh failed.", error);
  }
}

async function finishPublishedLoad(pageKey, page, version) {
  await waitForPageRender(pageKey);
  // Let a route's scheduled render commit before applying its published values.
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  if (version !== navigationVersion) return;
  publishedSignature = publishedPageSignature(pageKey, page);
  hydratePublishedPage(pageKey, page);
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  if (version !== navigationVersion) return;
  await waitForPageRender(pageKey);
  if (version !== navigationVersion) return;
  automaticEditing.applyRegions(publishedRegions);
  rewritePublishedRouteLinks();
  discoverSectionElements();
  applyRuntimeTypography();
  await waitForCourseHero(pageKey);
  if (version !== navigationVersion) return;
  loadingPage = false;
  setPagePending(false);
}

function watchRouteNavigation() {
  let lastKey = routePageKey();
  async function onRouteChange() {
    const pageKey = routePageKey();
    if (pageKey === lastKey) return;
    lastKey = pageKey;
    const version = ++navigationVersion;
    setPublishedBrowserTitle(null);
    loadingPage = true;
    setPagePending(true);
    if (redirectPublishedSourceRoute()) return;
    if (publishedAliasSources.has("/" + pageKey)) {
      location.reload();
      return;
    }
    liveRegionElements.clear();
    publishedRegions = {};
    preloadPublishedRegions(pageKey, {});
    automaticEditing.applyRegions({});
    setRuntimeTypographyTree(null);
    try {
      const page = await fetchPublishedPage(pageKey);
      if (version !== navigationVersion) return;
      if (page?.deleted === true) {
        showDeletedPage();
        loadingPage = false;
        setPagePending(false);
        return;
      }
      await finishPublishedLoad(pageKey, page, version);
    } catch (error) {
      if (version === navigationVersion) reportLoadError(error);
    }
  }
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      void onRouteChange();
      return result;
    };
  }
  window.addEventListener("popstate", () => void onRouteChange());
}

function watchPublishedPage() {
  if (document.head) {
    new MutationObserver(applyPublishedBrowserTitle).observe(document.head, {
      childList: true, subtree: true, characterData: true
    });
  }
  document.addEventListener("click", (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target.closest?.("a[href]");
    if (anchor?.target && anchor.target !== "_self") return;
    const url = publishedRouteLink(anchor);
    if (!url) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (url.href !== location.href) location.assign(url.href);
  }, true);
  const observer = new MutationObserver(() => {
    window.requestAnimationFrame(discoverSectionElements);
    window.requestAnimationFrame(applyRuntimeTypography);
    window.requestAnimationFrame(rewritePublishedRouteLinks);
  });
  if (document.body) observer.observe(document.body, { childList: true, subtree: true });
  window.setInterval(refreshPublishedPage, 4000);
}

async function refreshCourseTracks() {
  if (!websiteId || !databaseUrl || !document.querySelector(
    ".hero-section__tracks, .our-courses__grid, .ai-journey__actions, .courses-list-section__container, .wizard-step__courses-list"
  )) return;
  try {
    const url = databaseUrl + "/registry/" + encodeURIComponent(websiteId) + "/routes.json";
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return;
    const routes = Object.values(await response.json() || {});
    const courses = routes.filter((route) => route?.published === true && route.course === true
      && /^\\/[a-z0-9-]+$/.test(route.path));
    automaticEditing.applyCourses(courses);
  } catch (error) {
    console.warn("[ReactCMS] Course links could not be refreshed.", error);
  }
}

function showDeletedPage() {
  document.title = "404 - Page not found";
  const root = document.getElementById("root") || document.body;
  root.innerHTML = '<main style="min-height:100vh;display:grid;place-items:center;padding:32px;background:#f8fafc;color:#0f172a;font-family:Inter,system-ui,sans-serif;text-align:center"><div><div style="font-size:72px;font-weight:800;line-height:1;color:#ef4444">404</div><h1 style="margin:20px 0 10px;font-size:36px">Page not found</h1><p style="margin:0 0 28px;color:#64748b">This page has been removed and is no longer available.</p><a href="/" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#2563eb;color:white;text-decoration:none;font-weight:700">Return home</a></div></main>';
  root.setAttribute("data-reactcms-deleted-route", "true");
}

async function loadCourseTemplateApplication(applicationUrl, templateRoute, sourceRoute, pageKey) {
  const validSourceRoute = typeof sourceRoute === "string" && /^\\/(?:[a-z0-9_-]+(?:\\/[a-z0-9_-]+)*)?$/i.test(sourceRoute);
  const validCourseRoute = /^(www\\.)?monkeytribe\\.in$/.test(location.hostname)
    && ["/promptx", "/growthx", "/brandx", "/copycraft"].includes(templateRoute);
  const applicationRoute = validSourceRoute ? sourceRoute : validCourseRoute ? templateRoute : null;
  if (window.self !== window.top || !applicationRoute || location.pathname === applicationRoute) {
    return import(applicationUrl);
  }

  const root = document.getElementById("root");
  if (!root) return import(applicationUrl);
  const originalUrl = location.pathname + location.search + location.hash;
  const originalState = history.state;
  history.replaceState(originalState, "", applicationRoute + location.search + location.hash);
  try {
    await import(applicationUrl);
    // The shell can mount the homepage before its router reads the source path.
    await waitForPageRender(pageKey);
  } finally {
    if (location.pathname.replace(/\\/$/, "") === applicationRoute.replace(/\\/$/, "")) {
      history.replaceState(originalState, "", originalUrl);
    }
  }
}

async function start() {
  if (!applicationSource) throw new Error("The ReactCMS application module is missing.");
  const isPublicPage = window.self === window.top;
  if (isPublicPage) {
    loadingPage = true;
    if (!document.querySelector("style[data-reactcms-page-guard]")) {
      const pendingStyle = document.createElement("style");
      pendingStyle.textContent = ${JSON.stringify(PAGE_PENDING_CSS)};
      document.head.appendChild(pendingStyle);
    }
    setPagePending(true);
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.href = new URL(applicationSource, location.origin).href;
    document.head.appendChild(preload);
  }
  const pageKey = routePageKey();
  activePageKey = pageKey;
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== window.parent || !message || message.rcms !== true
      || message.type !== "rcms/v1/field-update") return;
    if (message.payload?.regionId !== "__rcms_runtime_additions__") return;
    setRuntimeTypographyTree(message.payload.value);
  });
  let page = null;
  const shellPreview = window.self !== window.top && pageKey === "home"
    && new URLSearchParams(location.search).has("rcms_preview");
  if (websiteId && databaseUrl && !shellPreview) {
    try {
      const routesRequest = fetchRegisteredRoutes().catch(() => null);
      const home = isPublicPage && pageKey === "home";
      [page, startupRoutes] = await Promise.all([fetchPublishedPage(pageKey), home ? null : routesRequest]);
      if (isPublicPage) {
        updatePublishedAliases(startupRoutes);
        if (home) {
          void routesRequest.then((routes) => {
            startupRoutes = routes;
            updatePublishedAliases(routes);
            rewritePublishedRouteLinks();
          });
        }
        if (redirectPublishedSourceRoute()) return;
      }
      if (page?.deleted === true || !(await routeExists(pageKey, page))) {
        showDeletedPage();
        loadingPage = false;
        setPagePending(false);
        return;
      }
    } catch (error) {
      if (isPublicPage) throw error;
      console.warn("[ReactCMS] Preview content could not be read.", error);
    }
  }
  if (isPublicPage) {
    const initialRegions = pageRegions(page);
    preloadPublishedRegions(pageKey, initialRegions);
    automaticEditing.applyRegions(initialRegions);
  }
  const registeredRoute = Object.values(startupRoutes || {}).find((route) => route?.path === "/" + pageKey);
  const sourceRoute = publishedAliasSources.get("/" + pageKey) || registeredRoute?.sourceRoute;
  await loadCourseTemplateApplication(new URL(applicationSource, location.origin).href, page?.courseTemplateRoute, sourceRoute, pageKey);
  if (window.self === window.top && document.querySelector("script[data-reactcms-route-bootstrap]")
    && /^(www\\.)?monkeytribe\\.in$/.test(location.hostname)) {
    const loadCourses = () => { if (["home", "courses", "register"].includes(routePageKey())) void refreshCourseTracks(); };
    loadCourses();
    window.setInterval(loadCourses, 4000);
  }
  if (window.self !== window.top) {
    const observer = new MutationObserver(() => window.requestAnimationFrame(applyRuntimeTypography));
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
  }
  if (isPublicPage) {
    await finishPublishedLoad(pageKey, page, navigationVersion);
    if (websiteId && databaseUrl) {
      watchPublishedPage();
      watchRouteNavigation();
    }
  }
}

void start().catch(reportLoadError);
`;
}

export function isVercelWebsite(website) {
  try {
    const hostname = new URL(String(website?.domain || "")).hostname.toLowerCase();
    return hostname === "vercel.app" || hostname.endsWith(".vercel.app");
  } catch {
    return false;
  }
}

export function ensureVercelSpaConfig(existingContent = "") {
  const source = String(existingContent || "").trim();
  let config = {};
  if (source) {
    try {
      config = JSON.parse(source);
    } catch {
      throw new Error("The connected project's vercel.json is not valid JSON.");
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("The connected project's vercel.json must contain a JSON object.");
    }
  }

  if (config.rewrites !== undefined && !Array.isArray(config.rewrites)) {
    throw new Error("The connected project's vercel.json rewrites value must be an array.");
  }

  const rewrites = config.rewrites || [];
  const catchAllIndex = rewrites.findIndex((rewrite) => {
    const ruleSource = String(rewrite?.source || "");
    return ["/:path*", "/(.*)", "/**"].includes(ruleSource);
  });
  const configured = catchAllIndex >= 0
    && String(rewrites[catchAllIndex]?.destination || "").split("?")[0] === "/";
  if (configured) {
    return { content: source || `${JSON.stringify(config, null, 2)}\n`, changed: false };
  }

  const spaRewrite = { source: "/:path*", destination: "/" };
  const nextRewrites = catchAllIndex >= 0
    ? rewrites.map((rewrite, index) => index === catchAllIndex ? spaRewrite : rewrite)
    : [...rewrites, spaRewrite];

  return {
    content: `${JSON.stringify({
      ...config,
      rewrites: nextRewrites
    }, null, 2)}\n`,
    changed: true
  };
}

const GIT_CONTENT_GLOBAL = "__REACTCMS_GIT_CONTENT__";

export function parseReactCmsGitContent(existingContent = "") {
  const source = String(existingContent || "").trim();
  if (!source) return {};

  const match = source.match(
    /^(?:window|globalThis)\.__REACTCMS_GIT_CONTENT__\s*=\s*([\s\S]*?);?\s*$/
  );
  if (!match) {
    throw new Error(
      "public/reactcms-content.js is not a ReactCMS Git content manifest."
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(match[1]);
  } catch {
    throw new Error("public/reactcms-content.js contains invalid JSON content.");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("public/reactcms-content.js must contain a page content object.");
  }
  return manifest;
}

export function mergeReactCmsGitContent(existingContent, pageKey, regions = {}) {
  const page = String(pageKey || "").replace(/^\/+|\/+$/g, "") || "home";
  const manifest = parseReactCmsGitContent(existingContent);
  const currentPage = manifest[page];
  const currentRegions = currentPage && typeof currentPage === "object" && !Array.isArray(currentPage)
    ? currentPage
    : {};
  const safeRegions = Object.fromEntries(
    Object.entries(regions || {}).filter(([, value]) => value !== undefined)
  );
  const nextManifest = {
    ...manifest,
    [page]: {
      ...currentRegions,
      ...safeRegions
    }
  };

  return `window.${GIT_CONTENT_GLOBAL} = ${JSON.stringify(nextManifest, null, 2)};\n`;
}

export function ensureReactCmsContentLoader(existingHtml = "") {
  const source = String(existingHtml || "");
  if (/\bsrc=["']\/reactcms-content\.js["']/i.test(source)) {
    return { content: source, changed: false };
  }

  const loader = '  <script src="/reactcms-content.js"></script>\n';
  const moduleScript = /[ \t]*<script\b[^>]*\btype=["']module["'][^>]*>/i;
  if (moduleScript.test(source)) {
    return {
      content: source.replace(moduleScript, (match) => `${loader}${match.trimStart()}`),
      changed: true
    };
  }
  if (/<\/head>/i.test(source)) {
    return {
      content: source.replace(/<\/head>/i, `${loader}</head>`),
      changed: true
    };
  }
  throw new Error("The connected index.html does not contain a script or head element.");
}

export const sourceProviderService = {
  verifyExistingLiveRouting,
  async readGitHubFile(connection, filePath, token = "") {
    const repository = normalizeRepository(connection?.repository);
    const branch = connection?.branch || "main";
    const path = providerPath(connection, filePath);
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
    const file = await githubJson(url, token);
    if (file.type !== "file") throw new Error("The connected GitHub path is not a file.");
    if (file.encoding === "base64" && file.content) {
      return {
        content: base64ToText(file.content),
        sha: file.sha,
        path
      };
    }
    if (!file.download_url) throw new Error("GitHub did not return readable file content.");
    const response = await fetch(file.download_url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    if (!response.ok) throw new Error(`GitHub could not read ${path}.`);
    return { content: await response.text(), sha: file.sha, path };
  },

  async writeGitHubFile(connection, filePath, content, message, token) {
    const effectiveToken = String(token || "").trim();
    if (!effectiveToken) {
      throw new Error("A GitHub token with Contents: Read and write permission is required to publish.");
    }
    const repository = normalizeRepository(connection?.repository);
    const branch = connection?.branch || "main";
    const path = providerPath(connection, filePath);
    let current = null;
    try {
      current = await this.readGitHubFile(connection, filePath, effectiveToken);
    } catch (error) {
      if (!/not found/i.test(error.message)) throw error;
    }
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${repository}/contents/${encodedPath}`;
    const result = await githubJson(url, effectiveToken, {
      method: "PUT",
      body: JSON.stringify({
        message: message || `Update ${path} from ReactCMS`,
        content: bytesToBase64(String(content ?? "")),
        branch,
        ...(current?.sha ? { sha: current.sha } : {})
      })
    });
    return {
      provider: "github",
      path,
      revision: result.commit?.sha || null,
      url: result.commit?.html_url || result.content?.html_url || null
    };
  },

  async listCPanelFiles(credentials, directory) {
    return cpanelRequest(credentials, "list", { directory });
  },

  async readCPanelFile(credentials, filePath) {
    return cpanelRequest(credentials, "read", { filePath: normalizePath(filePath) });
  },

  async writeCPanelFile(credentials, filePath, content) {
    const data = await cpanelRequest(credentials, "write", {
      filePath: normalizePath(filePath),
      content: String(content ?? "")
    });
    return {
      provider: "cpanel",
      path: normalizePath(filePath),
      revision: data?.mtime || Date.now(),
      url: null
    };
  },

  async listSftpFiles(credentials, directory) {
    return sftpRequest(credentials, "list", { directory });
  },

  async resolveSftpDocumentRoot(credentials, preferredRoot = "public_html") {
    const candidates = Array.from(new Set([
      normalizeDocumentRoot(preferredRoot),
      "public_html",
      "."
    ]));

    for (const candidate of candidates) {
      try {
        const entries = await this.listSftpFiles(credentials, candidate);
        const hasIndex = entries.some((entry) => (
          entry?.type === "file"
          && String(entry.name || "").toLowerCase() === "index.html"
        ));
        if (hasIndex) return candidate;
      } catch (error) {
        if (!/not found|no such file|does not exist|could not find/i.test(error?.message || "")) {
          throw error;
        }
      }
    }

    throw new Error(
      "ReactCMS could not find index.html in the selected root, public_html, or the StackCP FTP account root. Enter the directory that contains the live index.html file."
    );
  },

  async readSftpFile(credentials, filePath) {
    return sftpRequest(credentials, "read", { filePath: normalizePath(filePath) });
  },

  async writeSftpFile(credentials, filePath, content) {
    const path = normalizePath(filePath);
    const data = await sftpRequest(credentials, "write", {
      filePath: path,
      content: String(content ?? "")
    });
    return {
      provider: "sftp",
      path,
      revision: data?.mtime || Date.now(),
      url: null
    };
  },

  async readFile(website, filePath) {
    const connection = website?.connection || {};
    const credentials = sourceCredentialService.get(website?.id);
    if (connection.provider === "github") {
      return this.readGitHubFile(connection, filePath, credentials.token || "");
    }
    if (connection.provider === "cpanel") {
      if (!hasCpanelCredentials(credentials)) {
        throw new Error("Reconnect the cPanel session before reading source files.");
      }
      const path = providerPath(connection, filePath);
      const content = await this.readCPanelFile(credentials, path);
      return { content, path };
    }
    if (connection.provider === "sftp") {
      if (!hasSftpCredentials(credentials)) {
        throw new Error("Reconnect the StackCP SFTP session before reading source files.");
      }
      const path = providerPath(connection, filePath);
      const content = await this.readSftpFile(credentials, path);
      return { content, path };
    }
    throw new Error("This website is not connected to a writable source provider.");
  },

  async writeFile(website, filePath, content, message) {
    const connection = website?.connection || {};
    const credentials = sourceCredentialService.get(website?.id);
    if (connection.provider === "github") {
      return this.writeGitHubFile(
        connection,
        filePath,
        content,
        message,
        credentials.token
      );
    }
    if (connection.provider === "cpanel") {
      if (!hasCpanelCredentials(credentials)) {
        throw new Error("Reconnect the cPanel session before publishing.");
      }
      return this.writeCPanelFile(
        credentials,
        providerPath(connection, filePath),
        content
      );
    }
    if (connection.provider === "sftp") {
      if (!hasSftpCredentials(credentials)) {
        throw new Error("Reconnect the StackCP SFTP session before publishing.");
      }
      return this.writeSftpFile(
        credentials,
        providerPath(connection, filePath),
        content
      );
    }
    throw new Error("This website is not connected to a writable source provider.");
  },

  async ensureSpaRouting(website, options = {}) {
    const provider = website?.connection?.provider;
    const usesHtaccess = provider === "cpanel" || provider === "sftp";
    const usesVercelConfig = provider === "github" && isVercelWebsite(website);
    if (!usesHtaccess && !usesVercelConfig) {
      return { changed: false, configured: false };
    }

    const configPath = usesVercelConfig ? "vercel.json" : ".htaccess";
    if (usesHtaccess && options.skipIfCredentialsUnavailable) {
      const credentials = sourceCredentialService.get(website?.id);
      const hasCredentials = provider === "sftp"
        ? hasSftpCredentials(credentials)
        : hasCpanelCredentials(credentials);
      if (!hasCredentials) {
        return {
          changed: false,
          configured: false,
          deploymentPending: false,
          skipped: true,
          reason: "credentials-unavailable",
          provider,
          path: configPath
        };
      }
    }

    let currentContent = "";
    try {
      const file = await this.readFile(website, configPath);
      currentContent = file?.content || "";
    } catch (error) {
      if (!/not found|no such file|does not exist|could not find/i.test(error?.message || "")) {
        throw error;
      }
    }

    const redirects = usesHtaccess ? publishedUrlRedirects(options.routePages, options.publishingPageId) : undefined;
    const result = usesVercelConfig
      ? ensureVercelSpaConfig(currentContent)
      : ensureSpaHtaccess(currentContent, redirects);
    const installLiveBridge = () => this.ensureRouteDeletionGuard(website, redirects);
    const installedBridge = website?.id && redirects?.length ? await installLiveBridge() : null;
    let writeResult = null;
    if (result.changed) {
      writeResult = await this.writeFile(
        website,
        configPath,
        result.content,
        usesVercelConfig
          ? "Configure Vercel SPA routing for ReactCMS"
          : "Configure SPA routing for ReactCMS"
      );
      const remote = await this.readFile(website, configPath);
      if (String(remote?.content ?? "") !== result.content) {
        throw new Error(
          `The hosting provider accepted ${configPath}, but SPA route verification did not match.`
        );
      }
    }

    const deletionGuard = usesHtaccess && website?.id
      ? installedBridge || await installLiveBridge()
      : { changed: false, configured: false };

    return {
      changed: result.changed || deletionGuard.changed,
      configured: true,
      deploymentPending: usesVercelConfig,
      provider,
      path: configPath,
      deletionGuardConfigured: deletionGuard.configured,
      deletionGuardChanged: deletionGuard.changed,
      publishedStyleBridgeConfigured: deletionGuard.configured,
      revision: writeResult?.revision || null,
      url: writeResult?.url || null
    };
  },

  async ensureRouteDeletionGuard(website, redirects) {
    if (!website?.id) {
      return { changed: false, configured: false, reason: "website-id-unavailable" };
    }

    const indexFile = await this.readFile(website, "index.html");
    const bootstrapContent = routeDeletionBootstrapSource();
    let currentBootstrap = "";
    try {
      currentBootstrap = (await this.readFile(website, ROUTE_BOOTSTRAP_PATH))?.content || "";
    } catch (error) {
      if (!/not found|no such file|does not exist|could not find/i.test(error?.message || "")) {
        throw error;
      }
    }
    const bootstrapChanged = currentBootstrap !== bootstrapContent;
    const hasVersionedBootstrap = /<script\b(?=[^>]*\bdata-reactcms-route-bootstrap(?:\s|=|>))(?=[^>]*\bsrc=["'][^"']*[?&]rcms=)[^>]*>/i
      .test(String(indexFile?.content || ""));
    const nextIndex = ensureRouteDeletionBootstrapHtml(
      indexFile?.content,
      website.id,
      DEFAULT_FIREBASE_DATABASE_URL,
      bootstrapChanged || !hasVersionedBootstrap ? Date.now() : "",
      redirects
    );

    let changed = false;
    if (bootstrapChanged) {
      await this.writeFile(
        website,
        ROUTE_BOOTSTRAP_PATH,
        bootstrapContent,
        "Install ReactCMS live content and deleted-route bridge"
      );
      const remoteBootstrap = await this.readFile(website, ROUTE_BOOTSTRAP_PATH);
      if (String(remoteBootstrap?.content ?? "") !== bootstrapContent) {
        throw new Error("The ReactCMS live bridge was uploaded but could not be verified.");
      }
      changed = true;
    }

    if (nextIndex.changed) {
      await this.writeFile(
        website,
        "index.html",
        nextIndex.content,
        "Load the ReactCMS live content and deleted-route bridge"
      );
      const remoteIndex = await this.readFile(website, "index.html");
      if (String(remoteIndex?.content ?? "") !== nextIndex.content) {
        throw new Error("index.html was updated but the ReactCMS live bridge could not be verified.");
      }
      changed = true;
    }

    return {
      changed,
      configured: true,
      path: ROUTE_BOOTSTRAP_PATH,
      applicationSource: nextIndex.applicationSource
    };
  },

  async writeContentManifest(website, pageKey, regions) {
    const manifestPath = "public/reactcms-content.js";
    let currentManifest = "";
    try {
      currentManifest = (await this.readFile(website, manifestPath))?.content || "";
    } catch (error) {
      if (!/not found|no such file|does not exist|could not find/i.test(error?.message || "")) {
        throw error;
      }
    }

    const indexFile = await this.readFile(website, "index.html");
    const nextManifest = mergeReactCmsGitContent(
      currentManifest,
      pageKey,
      regions
    );
    const nextIndex = ensureReactCmsContentLoader(indexFile.content);
    const files = [];
    if (nextManifest !== currentManifest) {
      files.push({ path: manifestPath, content: nextManifest });
    }
    if (nextIndex.changed) {
      files.push({ path: "index.html", content: nextIndex.content });
    }

    if (!files.length) {
      return {
        provider: website?.connection?.provider,
        revision: null,
        files: [],
        changed: false,
        deploymentPending: false
      };
    }

    const result = await this.writeFiles(
      website,
      files,
      `Publish ${pageKey || "home"} content from ReactCMS`
    );
    return {
      ...result,
      changed: true,
      deploymentPending: isVercelWebsite(website)
    };
  },

  async writeFiles(website, files = [], message) {
    const provider = website?.connection?.provider;
    const verifiesRemoteWrites = provider === "cpanel" || provider === "sftp";

    if (!Array.isArray(files) || (!files.length && !verifiesRemoteWrites)) {
      throw new Error("No connected source files were provided.");
    }

    const preparedFiles = files.map((file) => {
      const binding = bindRuntimeWebsiteId(file.content, website?.id);
      return {
        path: file.path,
        content: binding.content,
        runtimeRebound: binding.changed,
        previousWebsiteIds: binding.previousWebsiteIds
      };
    });
    const results = [];
    for (const file of preparedFiles) {
      const writeResult = await this.writeFile(
        website,
        file.path,
        file.content,
        message || `Publish ${file.path} from ReactCMS`
      );
      if (verifiesRemoteWrites) {
        const remote = await this.readFile(website, file.path);
        if (String(remote?.content ?? "") !== file.content) {
          throw new Error(
            `The hosting server accepted ${file.path}, but read-back verification did not match.`
          );
        }
      }
      results.push({
        ...writeResult,
        verified: verifiesRemoteWrites,
        runtimeRebound: file.runtimeRebound
      });
    }

    let cacheBusted = false;
    let cacheVersion = null;
    if (
      verifiesRemoteWrites
      && preparedFiles.some((file) => /\.(?:js|css)$/i.test(file.path))
    ) {
      const entry = await this.readFile(website, "index.html");
      const versioned = versionLocalBuildAssets(entry.content);
      if (versioned.changed) {
        const writeResult = await this.writeFile(
          website,
          "index.html",
          versioned.content,
          "Refresh deployed ReactCMS assets"
        );
        const remote = await this.readFile(website, "index.html");
        if (String(remote?.content ?? "") !== versioned.content) {
          throw new Error(
            "The hosting server accepted index.html, but cache-refresh verification did not match."
          );
        }
        results.push({
          ...writeResult,
          verified: true,
          cacheManifest: true
        });
        cacheBusted = true;
        cacheVersion = versioned.version;
      }
    }

    if (verifiesRemoteWrites || isVercelWebsite(website)) {
      const htaccessResult = await this.ensureSpaRouting(website);
      if (htaccessResult.changed) {
        results.push({
          ...htaccessResult,
          verified: verifiesRemoteWrites,
          spaRoutingConfigured: true
        });
      }
    }

    return {
      provider: results.at(-1)?.provider || provider,
      revision: results.at(-1)?.revision || null,
      files: results,
      verified: verifiesRemoteWrites,
      cacheBusted,
      cacheVersion,
      runtimeRebound: preparedFiles.some((file) => file.runtimeRebound),
      previousWebsiteIds: Array.from(new Set(
        preparedFiles.flatMap((file) => file.previousWebsiteIds)
      ))
    };
  }
};

export default sourceProviderService;
