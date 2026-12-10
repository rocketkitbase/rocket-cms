import React, { useState, useEffect } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Edit3, Eye, Copy, Search, FileText, Trash2, Globe, Plus, RefreshCw, Settings } from "lucide-react";
import { usePages } from "../../hooks/usePages";
import { useLocale } from "../../hooks/useLocale";
import { useWebsites } from "../../hooks/useWebsites";
import { useWebsiteSync } from "../../hooks/useWebsiteSync";
import Table, { TableRow, TableCell } from "../../components/ui/Table";
import Button from "../../components/ui/Button";
import Card from "../../components/ui/Card";
import EmptyState from "../../components/ui/EmptyState";
import ManualRouteImportModal from "../../components/websites/ManualRouteImportModal";
import Modal from "../../components/ui/Modal";
import Input from "../../components/ui/Input";
import { useAuth } from "../../hooks/useAuth";
import { normalizePageSlug, pageRouteExists, resolvePageKey } from "../../services/pageCreationUtils";
import { pageService } from "../../services/pageService";
import contentSyncService from "../../services/contentSyncService";
import { readLiveDocumentTitle } from "../../services/sourceProviderService";
import { isMonkeyTribeWebsite, monkeyTribePublicRoutes, MONKEY_TRIBE_COURSE_TEMPLATES } from "../../services/monkeyTribeRoutes";

export function PagesListPage() {
  const { websiteId } = useParams();
  const navigate = useNavigate();
  const { pages, pageLoading, fetchPages, deletePage, createPage } = usePages();
  const { user, isSuperAdmin } = useAuth();
  const { selectWebsite, selectedWebsite } = useWebsites();
  const { activeLocales, activeLocale, setLocale } = useLocale(websiteId);

  const [searchTerm, setSearchTerm] = useState("");
  const [activeFilter, setActiveFilter] = useState("all");
  const [copyPage, setCopyPage] = useState(null);
  const [creatingCourse, setCreatingCourse] = useState(false);
  const [courseTemplateRoute, setCourseTemplateRoute] = useState("/promptx");
  const [copyTitle, setCopyTitle] = useState("");
  const [copySlug, setCopySlug] = useState("");
  const [copyError, setCopyError] = useState("");
  const [copying, setCopying] = useState(false);
  const [pageDetails, setPageDetails] = useState(null);
  const [detailsError, setDetailsError] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);
  const detailsId = pageDetails?.id;
  const detailsRoute = pageDetails?.route;
  const detailsDomain = selectedWebsite?.id === websiteId ? selectedWebsite.domain : "";

  useEffect(() => {
    if (!detailsId || !detailsRoute) return;
    const controller = new AbortController();
    const readCurrentTitle = async () => {
      const [published, live] = await Promise.all([
        contentSyncService.getPublished(websiteId, resolvePageKey({ route: detailsRoute })),
        detailsDomain ? readLiveDocumentTitle({ domain: detailsDomain }, detailsRoute, controller.signal) : null
      ]);
      const configuredTitle = typeof published?.seo?.metaTitle === "string" ? published.seo.metaTitle.trim() : "";
      const currentTitle = live ? (live.usesPublishedTitle && configuredTitle) || live.title : configuredTitle;
      if (controller.signal.aborted) return;
      setPageDetails((current) => current?.id === detailsId ? {
        ...current,
        currentTitle,
        metaTitle: currentTitle && !current.metaTitleEdited ? currentTitle : current.metaTitle
      } : current);
    };
    void readCurrentTitle().catch(() => {
      if (controller.signal.aborted) return;
      setPageDetails((current) => current?.id === detailsId ? { ...current, currentTitle: "" } : current);
    });
    return () => controller.abort();
  }, [detailsId, detailsRoute, detailsDomain, websiteId]);

  const openPageDetails = (page) => {
    const route = page.route || (page.slug === "home" ? "/" : `/${page.slug || ""}`);
    setDetailsError("");
    setPageDetails({
      id: page.id,
      route,
      imported: page.isImported || page.source === "imported",
      title: page.locales?.[activeLocale]?.title || page.title || "",
      metaTitle: page.locales?.[activeLocale]?.seo?.metaTitle ?? page.seo?.metaTitle ?? "",
      slug: route === "/" ? "home" : route.replace(/^\/+/, "")
    });
  };

  const savePageDetails = async (event) => {
    event.preventDefault();
    if (savingDetails) return;
    setSavingDetails(true);
    setDetailsError("");
    try {
      await pageService.updatePageDetails(websiteId, pageDetails.id, activeLocale || "en", {
        ...pageDetails,
        metaTitle: pageDetails.metaTitleEdited ? pageDetails.metaTitle : undefined
      });
      setPageDetails(null);
      await fetchPages(websiteId);
    } catch (error) {
      setDetailsError(error.message || "The page details could not be saved.");
    } finally {
      setSavingDetails(false);
    }
  };

  const openDuplicate = (page) => {
    const title = page.locales?.[activeLocale]?.title || page.title || "Untitled Page";
    const base = normalizePageSlug(page.slug || title) + "-copy";
    let slug = base;
    let index = 2;
    while (pageRouteExists(pages, slug)) slug = `${base}-${index++}`;
    setCopyPage(page);
    setCopyTitle(`${title} Copy`);
    setCopySlug(slug);
    setCopyError("");
  };

  const openCourse = () => {
    setCreatingCourse(true);
    setCourseTemplateRoute("/promptx");
    setCopyTitle("");
    setCopySlug("");
    setCopyError("");
  };

  const closeCreation = () => {
    setCopyPage(null);
    setCreatingCourse(false);
  };

  const handleDuplicate = async (event) => {
    event.preventDefault();
    if (copying) return;
    const title = copyTitle.trim();
    const slug = normalizePageSlug(copySlug);
    if (!title || !slug || (creatingCourse && slug === "home")) { setCopyError("Enter a name and a unique URL slug."); return; }
    if (creatingCourse && slug.includes("/")) { setCopyError("Use a single URL slug, such as ai-design."); return; }
    if (pageRouteExists(pages, slug)) { setCopyError("This URL slug is already used. Choose a different slug."); return; }
    setCopying(true);
    setCopyError("");
    try {
      const page = await createPage(websiteId, {
        title, slug, route: slug === "home" ? "/" : `/${slug}`, routeId: slug,
        ...(creatingCourse ? { courseTemplateRoute } : { copyFromPageId: copyPage.id }),
        status: "draft", source: "cms",
        userId: user?.email || user?.uid || ""
      });
      closeCreation();
      navigate(`/content/${websiteId}/pages/${page.id}/editor?mode=edit`);
    } catch (error) {
      setCopyError(error.message || (creatingCourse ? "The course could not be created." : "The page could not be duplicated."));
    } finally { setCopying(false); }
  };

  const {
    sync,
    importManual,
    rescanSource,
    syncLoading,
    syncProgress
  } = useWebsiteSync(websiteId);
  const [showManualSync, setShowManualSync] = useState(false);
  const [importingMissingPages, setImportingMissingPages] = useState(false);
  const monkeyTribe = selectedWebsite?.id === websiteId && isMonkeyTribeWebsite(selectedWebsite);
  const missingMonkeyTribeRoutes = monkeyTribe && selectedWebsite.sourceConnected
    ? monkeyTribePublicRoutes(selectedWebsite.connection?.provider).filter(({ slug }) => !pageRouteExists(pages, slug))
    : [];

  const handleImportMissingPages = async () => {
    setImportingMissingPages(true);
    try {
      await importManual(missingMonkeyTribeRoutes, { addOnly: true });
      await fetchPages(websiteId);
    } catch (error) {
      console.error(error);
    } finally {
      setImportingMissingPages(false);
    }
  };

  const handleSync = async () => {
    const result = await sync();
    if (!result || result.success === false) {
      setShowManualSync(true);
    }
  };

  const handleSourceRescan = async () => {
    const result = await rescanSource();
    if (result?.success) await fetchPages(websiteId);
  };

  useEffect(() => {
    if (websiteId) {
      selectWebsite(websiteId);
      fetchPages(websiteId);
    }
  }, [websiteId, selectWebsite, fetchPages]);

  const handleDelete = async (pageId, title) => {
    if (window.confirm(`Are you sure you want to permanently delete the page "${title}"?`)) {
      try {
        await deletePage(websiteId, pageId);
      } catch (err) {
        console.error(err);
      }
    }
  };

  const filteredPages = pages.filter((page) => {
    // Check Active Filter Tab
    const pageStatus = page.status || "draft";
    const pageSource = page.source || "cms";
    
    if (activeFilter === "imported") {
      if (pageSource !== "imported" || pageStatus === "archived") return false;
    } else if (activeFilter === "cms") {
      if (pageSource !== "cms" || pageStatus === "archived") return false;
    } else if (activeFilter === "generated") {
      if (pageSource !== "generated" || pageStatus === "archived") return false;
    } else if (activeFilter === "archived") {
      if (pageStatus !== "archived") return false;
    } else {
      if (pageStatus === "archived") return false;
    }

    // Check active locale data or fallback to page title/slug
    const localeData = page.locales?.[activeLocale] || {};
    const title = localeData.title || page.title || "";
    const slug = localeData.slug || page.slug || "";
    return (
      title.toLowerCase().includes(searchTerm.toLowerCase()) ||
      slug.toLowerCase().includes(searchTerm.toLowerCase())
    );
  });

  const getSourceBadge = (source) => {
    switch (source) {
      case "imported":
        return <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-500/10 text-blue-400 border border-blue-500/20">Imported</span>;
      case "generated":
        return <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-500/10 text-purple-400 border border-purple-500/20">Generated</span>;
      case "cms":
      default:
        return <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">CMS</span>;
    }
  };

  const getStatusColor = (status) => {
    switch (status) {
      case "published": return "bg-emerald-500/10 text-emerald-400 border-emerald-500/25";
      case "archived": return "bg-slate-800 text-slate-400 border-slate-700";
      case "draft":
      default:
        return "bg-amber-500/10 text-amber-400 border-amber-500/25";
    }
  };

  const tableHeaders = [
    { label: "Page Name" },
    { label: "Path Slug" },
    { label: "Source" },
    { label: "Status" },
    { label: "Last Updated" },
    { label: "Actions", className: "text-right" }
  ];

  if (!selectedWebsite) {
    return <div className="text-left text-slate-400 py-6">Loading website pages...</div>;
  }

  return (
    <div className="space-y-6 text-left">
      {/* Top Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-admin-text tracking-tight flex items-center gap-2">
            <FileText className="w-6 h-6 text-primary" />
            <span>Pages</span>
          </h2>
          <p className="text-sm text-admin-secondary">
            View, edit, and publish connected pages visually on <span className="font-semibold text-admin-text">{selectedWebsite.name}</span>
          </p>
        </div>
        <div className="flex gap-3">
          {monkeyTribe && (
            <Button onClick={openCourse} variant="outline" className="gap-2">
              <Plus className="w-3.5 h-3.5" /> New Course
            </Button>
          )}
          <Button
            onClick={() => navigate(`/content/${websiteId}/pages/new`)}
            variant="primary"
            className="gap-2 font-bold py-2.5 cursor-pointer text-xs"
          >
            <Plus className="w-3.5 h-3.5" />
            New Page
          </Button>
          {!pageLoading && missingMonkeyTribeRoutes.length > 0 && (
            <Button variant="outline" onClick={handleImportMissingPages} loading={importingMissingPages}>
              Import Missing Pages
            </Button>
          )}
          {selectedWebsite.sourceConnected ? isSuperAdmin && (
            <Button
              onClick={handleSourceRescan}
              variant="outline"
              className="gap-2 font-bold py-2.5 cursor-pointer border-slate-805 text-xs"
              loading={syncLoading}
              title={syncProgress || "Scan the connected source again for routes"}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncLoading ? "animate-spin" : ""}`} />
              Rescan Source
            </Button>
          ) : (
            <Button
              onClick={handleSync}
              variant="outline"
              className="gap-2 font-bold py-2.5 cursor-pointer border-slate-805 text-xs"
              loading={syncLoading}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncLoading ? "animate-spin" : ""}`} />
              Sync Now
            </Button>
          )}
        </div>
      </div>

      {/* Toolbar & Filters Card */}
      <Card className="p-4 bg-slate-900/40 backdrop-blur-md border-admin-border dark:border-slate-800">
        <div className="space-y-4">
          <div className="flex flex-col md:flex-row gap-4 items-center justify-between">
            {/* Search bar */}
            <div className="relative w-full md:max-w-md">
              <Search className="absolute left-3 top-2.5 w-4 h-4 text-admin-secondary pointer-events-none" />
              <input
                type="text"
                placeholder="Search pages by name or slug..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full text-sm pl-9 pr-4 py-2 rounded-lg border border-admin-border bg-white text-admin-text dark:bg-slate-850 dark:border-slate-800 outline-none hover:border-slate-600 focus:border-primary focus:ring-2 focus:ring-primary/25 transition-all"
              />
            </div>

            {/* Locale Picker Pill Tabs */}
            <div className="flex items-center gap-2 overflow-x-auto self-start md:self-auto max-w-full pb-1 md:pb-0">
              <span className="text-xs font-semibold text-admin-secondary flex items-center gap-1 flex-shrink-0">
                <Globe className="w-3.5 h-3.5" /> Editing language:
              </span>
              <div className="flex bg-slate-950/40 border border-admin-border dark:border-slate-800 p-1 rounded-lg">
                {activeLocales.map((code) => (
                  <button
                    key={code}
                    onClick={() => setLocale(code)}
                    className={`text-xs px-2.5 py-1 rounded-md font-bold uppercase transition-all cursor-pointer ${
                      activeLocale === code
                        ? "bg-primary text-white shadow"
                        : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {code}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Filter tabs */}
          <div className="flex gap-2 border-t border-slate-800 pt-3 overflow-x-auto pb-1 max-w-full">
            {["all", "imported", "cms", "generated", "archived"].map((filt) => (
              <button
                key={filt}
                onClick={() => setActiveFilter(filt)}
                className={`text-xs px-3 py-1.5 rounded-lg border font-bold capitalize transition-all cursor-pointer flex-shrink-0 ${
                  activeFilter === filt
                    ? "bg-slate-800 text-white border-slate-700"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                {filt} Pages
              </button>
            ))}
          </div>
        </div>
      </Card>

      {/* Pages List Section */}
      {pageLoading && pages.length === 0 ? (
        <div className="text-center py-10 text-admin-secondary text-sm">
          Fetching pages from server...
        </div>
      ) : filteredPages.length === 0 ? (
        <EmptyState
          title={searchTerm ? "No results found" : "No pages created yet"}
          description={searchTerm ? "Try searching for a different keyword or slug path." : "Start structuring your website. Create your first page above!"}
          icon={FileText}
        />
      ) : (
        <Table headers={tableHeaders}>
          {filteredPages.map((page) => {
            const localeData = page.locales?.[activeLocale] || {};
            const displayTitle = localeData.title || page.title || "Untitled Page";
            const displaySlug = localeData.slug || page.slug || "";
            const pageStatus = page.status || "draft";
            
            return (
              <TableRow key={page.id}>
                <TableCell className="font-semibold text-admin-text flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-slate-950/20 border border-slate-800/40 flex items-center justify-center text-primary flex-shrink-0">
                    <FileText className="w-4 h-4" />
                  </div>
                  <div>
                    <span className="block text-sm font-semibold">{displayTitle}</span>
                    <span className="block text-[10px] text-admin-secondary font-mono mt-0.5">
                      {page.route || `/${displaySlug}`}
                    </span>
                  </div>
                </TableCell>
                <TableCell>
                  <code className="text-xs px-2 py-0.5 bg-slate-950/20 border border-slate-800/30 rounded text-purple-400 font-mono">
                    /{displaySlug}
                  </code>
                </TableCell>
                <TableCell>
                  {getSourceBadge(page.source)}
                </TableCell>
                <TableCell>
                  <span className={`px-2 py-0.5 rounded-full text-xs font-bold capitalize border ${getStatusColor(pageStatus)}`}>
                    {pageStatus}
                  </span>
                </TableCell>
                <TableCell className="text-xs text-admin-secondary">
                  {page.updatedAt ? new Date(page.updatedAt).toLocaleString() : "Never"}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-1.5">
                    {/* Preview the connected website without editor controls */}
                    <button
                      onClick={() => navigate(`/content/${websiteId}/pages/${page.id}/editor?mode=preview`)}
                      className="p-1.5 rounded-lg hover:bg-slate-850 text-admin-secondary hover:text-white transition-colors cursor-pointer"
                      title={`View ${displayTitle}`}
                      aria-label={`View ${displayTitle}`}
                    >
                      <Eye className="w-4 h-4" />
                    </button>

                    {/* Open the primary visual editing experience */}
                    <button
                      onClick={() => navigate(`/content/${websiteId}/pages/${page.id}/editor?mode=edit`)}
                      className="p-1.5 rounded-lg hover:bg-blue-500/10 text-admin-secondary hover:text-blue-400 transition-colors cursor-pointer"
                      title={`Edit ${displayTitle}`}
                      aria-label={`Edit ${displayTitle}`}
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>

                    <button
                      onClick={() => openPageDetails(page)}
                      className="p-1.5 rounded-lg hover:bg-blue-500/10 text-admin-secondary hover:text-blue-400 transition-colors cursor-pointer"
                      title={`Edit page details for ${displayTitle}`}
                      aria-label={`Edit page details for ${displayTitle}`}
                    >
                      <Settings className="w-4 h-4" />
                    </button>

                    <button
                      onClick={() => openDuplicate(page)}
                      className="p-1.5 rounded-lg hover:bg-blue-500/10 text-admin-secondary hover:text-blue-400 transition-colors cursor-pointer"
                      title={`Duplicate ${displayTitle}`}
                      aria-label={`Duplicate ${displayTitle}`}
                    >
                      <Copy className="w-4 h-4" />
                    </button>

                    {/* Delete Page */}
                    <button
                      onClick={() => handleDelete(page.id, displayTitle)}
                      className="p-1.5 rounded-lg hover:bg-slate-850 text-admin-secondary hover:text-admin-danger transition-colors cursor-pointer"
                      title="Delete Page"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </Table>
      )}

      <Modal isOpen={Boolean(pageDetails)} onClose={() => { if (!savingDetails) setPageDetails(null); }} title="Edit page details">
        {pageDetails && (
          <form onSubmit={savePageDetails} className="space-y-4">
            <Input label="Page name" value={pageDetails.title} onChange={(event) =>
              setPageDetails({ ...pageDetails, title: event.target.value })} required autoFocus disabled={savingDetails} />
            <p className="text-xs text-admin-secondary" aria-live="polite">
              {pageDetails.currentTitle === undefined ? "Reading the current browser title…" : pageDetails.currentTitle
                ? <>Current browser title <span className="font-semibold text-admin-text">{pageDetails.currentTitle}</span></>
                : "The current browser title is unavailable."}
            </p>
            <Input label="Browser title" value={pageDetails.currentTitle === undefined && !pageDetails.metaTitleEdited ? "" : pageDetails.metaTitle}
              onChange={(event) => setPageDetails({ ...pageDetails, metaTitle: event.target.value, metaTitleEdited: true })} disabled={savingDetails} />
            <p className="text-xs text-admin-secondary">This title appears in the browser tab. Leave it blank to use the website’s default title.</p>
            <Input label="URL path" value={pageDetails.route === "/" ? "/" : pageDetails.slug} onChange={(event) =>
              setPageDetails({ ...pageDetails, slug: event.target.value })} required disabled={savingDetails || pageDetails.route === "/"} />
            {pageDetails.route === "/" && <p className="text-xs text-admin-secondary">The homepage uses the root URL.</p>}
            {pageDetails.imported && pageDetails.route !== "/" && (
              <p className="text-xs text-admin-secondary">The new URL uses the original page from your site. cPanel and SFTP sites need the updated live publishing bridge.</p>
            )}
            {detailsError && <p role="alert" className="text-sm text-admin-danger">{detailsError}</p>}
            <div className="flex justify-end gap-3">
              <Button variant="secondary" disabled={savingDetails} onClick={() => setPageDetails(null)}>Cancel</Button>
              <Button type="submit" loading={savingDetails}>Save changes</Button>
            </div>
          </form>
        )}
      </Modal>

      <Modal isOpen={creatingCourse || Boolean(copyPage)} onClose={() => { if (!copying) closeCreation(); }} title={creatingCourse ? "New Course" : "Duplicate Page"} role="dialog" aria-modal="true" aria-label={creatingCourse ? "New Course" : "Duplicate Page"}>
        <form onSubmit={handleDuplicate} className="space-y-4">
          <p className="text-sm text-admin-secondary">
            {creatingCourse ? "Copy an existing course’s layout and content, then edit the copy." : `Copy “${copyPage?.title}” to a new editable draft.`}
          </p>
          {creatingCourse && (
            <label className="block space-y-2 text-sm">
              <span>Copy existing course</span>
              <select className="w-full rounded-lg border border-admin-border bg-admin-card p-2"
                value={courseTemplateRoute} onChange={(event) => setCourseTemplateRoute(event.target.value)} disabled={copying}>
                {Object.entries(MONKEY_TRIBE_COURSE_TEMPLATES).map(([route, name]) => <option key={route} value={route}>{name}</option>)}
              </select>
            </label>
          )}
          <Input label={creatingCourse ? "Course name" : "Page name"} value={copyTitle} onChange={event => {
            const title = event.target.value;
            if (creatingCourse && copySlug === normalizePageSlug(copyTitle)) setCopySlug(normalizePageSlug(title));
            setCopyTitle(title);
          }} required autoFocus disabled={copying} />
          <Input label="URL slug" aria-label="URL slug" value={copySlug} onChange={event => setCopySlug(event.target.value)} placeholder="new-page" required disabled={copying} />
          <p className="text-xs text-admin-secondary break-all">URL: {String(selectedWebsite.domain || '').replace(/\/$/, '')}/{normalizePageSlug(copySlug) === 'home' ? '' : normalizePageSlug(copySlug)}</p>
          {copyError && <p role="alert" className="text-sm text-admin-danger">{copyError}</p>}
          <div className="flex justify-end gap-3">
            <Button variant="secondary" disabled={copying} onClick={closeCreation}>Cancel</Button>
            <Button type="submit" loading={copying}>{creatingCourse ? "Create Course Draft" : "Create Copy"}</Button>
          </div>
        </form>
      </Modal>

      <ManualRouteImportModal
        isOpen={showManualSync}
        onClose={() => setShowManualSync(false)}
        onImport={importManual}
        loading={syncLoading}
      />
    </div>
  );
}

export default PagesListPage;
