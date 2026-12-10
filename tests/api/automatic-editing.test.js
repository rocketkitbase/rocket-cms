import { afterEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { installAutomaticEditing } from "../../api/automatic-editing.js";

let dom;
let activeBridge;
afterEach(() => { activeBridge?.destroy(); dom?.window.close(); activeBridge = undefined; dom = undefined; });
function setup(html, options = {}) {
  dom = new JSDOM(html, { url: "https://example.com/", runScripts: "outside-only", pretendToBeVisual: true });
  const bridge = dom.window.eval(`(${installAutomaticEditing.toString()})(${JSON.stringify(options)})`);
  activeBridge = bridge;
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return { bridge, window: dom.window, document: dom.window.document };
}
describe("automatic connected website editing", () => {
  it("fits an original slide on mobile until a dedicated mobile image is supplied", () => {
    const { bridge, document } = setup(
      '<section class="home-carousel"><div class="home-carousel__slides"><div class="home-carousel__slide is-active"><picture><img src="/desktop.webp"></picture></div></div><div class="home-carousel__dots"><button></button></div></section>'
    );
    const slide = document.querySelector(".home-carousel__slide");
    expect(slide.hasAttribute("data-rocket-mobile-fit")).toBe(true);
    expect(document.querySelector(".home-carousel").hasAttribute("data-rocket-managed-carousel")).toBe(false);
    bridge.applyRegions({ __rcms_auto__carousel_settings: { "original-0": { mobileImage: "/mobile.webp" } } });
    expect(slide.hasAttribute("data-rocket-mobile-fit")).toBe(false);
    expect(slide.querySelector("source").srcset).toBe("https://example.com/mobile.webp");
    bridge.applyRegions({});
    expect(slide.hasAttribute("data-rocket-mobile-fit")).toBe(true);
    expect(slide.querySelector("source")).toBeNull();
  });
  it("edits a course card label and inline icon independently", async () => {
    const { bridge, window, document } = setup(
      '<article class="course-card"><div class="course-card__icon"><svg viewBox="0 0 24 24"><path d="M0 0h12"/></svg></div><div class="course-card__label">PromptX</div><h3>AI Prompt Engineering</h3></article>',
      { editing: true, preview: true }
    );
    const label = document.querySelector(".course-card__label");
    const icon = document.querySelector("svg");
    const path = icon.querySelector("path");
    const labelId = label.getAttribute("data-rcms-region");
    const iconId = icon.getAttribute("data-rcms-region");
    const selection = new Promise((resolve) => {
      window.addEventListener("message", (event) => {
        if (event.data?.type === "rcms/v1/region-selected") resolve(event.data.payload);
      });
    });
    path.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(await selection).toMatchObject({ regionId: iconId, type: "image", inlineIcon: true });
    expect(label.getAttribute("data-rcms-type")).toBe("text");
    bridge.applyRegions({
      [labelId]: { text: "Tribe Signature" },
      [iconId]: { src: "/icons/tribe.png", inlineIcon: true }
    });
    expect(label.textContent).toBe("Tribe Signature");
    expect(document.querySelector("h3").textContent).toBe("AI Prompt Engineering");
    expect(icon.querySelector("image").getAttribute("href")).toBe("https://example.com/icons/tribe.png");
    expect(icon.hasAttribute("data-rocket-icon-replaced")).toBe(true);
    bridge.applyRegions({ [iconId]: { src: "", inlineIcon: true } });
    expect(icon.hasAttribute("data-rocket-icon-replaced")).toBe(false);
    expect(icon.querySelector("path")).toBe(path);
    expect(icon.querySelector("image")).toBeNull();
  });
  it.each(["grid", "block"])("moves a held item within a %s layout and reapplies saved order", async (display) => {
    const { bridge, window, document } = setup(
      `<main id="cards" style="display:${display}"><section class="card" style="display:block">Purple</section><article class="card" style="display:block"><h2>Green</h2></article></main>`,
      { preview: true, editing: true }
    );
    const [purple, green] = document.querySelectorAll(".card");
    [purple, green].forEach((card, index) => {
      card.getBoundingClientRect = () => ({ left: index * 100, right: (index + 1) * 100, top: 0, bottom: 80 });
    });
    const pointer = (target, type, x) => {
      const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 30 });
      Object.defineProperty(event, "pointerId", { value: 1 });
      target.dispatchEvent(event);
    };
    const orderChange = new Promise((resolve) => {
      window.addEventListener("message", (event) => {
        if (event.data?.type === "rcms/v1/item-order-change") resolve(event.data.payload);
      });
    });
    pointer(green.querySelector("h2"), "pointerdown", 150);
    await new Promise((resolve) => setTimeout(resolve, 380));
    pointer(green, "pointermove", 50);
    expect(green.style.getPropertyValue("--rocket-item-order")).toBe("0");
    expect(purple.style.getPropertyValue("--rocket-item-order")).toBe("1");
    pointer(green, "pointerup", 50);
    const order = await orderChange;
    bridge.applyRegions({});
    expect(green.hasAttribute("data-rocket-ordered-item")).toBe(false);
    bridge.applyRegions({ __rcms_auto__item_order: { cards: order } });
    expect(document.querySelector("main").getAttribute("data-rocket-order-flow")).toBe(display === "block" ? "column" : null);
    expect(green.style.getPropertyValue("--rocket-item-order")).toBe("0");
    expect(purple.style.getPropertyValue("--rocket-item-order")).toBe("1");
    expect(document.querySelector(".card")).toBe(purple);
  });
  it("picks an arbitrary wrapper, hides a nested header button and restores both", async () => {
    const { bridge, window, document } = setup(
      '<header><div class="actions"><button id="register">Register</button><a href="/courses">Courses</a></div></header>',
      { preview: true, editing: true }
    );
    const wrapper = document.querySelector(".actions");
    const button = document.querySelector("button");
    const post = (type, payload) => window.dispatchEvent(new window.MessageEvent("message", {
      source: window.parent, data: { rcms: true, version: "v1", type, payload }
    }));
    const picked = new Promise((resolve) => {
      window.addEventListener("message", (event) => {
        if (event.data?.type === "rcms/v1/visibility-targets") resolve(event.data.payload.visibilityTargets);
      });
    });
    post("rcms/v1/pick-visibility-target", { active: true });
    expect(button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false);
    const [buttonTarget, wrapperTarget] = await picked;
    const regionId = "__rcms_auto__visibility";
    const hidden = "data-rocket-element-hidden";
    post("rcms/v1/field-update", { regionId, value: { [buttonTarget.id]: { hidden: true } } });
    expect(button.hasAttribute(hidden)).toBe(true);
    expect(window.getComputedStyle(button).display).toBe("none");
    expect(wrapper.hasAttribute(hidden)).toBe(false);
    bridge.applyRegions({ [regionId]: { [wrapperTarget.id]: { hidden: true } } });
    expect(wrapper.hasAttribute(hidden)).toBe(true);
    expect(button.hasAttribute(hidden)).toBe(false);
    bridge.applyRegions({ [regionId]: { [wrapperTarget.id]: { hidden: false } } });
    expect(wrapper.hasAttribute(hidden)).toBe(false);
    expect(window.getComputedStyle(wrapper).display).toBe("block");
  });
  it("excludes a cleared slide and its dot and renders a positioned link on the remaining banner", () => {
    const { bridge, document } = setup('<section class="home-carousel"><div class="home-carousel__slides"><div class="home-carousel__slide is-active"><img src="/one.webp"></div><div class="home-carousel__slide"><img src="/two.webp"></div></div><div class="home-carousel__dots"><button></button><button></button></div></section>', { editing: true });
    const imageId = document.querySelector("img").getAttribute("data-rcms-region");
    bridge.applyRegions({
      [imageId]: { src: "" },
      __rcms_auto__carousel_settings: {
        "original-1": { button: { text: "View courses", url: "/courses", x: 30, y: 70 } }
      }
    });
    const slides = document.querySelectorAll(".home-carousel__slide");
    const dots = document.querySelectorAll(".home-carousel__dot, .home-carousel__dots button");
    expect(slides[0].hidden).toBe(true);
    expect(dots[0].hidden).toBe(true);
    expect(slides[1].getAttribute("aria-hidden")).toBe("false");
    const button = slides[1].querySelector("a");
    expect(button.textContent).toBe("View courses");
    expect(button.pathname).toBe("/courses");
    expect([button.style.left, button.style.top]).toEqual(["30%", "70%"]);
  });
  it("renders draft course links only in the dashboard preview", async () => {
    const html = '<div class="hero-section__tracks"><a href="/promptx">PromptX</a></div>';
    const message = {
      rcms: true, version: "v1", type: "rcms/v1/preview-course-links",
      payload: { courses: [{ pageId: "draft-id", path: "/testx", title: "testx", draft: true }] }
    };
    const live = setup(html);
    live.window.dispatchEvent(new live.window.MessageEvent("message", { source: live.window.parent, data: message }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(live.document.querySelector('a[href="/testx"]')).toBeNull();
    live.bridge.destroy();
    live.window.close();

    const preview = setup(html, { preview: true });
    preview.window.dispatchEvent(new preview.window.MessageEvent("message", { source: preview.window.parent, data: message }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const links = [...preview.document.querySelectorAll(".hero-section__tracks a")];
    expect(links.map((link) => link.textContent)).toEqual(["PromptX", "testx (Draft)"]);
  });
  it("inserts carousel images before and after an existing slide without changing its region ID", () => {
    const { bridge, document, window } = setup('<section class="home-carousel"><div class="home-carousel__slides"><div class="home-carousel__slide is-active"><img src="/one.webp"></div><div class="home-carousel__slide"><img src="/two.webp"></div></div><div class="home-carousel__dots"><button></button><button></button></div></section>', { editing: true });
    const original = document.querySelector("img");
    const regionId = original.getAttribute("data-rcms-region");
    bridge.applyRegions({ __rcms_auto__carousel_slides: [
      { id: "slide-before", anchor: "original-0", position: "before", src: "/before.webp" },
      { id: "slide-after", anchor: "original-0", position: "after", src: "/after.webp", alt: "New banner" }
    ] });
    const dots = [...document.querySelector(".home-carousel__dots").children]
      .sort((left, right) => Number(left.style.order) - Number(right.style.order));
    expect(dots.map((dot) => dot.getAttribute("data-rocket-dot"))).toEqual(["slide-before", "original-0", "slide-after", "original-1"]);
    expect(original.getAttribute("data-rcms-region")).toBe(regionId);
    dots[2].dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    const addedSlide = document.querySelector('.home-carousel__slide[data-rocket-slide="slide-after"]');
    expect(addedSlide.getAttribute("aria-hidden")).toBe("false");
    expect(addedSlide.querySelector("img").alt).toBe("New banner");
    expect(document.querySelector(".home-carousel__slide").getAttribute("aria-hidden")).toBe("true");
  });
  it("edits mixed footer text independently while preserving linked company names", () => {
    const { bridge, document } = setup('<footer><p>The education division of <a href="https://company.example">Creative Monkeys</a> — empowering professionals.</p><ul><li>A division of <a href="https://company.example"><strong>Creative Monkeys Ltd.</strong></a></li></ul></footer>');
    const text = document.querySelector("li > span");
    const id = text.getAttribute("data-rcms-region");
    const company = document.querySelector("li > a");
    const companyId = company.getAttribute("data-rcms-region");
    expect(document.querySelectorAll("p > span")).toHaveLength(2);
    bridge.applyRegions({ [id]: "Part of ", [companyId]: { text: "New company", url: "https://new.example" } });
    expect(document.querySelector("li").textContent).toBe("Part of New company");
    expect(company.querySelector("strong").textContent).toBe("New company");
    expect(company.getAttribute("href")).toBe("https://new.example");
    bridge.applyRegions({ [id]: "Part of " });
    expect(document.querySelectorAll("li > span")).toHaveLength(1);
    expect(text.getAttribute("data-rcms-region")).toBe(id);
  });
  it("keeps both deployable bridge copies identical", () => {
    expect(readFileSync(new URL("../../api/automatic-editing.js", import.meta.url), "utf8"))
      .toBe(readFileSync(new URL("../../apps/dashboard/api/automatic-editing.js", import.meta.url), "utf8"));
  });
  it("selects the bold footer company name as text inside its link", async () => {
    const { bridge, window, document } = setup('<footer><ul><li>A division of <a href="https://company.example"><strong>Creative Monkeys Advertising Pvt. Ltd.</strong></a></li></ul></footer>', { editing: true });
    const messages = [];
    window.addEventListener("message", (event) => messages.push(event.data));
    const strong = document.querySelector("strong");
    const id = strong.getAttribute("data-rcms-region");
    expect(strong.getAttribute("data-rcms-type")).toBe("text");
    strong.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(messages.find((message) => message.type === "rcms/v1/region-selected").payload)
      .toMatchObject({ regionId: id, type: "text", value: "Creative Monkeys Advertising Pvt. Ltd." });
    bridge.applyRegions({ [id]: "Updated company name" });
    expect(strong.textContent).toBe("Updated company name");
    expect(document.querySelector("a").getAttribute("href")).toBe("https://company.example");
  });
  it("selects ordinary content without an SDK and blocks navigation in edit mode", async () => {
    const { window, document } = setup('<main><h1>Hello <em>world</em></h1><a href="/courses">Courses</a></main>', { preview: true, editing: true });
    const messages = [];
    window.addEventListener("message", (event) => messages.push(event.data));
    const link = document.querySelector("a");
    const event = new window.MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(messages.some((message) => message.type === "rcms/v1/runtime-ready")).toBe(true);
    expect(messages.find((message) => message.type === "rcms/v1/region-selected").payload)
      .toMatchObject({ type: "button", value: { text: "Courses", url: "/courses" } });
  });
  it("reapplies persisted content after React replaces elements, retaining nested markup", async () => {
    const { bridge, document } = setup('<main><h1>Hello <em>world</em></h1><img src="/old.jpg"></main>');
    const id = document.querySelector("h1").getAttribute("data-rcms-region");
    bridge.applyRegions({ [id]: { text: "Updated", color: "red" } });
    expect(document.querySelector("h1").textContent).toBe("Updated");
    expect(document.querySelector("em")).not.toBeNull();
    document.querySelector("main").innerHTML = '<h1>React rendered again</h1>';
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(document.querySelector("h1").textContent).toBe("Updated");
  });
  it("preserves SDK fields and excludes form controls", () => {
    const { document } = setup('<div data-rcms-region="sdk.title"><h1>SDK</h1></div><form><label>Name</label><input value="Private"></form>');
    expect(document.querySelector("h1").hasAttribute("data-rcms-region")).toBe(false);
    expect(document.querySelector("label").hasAttribute("data-rcms-region")).toBe(false);
  });
  it("updates images and rejects executable link URLs", () => {
    const { bridge, document } = setup('<img src="/old.jpg" srcset="/old2.jpg 2x"><a href="/safe">Safe</a>');
    const img = document.querySelector("img");
    const link = document.querySelector("a");
    bridge.applyRegions({ [img.getAttribute("data-rcms-region")]: { src: "/new.jpg", alt: "New" }, [link.getAttribute("data-rcms-region")]: { url: "javascript:alert(1)" } });
    expect(img.getAttribute("src")).toBe("/new.jpg");
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(link.getAttribute("href")).toBe("/safe");
  });
});
