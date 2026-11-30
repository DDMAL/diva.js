import {expect,
        test} from "@playwright/test";
import type {Page, Route, TestInfo} from "@playwright/test";

const origin = "http://127.0.0.1:4173";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const manifest = (name: string, count: number) => ({
    "@context" : "http://iiif.io/api/presentation/3/context.json",
    id : `${origin}/api/${name}/manifest`,
    type : "Manifest",
    label : {en : [ name ]},
    items : Array.from({length : count}, (_value, offset) => {
        const index = offset + 1;
        return {
            id : `${origin}/api/${name}/canvas/${index}`,
            type : "Canvas",
            width : 1000,
            height : 2000,
            label : {en : [ `Folio ${index}` ]},
            items : [ {
                id : `${origin}/api/${name}/page/${index}`,
                type : "AnnotationPage",
                items : [ {
                    id : `${origin}/api/${name}/annotation/${index}`,
                    type : "Annotation",
                    motivation : "painting",
                    target : `${origin}/api/${name}/canvas/${index}`,
                    body : {
                        id : `${origin}/api/${name}/image/${index}/full/max/0/default.jpg`,
                        type : "Image",
                        service : {id : `${origin}/api/${name}/image/${index}`, type : "ImageService3"}
                    }
                } ]
            } ]
        };
    })
});

const installRoutes = async(page: Page): Promise<void> => {
    await page.route(`${origin}/api/first/manifest`, (route) => route.fulfill({json : manifest("first", 4)}));
    await page.route(`${origin}/api/second/manifest`, (route) => route.fulfill({json : manifest("second", 2)}));
    await page.route(`${origin}/api/failure/manifest`, (route) => route.fulfill({status : 500, body : "failed"}));
    await page.route(`${origin}/api/slow/manifest`, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await route.fulfill({json : manifest("slow", 1)});
    });
    await page.route(`${origin}/api/*/image/*/info.json`, (route: Route) => route.fulfill({json : {
        "@context" : "http://iiif.io/api/image/3/context.json",
        id : route.request().url().replace(/\/info\.json$/, ""),
        type : "ImageService3",
        protocol : "http://iiif.io/api/image",
        profile : "level0",
        width : 1000,
        height : 2000,
        tiles : [ {width : 256, scaleFactors : [ 1, 2, 4, 8 ]} ]
    }}));
    await page.route(`${origin}/api/*/image/*/**`, async (route) => {
        if (route.request().url().endsWith("/info.json"))
        {
            await route.fallback();
            return;
        }
        await route.fulfill({contentType : "image/png", body : png});
    });
};

const openHarness = async(page: Page, testInfo: TestInfo): Promise<void> => {
    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/first/manifest`)}&osd=${osd}`);
    await page.evaluate(() => (window as any).diva.ready);
};

test.beforeEach(async ({page}, testInfo) => {
    await installRoutes(page);
    await openHarness(page, testInfo);
});

test("loads the production IIFE and exposes the ESM entry points", async ({page}, testInfo) => {
    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/first/manifest`)}&osd=${osd}&bundle=production`);
    await page.evaluate(() => (window as any).diva.ready);

    const iife = await page.evaluate(() => ({
        constructor : typeof (window as any).Diva,
        ready : (window as any).diva.getState().ready
    }));
    expect(iife).toEqual({constructor : "function", ready : true});

    await page.goto("/");
    const esm = await page.evaluate(async () => {
        const module = await import("/build/diva.esm.js");
        return {
            named : typeof module.Diva,
            defaultExport : typeof module.default,
            sameExport : module.Diva === module.default
        };
    });
    expect(esm).toEqual({named : "function", defaultExport : "function", sameExport : true});
});

test("exposes immutable IIIF page metadata and state", async ({page}) => {
    const result = await page.evaluate(() => {
        const diva = (window as any).diva;
        const pages = diva.getPages();
        pages[0].label = "mutated";
        pages[0].images[0].label = "mutated";
        return {
            first : diva.getPages()[0],
            state : diva.getState()
        };
    });

    expect(result.first).toMatchObject({
        index : 0,
        canvasId : `${origin}/api/first/canvas/1`,
        label : "Folio 1",
        width : 1000,
        height : 2000,
        primaryImage : {id : `${origin}/api/first/image/1/info.json`, isPrimary : true}
    });
    expect(result.state).toMatchObject({ready : true, pageCount : 4, resourceUrl : `${origin}/api/first/manifest`});
});

test("returns the IIIF Image API region for an API-supplied rectangle annotation", async ({page}) => {
    const result = await page.evaluate((canvasId) => {
        const diva = (window as any).diva;
        diva.setAnnotation({
            id : "api-region",
            type : "Annotation",
            body : {type : "TextualBody", value : "Region"},
            target : {
                type : "SpecificResource",
                source : canvasId,
                selector : {type : "FragmentSelector", value : "xywh=10.2,20.8,30.1,40.1"}
            }
        });
        return diva.getImageRegionForAnnotation("api-region");
    }, `${origin}/api/first/canvas/1`);

    expect(result).toBe(`${origin}/api/first/image/1/10,20,31,41/!320,320/0/default.jpg`);
});

test("returns null when an annotation has no IIIF Image API region", async ({page}) => {
    const result = await page.evaluate(() => (window as any).diva.getImageRegionForAnnotation("missing"));
    expect(result).toBeNull();
});

for (const direction of [ "left-to-right", "right-to-left" ])
{
    test(`keeps annotations aligned after layout changes (${direction})`, async ({page}, testInfo) => {
        const name = "annotation-layout";
        const annotatedManifest = {
            ...manifest(name, 4),
            viewingDirection : direction,
            items : manifest(name, 4).items.map((canvas, index) => ({
                ...canvas,
                annotations : [ {
                    id : `${canvas.id}/annotations`,
                    type : "AnnotationPage",
                    items : [ {
                        id : `manifest-rect-${index}`,
                        type : "Annotation",
                        motivation : "commenting",
                        body : {type : "TextualBody", format : "text/html", value : "<p>Rectangle</p>"},
                        target : `${canvas.id}#xywh=100,200,300,400`
                    } ]
                } ]
            }))
        };
        await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : annotatedManifest}));
        const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
        await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/${name}/manifest`)}&osd=${osd}&bundle=production`);
        await page.evaluate(async (objectData) => {
            (window as any).diva.destroy();
            const diva = new (window as any).Diva("diva-wrapper", {objectData, enableAnnotations : true, showSidebar : false});
            (window as any).diva = diva;
            await diva.ready;
            diva.setAnnotations(diva.getPages().map((canvas: any, index: number) => ({
                id : `api-svg-${index}`,
                type : "Annotation",
                body : {type : "TextualBody", value : "SVG"},
                target : {
                    type : "SpecificResource",
                    source : canvas.canvasId,
                    selector : {
                        type : "SvgSelector",
                        value : '<svg xmlns="http://www.w3.org/2000/svg"><polygon points="100,200 400,200 400,600 100,600"/></svg>'
                    }
                }
            })));
            await diva.setLayoutMode("spread");
        }, `${origin}/api/${name}/manifest`);

        const expectAligned = async (): Promise<void> => {
            // Compare rendered selector bounds to image coordinates converted
            // through OSD, so stale overlay positions cannot pass this check.
            await expect.poll(() => page.evaluate(() => {
                const element = document.getElementById("main-viewer") as any;
                const viewport = element.viewer.viewport;
                const container = element.viewer.container.getBoundingClientRect();
                let maxError = 0;
                for (const index of [ 0, 1 ])
                {
                    const item = element.loadedItems.get(index);
                    if (!item)
                    {
                        return Infinity;
                    }
                    const topLeft = viewport.pixelFromPoint(item.imageToViewportCoordinates(100, 200), true);
                    const bottomRight = viewport.pixelFromPoint(item.imageToViewportCoordinates(400, 600), true);
                    for (const id of [ `manifest-rect-${index}`, `api-svg-${index}` ])
                    {
                        const shape = element.querySelector(`g[data-annotation-id="${id}"] > :first-child`);
                        if (!shape)
                        {
                            return Infinity;
                        }
                        const bounds = shape.getBoundingClientRect();
                        maxError = Math.max(maxError,
                            Math.abs(bounds.left - container.left - topLeft.x),
                            Math.abs(bounds.top - container.top - topLeft.y),
                            Math.abs(bounds.right - container.left - bottomRight.x),
                            Math.abs(bounds.bottom - container.top - bottomRight.y));
                    }
                }
                return maxError;
            })).toBeLessThan(2);
            for (const index of [ 0, 1 ])
            {
                await expect(page.locator(`g[data-annotation-id="manifest-rect-${index}"]`)).toHaveCount(1);
                await expect(page.locator(`g[data-annotation-id="api-svg-${index}"]`)).toHaveCount(1);
            }
        };

        await expectAligned();
        await page.evaluate(() => (window as any).diva.selectAnnotation("api-svg-0"));
        await page.evaluate(() => {
            const viewer = document.getElementById("main-viewer") as any;
            const overlays = [0, 1].map((index) => viewer.annotationOverlayElements.get(index) as HTMLElement);
            const state = {
                overlays,
                nodes : overlays.map((overlay) => Array.from(overlay.querySelectorAll("*"))),
                panel : viewer.querySelector(".diva-annotation-panel-content"),
                builds : 0,
                original : viewer.buildAnnotationOverlayContent
            };
            (window as any).__annotationReuse = state;
            viewer.buildAnnotationOverlayContent = function(element: HTMLElement, ...args: any[]) {
                if (overlays.includes(element)) state.builds += 1;
                return state.original.call(this, element, ...args);
            };
            (viewer.querySelector('g[data-annotation-id="api-svg-0"]') as SVGGElement).focus();
        });
        const expectReused = async (interaction = true): Promise<void> => {
            expect(await page.evaluate(() => {
                const viewer = document.getElementById("main-viewer") as any;
                const state = (window as any).__annotationReuse;
                return {
                    builds : state.builds,
                    nodes : state.overlays.every((overlay: HTMLElement, index: number) => {
                        const current = Array.from(overlay.querySelectorAll("*"));
                        return overlay === viewer.annotationOverlayElements.get(index) && overlay.isConnected
                            && current.length === state.nodes[index].length
                            && current.every((node, offset) => node === state.nodes[index][offset]);
                    }),
                    panel : state.panel === viewer.querySelector(".diva-annotation-panel-content"),
                    focus : document.activeElement === viewer.querySelector('g[data-annotation-id="api-svg-0"]')
                };
            })).toEqual({builds : 0, nodes : true, panel : interaction, focus : interaction});
        };
        for (const mode of [ "single", "spread-shift", "spread", "single", "spread" ])
        {
            await page.evaluate((mode) => (window as any).diva.setLayoutMode(mode), mode);
            await expectAligned();
            await expectReused();
            await expect(page.locator('g[data-annotation-id="api-svg-0"]')).toHaveClass(/is-selected/);
            const regions = await page.evaluate(() => [
                (window as any).diva.getImageRegionForAnnotation("manifest-rect-0"),
                (window as any).diva.getImageRegionForAnnotation("api-svg-0")
            ]);
            expect(regions[0]).toBe(`${origin}/api/${name}/image/1/100,200,300,400/!320,320/0/default.jpg`);
            expect(regions[1]).toMatch(new RegExp(`/api/${name}/image/1/\\d+,\\d+,\\d+,\\d+/!320,320/0/default\\.jpg$`));
            // SVG extracts round rendered bounds outward to whole image pixels.
            const [ x, y, width, height ] = new URL(regions[1]).pathname.split("/").slice(-4)[0].split(",").map(Number);
            expect(x).toBeGreaterThanOrEqual(99);
            expect(x).toBeLessThanOrEqual(100);
            expect(y).toBeGreaterThanOrEqual(199);
            expect(y).toBeLessThanOrEqual(200);
            expect(x + width).toBeGreaterThanOrEqual(400);
            expect(x + width).toBeLessThanOrEqual(401);
            expect(y + height).toBeGreaterThanOrEqual(600);
            expect(y + height).toBeLessThanOrEqual(601);
        }
        await page.locator('g[data-annotation-id="api-svg-0"]').evaluate((group) => {
            const bounds = group.getBoundingClientRect();
            group.dispatchEvent(new MouseEvent("mouseenter", {clientX : bounds.left + bounds.width / 2,
                clientY : bounds.top + bounds.height / 2}));
        });
        const tooltip = page.locator('.diva-annotation-overlay:has(g[data-annotation-id="api-svg-0"]) .diva-annotation-tooltip');
        await expect(tooltip).toBeVisible();
        await expect(tooltip).toHaveText("SVG");
        await page.locator('g[data-annotation-id="api-svg-0"]').dispatchEvent("mouseleave");
        await expect(tooltip).toBeHidden();
        await page.evaluate((direction) => {
            const viewer = document.getElementById("main-viewer") as any;
            viewer.setAnnotationsVisible(false);
            viewer.setViewingDirection(direction === "left-to-right" ? "rtl" : "ltr");
        }, direction);
        await expectAligned();
        await expectReused(false);
        await expect(page.locator('.diva-annotation-overlay:not(.is-hidden)')).toHaveCount(0);
        await page.evaluate(() => (document.getElementById("main-viewer") as any).setAnnotationsVisible(true));
        await expectAligned();
        await expectReused(false);
        await page.locator('g[data-annotation-id="api-svg-0"]').evaluate((group) => {
            group.dispatchEvent(new KeyboardEvent("keydown", {key : "Enter", bubbles : true}));
        });
        await expect(page.locator(".diva-annotation-panel")).toBeVisible();
        await expect(page.locator(".diva-annotation-panel-content")).toContainText("SVG");
        // The same retained group must also remain usable by the OSD pointer
        // hit-test path after repeated layout and direction changes.
        await page.getByRole("button", {name : "Close annotation details"}).click();
        const target = await page.locator('g[data-annotation-id="api-svg-0"]').boundingBox();
        expect(target).not.toBeNull();
        await page.mouse.click(target!.x + target!.width / 2, target!.y + target!.height / 2);
        await expect(page.locator(".diva-annotation-panel")).toBeVisible();
        await page.evaluate(() => {
            const viewer = document.getElementById("main-viewer") as any;
            viewer.buildAnnotationOverlayContent = (window as any).__annotationReuse.original;
        });
    });
}

test("recreates scrollbar references after its viewer element is reattached", async ({page}) => {
    const attached = await page.evaluate(() => {
        const viewer = document.querySelector("osd-viewer") as HTMLElement & {scrollbarTrack?: HTMLElement|null};
        const parent = viewer.parentElement!;
        viewer.remove();
        parent.appendChild(viewer);
        return Boolean(viewer.scrollbarTrack);
    });

    expect(attached).toBe(true);
});

test("labels modal close buttons", async ({page}) => {
    for (const opener of [ "Manifest Info", "Page View" ])
    {
        await page.getByRole("button", {name : opener, exact : true}).click();
        const closeButton = page.getByRole("button", {name : "Close", exact : true});
        await expect(closeButton).toBeVisible();
        await expect(closeButton.locator("..")).toHaveAttribute("data-tooltip", "Close");
        await closeButton.click();
        await expect(closeButton).toBeHidden();
    }
});

test("finds pages by exact Canvas ID and complete case-insensitive label", async ({page}) => {
    const name = "duplicate-labels";
    const duplicateManifest = manifest(name, 3);
    duplicateManifest.items[0].label = {en : [ "Same Label" ]};
    duplicateManifest.items[1].label = {en : [ "Same Label" ]};
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : duplicateManifest}));
    await page.evaluate((url) => (window as any).diva.setResource(url), `${origin}/api/${name}/manifest`);

    const result = await page.evaluate(async ({canvasId}) => {
        const diva = (window as any).diva;
        const byCanvas = diva.findPage({by : "canvasId", value : canvasId});
        const byLabel = diva.findPage({by : "label", value : "sAmE lAbEl"});
        byLabel.label = "mutated";
        const defensive = diva.findPage({by : "label", value : "Same Label"});
        const substring = diva.findPage({by : "label", value : "Same"});
        const whitespace = diva.findPage({by : "label", value : " Same Label "});
        const moved = await diva.goToPage({by : "canvasId", value : canvasId});
        const beforeMissing = diva.getState().currentPageIndex;
        const missing = await diva.goToPage({by : "label", value : "Missing"});
        let findError = "";
        let goError = "";
        try
        {
            diva.findPage({by : "unknown", value : "x"});
        }
        catch (error)
        {
            findError = (error as Error).name;
        }
        try
        {
            await diva.goToPage({by : "label", value : 4});
        }
        catch (error)
        {
            goError = (error as Error).name;
        }
        return {
            byCanvas,
            byLabelIndex : byLabel.index,
            defensiveLabel : defensive.label,
            substring,
            whitespace,
            moved,
            missing,
            beforeMissing,
            afterMissing : diva.getState().currentPageIndex,
            findError,
            goError
        };
    }, {canvasId : `${origin}/api/${name}/canvas/3`});

    expect(result).toMatchObject({
        byCanvas : {index : 2, canvasId : `${origin}/api/${name}/canvas/3`},
        byLabelIndex : 0,
        defensiveLabel : "Same Label",
        substring : undefined,
        whitespace : undefined,
        moved : true,
        missing : false,
        beforeMissing : 2,
        afterMissing : 2,
        findError : "TypeError",
        goError : "TypeError"
    });
});

test("rebuilds page lookup indexes after resource replacement", async ({page}) => {
    const result = await page.evaluate(async ({firstCanvas, second}) => {
        const diva = (window as any).diva;
        const before = diva.findPage({by : "canvasId", value : firstCanvas})?.index;
        await diva.setResource(second);
        return {
            before,
            stale : diva.findPage({by : "canvasId", value : firstCanvas}),
            current : diva.findPage({by : "label", value : "folio 2"})?.canvasId
        };
    }, {firstCanvas : `${origin}/api/first/canvas/4`, second : `${origin}/api/second/manifest`});

    expect(result).toEqual({before : 3, stale : undefined, current : `${origin}/api/second/canvas/2`});
});

test("opens numeric, Canvas-ID, and label initial targets", async ({page}) => {
    const objectData = `${origin}/api/first/manifest`;
    const targets = [
        2,
        {by : "canvasId", value : `${origin}/api/first/canvas/4`},
        {by : "label", value : "fOlIo 2"}
    ];
    const indexes: number[] = [];
    for (const [offset, initialPage] of targets.entries())
    {
        indexes.push(await page.evaluate(async ({objectData, initialPage, offset}) => {
            const root = document.createElement("div");
            root.id = `initial-target-${offset}`;
            root.style.cssText = "width:800px;height:600px";
            document.body.appendChild(root);
            const diva = new (window as any).Diva(root.id, {objectData, initialPage});
            await diva.ready;
            return diva.getState().currentPageIndex;
        }, {objectData, initialPage, offset}));
    }
    expect(indexes).toEqual([ 2, 3, 1 ]);
});

test("falls back to page zero for invalid and unmatched initial targets", async ({page}) => {
    const objectData = `${origin}/api/first/manifest`;
    const targets = [ 99, {by : "label", value : "missing"}, {by : "bad", value : "x"} ];
    const indexes: number[] = [];
    for (const [offset, initialPage] of targets.entries())
    {
        indexes.push(await page.evaluate(async ({objectData, initialPage, offset}) => {
            const root = document.createElement("div");
            root.id = `fallback-target-${offset}`;
            root.style.cssText = "width:800px;height:600px";
            document.body.appendChild(root);
            const diva = new (window as any).Diva(root.id, {objectData, initialPage});
            await diva.ready;
            return diva.getState().currentPageIndex;
        }, {objectData, initialPage, offset}));
    }
    expect(indexes).toEqual([ 0, 0, 0 ]);
});

test("loads a distant initial target without requesting page zero", async ({page}) => {
    const name = "distant";
    const infoRequests: string[] = [];
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : manifest(name, 24)}));
    page.on("request", (request) => {
        if (request.url().includes(`/api/${name}/image/`) && request.url().endsWith("/info.json"))
        {
            infoRequests.push(request.url());
        }
    });

    const state = await page.evaluate(async ({objectData, initialPage}) => {
        const diva = new (window as any).Diva("diva-wrapper", {objectData, initialPage});
        (window as any).diva = diva;
        await diva.ready;
        return diva.getState();
    }, {objectData : `${origin}/api/${name}/manifest`, initialPage : 18});

    expect(state.currentPageIndex).toBe(18);
    expect(infoRequests).toContain(`${origin}/api/${name}/image/19/info.json`);
    expect(infoRequests).not.toContain(`${origin}/api/${name}/image/1/info.json`);
});

test("positions a distant initial image with final page geometry", async ({page}) => {
    const name = "varied-geometry";
    const targetIndex = 19;
    const variedManifest = manifest(name, 24);
    (variedManifest as any).behavior = [ "paged" ];
    variedManifest.items.forEach((canvas, index) => {
        canvas.width = index % 2 === 0 ? 900 : 1300;
        canvas.height = 1600 + (index * 17);
        const body = canvas.items[0].items[0].body as any;
        body.id = `${origin}/api/${name}/static/${index + 1}.png`;
        delete body.service;
    });
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : variedManifest}));
    await page.route(`${origin}/api/${name}/static/*`, (route) => route.fulfill({contentType : "image/png", body : png}));

    const result = await page.evaluate(async ({objectData, initialPage}) => {
        const diva = new (window as any).Diva("diva-wrapper", {objectData, initialPage});
        (window as any).diva = diva;
        await diva.ready;
        const viewer = document.getElementById("main-viewer") as any;
        const itemBounds = viewer.loadedItems.get(initialPage).getBounds();
        return {
            currentPageIndex : diva.getState().currentPageIndex,
            itemX : itemBounds.x,
            itemY : itemBounds.y,
            itemHeight : itemBounds.height,
            expectedX : viewer.pageXOffsets[initialPage],
            expectedY : viewer.pageOffsets[initialPage],
            expectedHeight : viewer.pageHeights[initialPage]
        };
    }, {objectData : `${origin}/api/${name}/manifest`, initialPage : targetIndex});

    expect(result.currentPageIndex).toBe(targetIndex);
    expect(result.itemX).toBeCloseTo(result.expectedX, 6);
    expect(result.itemY).toBeCloseTo(result.expectedY, 6);
    expect(result.itemHeight).toBeCloseTo(result.expectedHeight, 6);
});

for (const loadMethod of [ "initial resource", "setResource" ])
{
    test(`hides the manifest sidebar when opening a collection via ${loadMethod}`, async ({page}) => {
        const collectionUrl = `${origin}/api/collection`;
        const manifestUrl = `${origin}/api/first/manifest`;
        await page.route(collectionUrl, (route) => route.fulfill({json : {
            "@context" : "http://iiif.io/api/presentation/3/context.json",
            id : collectionUrl,
            type : "Collection",
            label : {en : [ "Test Collection" ]},
            items : [ {id : manifestUrl, type : "Manifest", label : {en : [ "First Manifest" ]}} ]
        }}));

        const sidebar = page.locator(".diva-sidebar-panel");
        const resizer = page.locator(".diva-sidebar-resizer");
        if (loadMethod === "initial resource")
        {
            await page.evaluate(async (objectData) => {
                (window as any).diva = new (window as any).Diva("diva-wrapper", {objectData, showSidebar : true});
                await (window as any).diva.ready;
            }, collectionUrl);
        }
        else
        {
            await page.getByRole("button", {name : "Show Sidebar"}).evaluate((button: HTMLButtonElement) => button.click());
            await expect(sidebar).toBeVisible();
            await page.evaluate((url) => (window as any).diva.setResource(url), collectionUrl);
        }

        const collectionPanel = page.locator(".diva-collection-panel");
        await expect(collectionPanel).toBeVisible();
        await expect(sidebar).toBeHidden();
        await expect(resizer).toBeHidden();

        await collectionPanel.getByRole("button", {name : "First Manifest"}).click();
        await expect(sidebar.getByRole("button", {name : "Thumbnails"})).toBeVisible();
        await expect(resizer).toBeVisible();
    });
}

test("filters the collection tree by a case-insensitive label substring", async ({page}) => {
    const collectionUrl = `${origin}/api/collection-filter`;
    await page.route(collectionUrl, (route) => route.fulfill({json : {
        "@context" : "http://iiif.io/api/presentation/3/context.json",
        id : collectionUrl,
        type : "Collection",
        label : {en : [ "Test Collection" ]},
        items : [
            {id : `${origin}/api/first/manifest`, type : "Manifest", label : {en : [ "Foo ABC Bar" ]}},
            {id : `${origin}/api/second/manifest`, type : "Manifest", label : {en : [ "Unrelated Manifest" ]}},
            {
                id : `${collectionUrl}/nested`,
                type : "Collection",
                label : {en : [ "Nested Collection" ]},
                items : [
                    {id : `${origin}/api/nested/manifest`, type : "Manifest", label : {en : [ "Other ABC Item" ]}},
                    {id : `${origin}/api/hidden/manifest`, type : "Manifest", label : {en : [ "Hidden Item" ]}}
                ]
            }
        ]
    }}));
    await page.evaluate((url) => (window as any).diva.setResource(url), collectionUrl);

    const panel = page.locator(".diva-collection-panel");
    const filter = panel.getByRole("searchbox", {name : "Filter collection"});
    const directMatch = panel.getByRole("button", {name : "Foo ABC Bar"});
    const unrelated = panel.getByRole("button", {name : "Unrelated Manifest"});
    const nested = panel.getByRole("button", {name : /Nested Collection/});
    const nestedMatch = panel.getByRole("button", {name : "Other ABC Item"});
    const nestedSibling = panel.getByRole("button", {name : "Hidden Item"});

    await filter.fill(" abc ");
    await expect(directMatch).toBeVisible();
    await expect(unrelated).toBeHidden();
    await nested.click();
    await expect(nestedMatch).toBeVisible();
    await expect(nestedSibling).toBeHidden();

    await filter.fill("nested");
    await expect(directMatch).toBeHidden();
    await expect(nestedSibling).toBeVisible();

    await filter.fill("no matches");
    await expect(panel.getByRole("status")).toHaveText("No matching items.");

    await filter.clear();
    await expect(directMatch).toBeVisible();
    await expect(unrelated).toBeVisible();
    await expect(nestedSibling).toBeVisible();
});

test("configures the initial sidebar width and retains the default", async ({page}) => {
    const sidebar = page.locator(".diva-sidebar-panel");
    await page.getByRole("button", {name : "Show Sidebar"}).evaluate((button: HTMLButtonElement) => button.click());
    await expect(sidebar).toHaveCSS("width", "320px");

    await page.evaluate(async (objectData) => {
        (window as any).diva = new (window as any).Diva("diva-wrapper", {objectData, sidebarWidth : 411.6, showSidebar : false});
        await (window as any).diva.ready;
    }, `${origin}/api/first/manifest`);
    await page.getByRole("button", {name : "Show Sidebar"}).evaluate((button: HTMLButtonElement) => button.click());
    await expect(sidebar).toHaveCSS("width", "412px");
});

test("uses the same width breakpoint for sidebar state and CSS layout", async ({page}) => {
    const sidebar = page.locator(".diva-sidebar-panel");

    await page.setViewportSize({width : 800, height : 650});
    await page.getByRole("button", {name : "Show Sidebar"}).click();
    await expect(sidebar).not.toHaveClass(/is-overlay/);
    await expect(sidebar).toHaveCSS("width", "320px");

    await page.setViewportSize({width : 720, height : 800});
    await expect(sidebar).toHaveClass(/is-mobile-hidden/);
    await page.getByRole("button", {name : "Show Sidebar"}).click();
    await expect(sidebar).toHaveClass(/is-overlay/);
    await expect(page.locator(".diva-sidebar-resizer")).toBeHidden();
});

test("loads anonymous thumbnails without CORS", async ({page}) => {
    const thumbnailUrl = "https://thumbnail.example.test/manifest-thumbnail.jpg";
    const fallbackUrl = `${origin}/api/first/image/1/full/180,/0/default.jpg`;

    await page.route(thumbnailUrl, (route) => route.fulfill({
        contentType : "image/png",
        body : png
    }));

    await page.evaluate(({thumbnailUrl, fallbackUrl}) => {
        const thumbnail = document.createElement("diva-lazy-image");
        thumbnail.dataset.src = thumbnailUrl;
        thumbnail.dataset.fallbackSrc = fallbackUrl;
        thumbnail.dataset.crossorigin = "anonymous";
        document.body.appendChild(thumbnail);
    }, {thumbnailUrl, fallbackUrl});

    const thumbnail = page.locator("diva-lazy-image").last().locator("img");
    await expect(thumbnail).toHaveAttribute("src", thumbnailUrl);
    await expect(thumbnail).not.toHaveAttribute("crossorigin");
});

test("supports opt-in non-CORS loading for static images", async ({page}, testInfo) => {
    testInfo.project.name === "osd-5.0.1" && test.skip(true, "OpenSeadragon 5 sends an Origin header for cross-origin static images even when non-CORS loading is requested (upstream limitation).");

    const name = "static-cors";
    const imageUrl = "http://localhost:4173/testing/local/page1-full.png";
    const staticManifest = manifest(name, 1);
    const body = staticManifest.items[0].items[0].items[0].body as any;
    body.id = imageUrl;
    delete body.service;
    const requests: Array<{origin?: string}> = [];

    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : staticManifest}));
    page.on("request", (request) => {
        if (request.url() === imageUrl)
        {
            requests.push({origin : request.headers().origin});
        }
    });

    const open = async(policy: "required"|"fallback"|"none") => {
        requests.length = 0;
        const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
        await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/${name}/manifest`)}&osd=${osd}&staticImageCorsPolicy=${policy}`);
    };

    await open("required");
    await expect(page.locator(".diva-image-unavailable")).toHaveCount(1);

    await open("fallback");
    await expect.poll(() => page.evaluate(() => (document.getElementById("main-viewer") as any).loadedIndexes.has(0))).toBe(true);
    await expect.poll(() => page.evaluate(() => (document.getElementById("main-viewer") as any).viewer.drawer.getType())).toBe("canvas");
    const fallbackRequests = requests.slice();
    expect(fallbackRequests.some((request) => request.origin === origin)).toBe(true);
    expect(fallbackRequests.some((request) => request.origin === undefined)).toBe(true);
    expect(fallbackRequests.length).toBeLessThan(10);
    await page.waitForTimeout(500);
    expect(requests.length).toBe(fallbackRequests.length);

    await page.getByRole("button", {name : "Page View"}).click();
    await expect(page.locator(".diva-filter-access-warning")).toBeVisible();
    await expect(page.getByRole("button", {name : "Save view"})).toBeDisabled();

    await open("none");
    await expect.poll(() => page.evaluate(() => (document.getElementById("main-viewer") as any).loadedIndexes.has(0))).toBe(true);
    expect(requests.every((request) => request.origin === undefined)).toBe(true);
});

test("uses the IIIF thumbnail when an anonymous manifest thumbnail fails", async ({page}) => {
    const thumbnailUrl = "https://thumbnail.example.test/unavailable-thumbnail.jpg";
    const fallbackUrl = `${origin}/api/first/image/1/full/180,/0/default.jpg`;

    await page.route(thumbnailUrl, (route) => route.fulfill({
        contentType : "image/png",
        body : png
    }));

    await page.evaluate(({thumbnailUrl, fallbackUrl}) => {
        const thumbnail = document.createElement("diva-lazy-image");
        thumbnail.dataset.src = thumbnailUrl;
        thumbnail.dataset.fallbackSrc = fallbackUrl;
        thumbnail.dataset.crossorigin = "anonymous";
        document.body.appendChild(thumbnail);
    }, {thumbnailUrl, fallbackUrl});

    const thumbnail = page.locator("diva-lazy-image").last().locator("img");
    await thumbnail.evaluate((image) => image.dispatchEvent(new Event("error")));
    await expect(thumbnail).toHaveAttribute("src", fallbackUrl);
    await expect(thumbnail).not.toHaveAttribute("crossorigin");
});

test("does not downgrade credentialed thumbnails to a no-CORS request", async ({page}) => {
    const thumbnailUrl = "https://thumbnail.example.test/protected-thumbnail.jpg";
    let thumbnailRequests = 0;

    await page.route(thumbnailUrl, (route) => {
        thumbnailRequests += 1;
        return route.fulfill({status : 404});
    });

    await page.evaluate((thumbnailUrl) => {
        const thumbnail = document.createElement("diva-lazy-image");
        thumbnail.dataset.src = thumbnailUrl;
        thumbnail.dataset.crossorigin = "use-credentials";
        document.body.appendChild(thumbnail);
    }, thumbnailUrl);

    await expect.poll(() => thumbnailRequests).toBe(1);
    await expect(page.locator("diva-lazy-image").last().locator(".diva-thumbs-image--unavailable")).toBeVisible();
});

test("defaults to thumbnails and selects the configured contents panel", async ({page}) => {
    const name = "sidebar-panels";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 2),
        metadata : [ {
            label : {en : [ "Creator" ]},
            value : {en : [ "Test Creator" ]}
        } ],
        structures : [ {
            id : `${origin}/api/${name}/range/a`,
            type : "Range",
            label : {en : [ "Section A" ]},
            items : [ {id : `${origin}/api/${name}/canvas/1`, type : "Canvas"} ]
        } ]
    }}));

    await page.getByRole("button", {name : "Show Sidebar"}).evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.getByRole("button", {name : "Thumbnails", exact : true})).toHaveClass(/is-active/);
    await page.evaluate(({objectData, sidebarPanel}) => {
        (window as any).diva = new (window as any).Diva("diva-wrapper", {objectData, sidebarPanel});
    }, {objectData : `${origin}/api/${name}/manifest`, sidebarPanel : "contents"});
    await expect(page.getByRole("button", {name : "Contents", exact : true})).toHaveClass(/is-active/);
});

test("selects the configured metadata panel", async ({page}) => {
    const name = "sidebar-metadata";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 1),
        metadata : [ {
            label : {en : [ "Creator" ]},
            value : {en : [ "Test Creator" ]}
        } ]
    }}));

    await page.evaluate(({objectData, sidebarPanel}) => {
        (window as any).diva = new (window as any).Diva("diva-wrapper", {objectData, sidebarPanel});
    }, {objectData : `${origin}/api/${name}/manifest`, sidebarPanel : "metadata"});
    await expect(page.getByRole("button", {name : "Metadata", exact : true})).toHaveClass(/is-active/);
});

test("falls back to thumbnails when the configured panel is unavailable", async ({page}) => {
    await page.evaluate(({objectData, sidebarPanel}) => {
        (window as any).diva = new (window as any).Diva("diva-wrapper", {objectData, sidebarPanel});
    }, {objectData : `${origin}/api/first/manifest`, sidebarPanel : "contents"});
    await expect(page.getByRole("button", {name : "Thumbnails", exact : true})).toHaveClass(/is-active/);
});

test("navigates by openings and frames an image region", async ({page}) => {
    await page.evaluate(async () => {
        const diva = (window as any).diva;
        await diva.setLayoutMode("spread");
        await diva.next();
    });
    await expect.poll(() => page.evaluate(() => (window as any).diva.getState().currentPageIndex)).toBe(2);

    const visible = await page.evaluate(() => (window as any).diva.getVisiblePages().map((page: any) => page.index));
    expect(visible).toEqual([ 2, 3 ]);

    await page.evaluate(() => (window as any).diva.zoomToRegion(2, {x : 100, y : 200, width : 300, height : 400}, {padding : 0.1, immediately : true}));
    await expect.poll(() => page.evaluate(() => (window as any).diva.getState().zoom)).not.toBeNull();
});

test.describe("region framing", () => {
    test.use({viewport : {width : 600, height : 760}});

    for (const immediately of [ true, false ])
    {
        for (const y of [ 200, 1600, 3000 ])
        {
            test(`centers the first region fit at y=${y} (immediately=${immediately})`, async ({page}) => {
                const resource = manifest("region-fit", 1);
                const canvas = resource.items[0];
                canvas.width = 800;
                canvas.height = 4000;
                // A single static image keeps the test independent of IIIF tile loading.
                Object.assign(canvas.items[0].items[0], {body : {
                    id : `${origin}/region-fit.svg`, type : "Image", format : "image/svg+xml",
                    width : 800, height : 4000
                }});
                await page.route(`${origin}/api/region-fit/manifest`, (route) => route.fulfill({json : resource}));
                await page.route(`${origin}/region-fit.svg`, (route) => route.fulfill({
                    contentType : "image/svg+xml",
                    body : '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="4000"><rect width="800" height="4000" fill="white"/></svg>'
                }));
                await page.evaluate(async ({url, canvasId, y}) => {
                    const diva = (window as any).diva;
                    await diva.setResource(url);
                    diva.setAnnotations([ {
                        id : "region-target", type : "Annotation",
                        body : {type : "TextualBody", value : "Region center"},
                        target : `${canvasId}#xywh=300,${y + 300},200,200`
                    } ]);
                    // Let the manifest's queued layout render before setting the old scale.
                    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
                    await diva.fitToPage(0);
                }, {url : `${origin}/api/region-fit/manifest`, canvasId : canvas.id, y});
                // Establish the old scale from rendered geometry, rather than catching
                // an animation-finish event left over from initial resource positioning.
                await expect.poll(() => page.evaluate(() => {
                    const view = document.querySelector("osd-viewer")!.getBoundingClientRect();
                    const image = document.querySelector(".diva-annotation-overlay svg")!.getBoundingClientRect();
                    return Math.abs(image.height - view.height);
                })).toBeLessThan(3);
                await page.evaluate(({y, immediately}) => (window as any).diva.zoomToRegion(
                    0, {x : 0, y, width : 800, height : 800}, {padding : 0, immediately}
                ), {y, immediately});

                // Assert rendered geometry after the FIRST call, not just non-null zoom.
                // Polling also lets the animated variant settle without a fixed sleep.
                await expect.poll(() => page.evaluate(() => {
                    const view = document.querySelector("osd-viewer")!.getBoundingClientRect();
                    const target = document.querySelector('[data-annotation-id="region-target"] rect')!.getBoundingClientRect();
                    return Math.max(Math.abs(target.x + target.width / 2 - view.x - view.width / 2),
                                    Math.abs(target.y + target.height / 2 - view.y - view.height / 2));
                })).toBeLessThan(2);
            });
        }
    }
});

test("uses the cursor as the double-click zoom anchor in an offset viewer", async ({page}) => {
    const results = await page.evaluate(() => {
        document.getElementById("diva-wrapper")!.style.transform = "translate(240px, 96px)";
        const viewer = (document.getElementById("main-viewer") as any).viewer;
        const viewport = viewer.viewport;
        const bounds = viewer.container.getBoundingClientRect();
        const clientX = Math.round(bounds.left + bounds.width * 0.45);
        const clientY = Math.round(bounds.top + bounds.height * 0.45);
        const Point = (window as any).OpenSeadragon.Point;
        const cursorPoint = viewport.pointFromPixel(new Point(clientX - bounds.left, clientY - bounds.top), true);

        return [ false, true ].map((shiftKey) => {
            const initialZoom = viewport.getZoom();
            let request: {error: number, factor: number} | undefined;
            // Inspect the requested anchor before viewport constraints can move it.
            viewer.addOnceHandler("zoom", ({zoom, refPoint}: {zoom: number, refPoint: {x: number, y: number}}) => {
                request = {error : Math.hypot(refPoint.x - cursorPoint.x, refPoint.y - cursorPoint.y), factor : zoom / initialZoom};
            });
            viewer.canvas.dispatchEvent(new MouseEvent("dblclick", {bubbles : true, cancelable : true, clientX, clientY, shiftKey}));
            return request;
        });
    });

    expect(results[0]?.error).toBeLessThan(0.00001);
    expect(results[0]?.factor).toBeCloseTo(1.6);
    expect(results[1]?.error).toBeLessThan(0.00001);
    expect(results[1]?.factor).toBeCloseTo(1 / 1.6);
});

test("keeps the zoom and horizontal position while scrolling", async ({page}) => {
    const states = await page.evaluate(async () => {
        const viewer = (document.getElementById("main-viewer") as any).viewer;
        const viewport = viewer.viewport;
        const Point = (window as any).OpenSeadragon.Point;
        const state = () => ({...viewport.getCenter(true), zoom : viewport.getZoom(true)});
        const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const wheel = (deltaY: number) =>
            viewer.canvas.dispatchEvent(new WheelEvent("wheel", {deltaY, bubbles : true, cancelable : true}));

        const zoomed = new Promise((resolve) => viewer.addOnceHandler("animation-finish", resolve));
        viewport.zoomTo(1.5, null, true);
        await zoomed;
        viewport.panBy(new Point(0.1, 0), true);
        const panned = state();

        wheel(120);
        const wheeled = state();

        const thumb = document.querySelector(".diva-scrollbar-thumb")!;
        const thumbY = thumb.getBoundingClientRect().top;
        thumb.dispatchEvent(new MouseEvent("mousedown", {clientY : thumbY}));
        document.dispatchEvent(new MouseEvent("mousemove", {clientY : thumbY + 40}));
        document.dispatchEvent(new MouseEvent("mouseup"));
        const thumbDragged = state();

        wheel(-100000);
        const top = state();
        viewport.panBy(new Point(0.05, -0.05), false);
        await nextFrame();
        await nextFrame();
        viewport.panBy(new Point(0.05, -0.05), false);
        while (!viewport.getCenter(true).equals(viewport.getCenter(false)))
        {
            await nextFrame();
        }
        const dragged = state();

        return {panned, wheeled, thumbDragged, top, dragged};
    });

    expect(states.wheeled.y).toBeGreaterThan(states.panned.y);
    expect(states.wheeled.x).toBeCloseTo(states.panned.x, 6);
    expect(states.thumbDragged.y).toBeGreaterThan(states.wheeled.y);
    expect(states.thumbDragged.x).toBeCloseTo(states.panned.x, 6);
    expect(states.thumbDragged.zoom).toBeCloseTo(states.panned.zoom, 6);
    expect(states.dragged.y).toBeCloseTo(states.top.y, 6);
    expect(states.dragged.x).toBeCloseTo(states.panned.x + 0.1, 6);
});

test("bolds ranges containing the current page in the contents index", async ({page}) => {
    const name = "ranged";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 3),
        structures : [ {
                          id : `${origin}/api/${name}/range/a`,
                          type : "Range",
                          label : {en : [ "Section A" ]},
                          items : [
                              {id : `${origin}/api/${name}/canvas/1`, type : "Canvas"},
                              {id : `${origin}/api/${name}/canvas/2`, type : "Canvas"}
                          ]
                      },
                       {
                           id : `${origin}/api/${name}/range/b`,
                           type : "Range",
                           label : {en : [ "Section B" ]},
                           items : [ {id : `${origin}/api/${name}/canvas/3`, type : "Canvas"} ]
                       } ]
    }}));

    await page.evaluate((url) => (window as any).diva.setResource(url), `${origin}/api/${name}/manifest`);
    await page.getByRole("button", {name : "Contents"}).evaluate((button: HTMLButtonElement) => button.click());

    const sectionA = page.getByRole("button", {name : "Section A", exact : true});
    const sectionB = page.getByRole("button", {name : "Section B", exact : true});
    await expect(sectionA).toHaveClass(/is-current/);
    await expect(sectionA).toHaveAttribute("aria-current", "location");
    await expect(sectionA).toHaveCSS("font-weight", "600");
    await expect(sectionB).not.toHaveClass(/is-current/);

    await page.evaluate(() => (window as any).diva.goToPage(2));
    await expect(sectionB).toHaveClass(/is-current/);
    await expect(sectionB).toHaveAttribute("aria-current", "location");
    await expect(sectionA).not.toHaveClass(/is-current/);

    await page.getByRole("button", {name : "On this page"}).evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.locator(".diva-contents-button.is-current")).toHaveCount(0);
});

test("bolds ranges containing either page of a two-up spread", async ({page}) => {
    const name = "spread-ranges";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 3),
        structures : [ {
                          id : `${origin}/api/${name}/range/left`,
                          type : "Range",
                          label : {en : [ "Left page range" ]},
                          items : [ {id : `${origin}/api/${name}/canvas/1`, type : "Canvas"} ]
                      },
                       {
                           id : `${origin}/api/${name}/range/right`,
                           type : "Range",
                           label : {en : [ "Right page range" ]},
                           items : [ {id : `${origin}/api/${name}/canvas/2`, type : "Canvas"} ]
                       },
                       {
                           id : `${origin}/api/${name}/range/not-visible`,
                           type : "Range",
                           label : {en : [ "Other page range" ]},
                           items : [ {id : `${origin}/api/${name}/canvas/3`, type : "Canvas"} ]
                       } ]
    }}));

    await page.evaluate(async (url) => {
        const diva = (window as any).diva;
        await diva.setResource(url);
        await diva.setLayoutMode("spread");
    }, `${origin}/api/${name}/manifest`);
    await page.getByRole("button", {name : "Contents"}).evaluate((button: HTMLButtonElement) => button.click());

    const leftRange = page.getByRole("button", {name : "Left page range", exact : true});
    const rightRange = page.getByRole("button", {name : "Right page range", exact : true});
    const otherRange = page.getByRole("button", {name : "Other page range", exact : true});
    await expect(leftRange).toHaveClass(/is-current/);
    await expect(rightRange).toHaveClass(/is-current/);
    await expect(otherRange).not.toHaveClass(/is-current/);

    await page.evaluate(async () => {
        const diva = (window as any).diva;
        await diva.setLayoutMode("spread-shift");
        await diva.goToPage(1);
    });
    await expect(leftRange).not.toHaveClass(/is-current/);
    await expect(rightRange).toHaveClass(/is-current/);
    await expect(otherRange).toHaveClass(/is-current/);
});

test("uses separate controls for range navigation and metadata disclosure", async ({page}) => {
    const name = "range-disclosure";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 2),
        structures : [ {
            id : `${origin}/api/${name}/range/a`,
            type : "Range",
            label : {en : [ "Section A" ]},
            metadata : [ {label : {en : [ "Composer" ]}, value : {en : [ "Anonymous" ]}} ],
            items : [ {id : `${origin}/api/${name}/canvas/1`, type : "Canvas"} ]
        } ]
    }}));

    await page.evaluate(async (url) => {
        const diva = (window as any).diva;
        await diva.setResource(url);
        await diva.goToPage(1);
    }, `${origin}/api/${name}/manifest`);
    await page.getByRole("button", {name : "Contents"}).evaluate((button: HTMLButtonElement) => button.click());

    const showInformation = page.getByRole("button", {name : "Show information for Section A", exact : true});
    await expect(showInformation).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText("Anonymous", {exact : true})).toHaveCount(0);

    await showInformation.click();
    await expect.poll(() => page.evaluate(() => (window as any).diva.getState().currentPageIndex)).toBe(1);
    const hideInformation = page.getByRole("button", {name : "Hide information for Section A", exact : true});
    await expect(hideInformation).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Anonymous", {exact : true})).toBeVisible();
    const metadataLabel = page.getByText("Composer", {exact : true});
    await expect(metadataLabel).toHaveCSS("font-weight", "600");
    await expect(metadataLabel).toHaveCSS("text-transform", "none");

    await page.getByRole("button", {name : "Section A", exact : true}).click();
    await expect.poll(() => page.evaluate(() => (window as any).diva.getState().currentPageIndex)).toBe(0);
    await expect(page.getByText("Anonymous", {exact : true})).toBeVisible();

    await hideInformation.click();
    await expect(page.getByText("Anonymous", {exact : true})).toHaveCount(0);
});

test("indents nested ranges in the contents index", async ({page}) => {
    const name = "nested-ranges";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : {
        ...manifest(name, 3),
        structures : [ {
            id : `${origin}/api/${name}/range/parent`,
            type : "Range",
            label : {en : [ "Parent range" ]},
            items : [ {
                id : `${origin}/api/${name}/range/child`,
                type : "Range",
                label : {en : [ "Child range" ]},
                items : [ {
                    id : `${origin}/api/${name}/range/grandchild`,
                    type : "Range",
                    label : {en : [ "Grandchild range" ]},
                    items : [ {id : `${origin}/api/${name}/canvas/1`, type : "Canvas"} ]
                } ]
            } ]
        } ]
    }}));

    await page.evaluate((url) => (window as any).diva.setResource(url), `${origin}/api/${name}/manifest`);
    await page.getByRole("button", {name : "Contents"}).evaluate((button: HTMLButtonElement) => button.click());

    const parent = page.getByRole("button", {name : "Parent range", exact : true});
    const child = page.getByRole("button", {name : "Child range", exact : true});
    const grandchild = page.getByRole("button", {name : "Grandchild range", exact : true});
    const [parentBox, childBox, grandchildBox] = await Promise.all([
        parent.boundingBox(),
        child.boundingBox(),
        grandchild.boundingBox()
    ]);

    expect(parentBox).not.toBeNull();
    expect(childBox!.x - parentBox!.x).toBeGreaterThanOrEqual(18);
    expect(grandchildBox!.x - childBox!.x).toBeGreaterThanOrEqual(18);
    await expect(page.locator(".diva-contents-list-nested").first()).toHaveCSS("border-left-width", "1px");
});

test("uses manifest range indexes for deep, broad, repeated, missing, and empty ranges", async ({page}) => {
    const name = "range-index";
    const canvas = (index: number) => ({id : `${origin}/api/${name}/canvas/${index}`, type : "Canvas"});
    const range = (id: string, label: string, items: any[], metadata: any[] = []) => ({
        id : `${origin}/api/${name}/range/${id}`,
        type : "Range",
        label : {en : [ label ]},
        items,
        metadata
    });
    const child = range("child", "Child", [ canvas(99), canvas(2), canvas(2) ], [ {
        label : {en : [ "Composer" ]}, value : {en : [ "Anonymous" ]}
    } ]);
    const parent = range("parent", "Parent", [ canvas(1), child, range("empty-child", "Empty child", []) ]);
    const broad = range("broad", "Broad", [ canvas(1), canvas(2), canvas(3) ]);
    const empty = range("empty", "Empty", []);
    const missing = range("missing", "Missing", [ canvas(99) ]);
    let deep = range("deep-39", "Deep 39", [ canvas(2) ]);
    for (let depth = 38; depth >= 0; depth -= 1)
    {
        deep = range(`deep-${depth}`, `Deep ${depth}`, [ deep ]);
    }
    const rangeManifest = {
        ...manifest(name, 3),
        structures : [ parent, broad, deep, empty, missing ]
    };
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : rangeManifest}));
    await page.evaluate(async (url) => (window as any).diva.setResource(url), `${origin}/api/${name}/manifest`);
    await page.getByRole("button", {name : "Contents", exact : true}).evaluate((button: HTMLButtonElement) => button.click());

    const currentPage = () => page.evaluate(() => (window as any).diva.getState().currentPageIndex);
    const rangeButton = (label: string) => page.locator(".diva-contents-button").filter({hasText : new RegExp(`^${label}$`)});
    await expect.poll(currentPage).toBe(0);
    await expect(rangeButton("Parent")).toHaveClass(/is-current/);
    await expect(rangeButton("Broad")).toHaveClass(/is-current/);
    await expect(rangeButton("Deep 0")).not.toHaveClass(/is-current/);

    await page.getByRole("button", {name : "Empty", exact : true}).click();
    await expect.poll(currentPage).toBe(0);
    await expect(page.getByRole("button", {name : "Missing", exact : true})).toBeVisible();
    await page.evaluate(() => (window as any).diva.goToPage(1));
    await expect(rangeButton("Parent")).toHaveClass(/is-current/);
    await expect(rangeButton("Child")).toHaveClass(/is-current/);
    await expect(rangeButton("Deep 0")).toHaveClass(/is-current/);

    await page.getByRole("button", {name : "On this page", exact : true}).evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.getByRole("button", {name : "On this page", exact : true})).toHaveClass(/is-active/);
    const onThisPageLabels = await page.locator(".diva-contents-list > .diva-contents-item > .diva-contents-button").allTextContents();
    expect(onThisPageLabels).toEqual([
        "[Folio 1-Folio 2] Parent",
        "[Folio 2] Child",
        "[Folio 1-Folio 3] Broad",
        ...Array.from({length : 40}, (_value, depth) => `[Folio 2] Deep ${depth}`)
    ]);

    await page.getByRole("button", {name : "[Folio 1-Folio 2] Parent", exact : true}).click();
    await expect.poll(currentPage).toBe(0);
    await page.getByRole("button", {name : "Index", exact : true}).click();
    await page.getByRole("button", {name : "Show information for Child", exact : true}).click();
    await expect(page.getByText("Anonymous", {exact : true})).toBeVisible();

    const replacementName = "range-index-replacement";
    const replacementManifest = {
        ...manifest(replacementName, 1),
        structures : [ {
            id : `${origin}/api/${replacementName}/range/replacement`,
            type : "Range",
            label : {en : [ "Replacement range" ]},
            items : [ {id : `${origin}/api/${replacementName}/canvas/1`, type : "Canvas"} ]
        } ]
    };
    await page.route(`${origin}/api/${replacementName}/manifest`, (route) => route.fulfill({json : replacementManifest}));
    await page.evaluate(async (url) => (window as any).diva.setResource(url), `${origin}/api/${replacementName}/manifest`);
    await expect(page.getByRole("button", {name : "Replacement range", exact : true})).toBeVisible();
    await expect(page.getByRole("button", {name : "Child", exact : true})).toHaveCount(0);
});

test("keeps the previous resource when a replacement request fails", async ({page}) => {
    const result = await page.evaluate(async ({second, failure}) => {
        const diva = (window as any).diva;
        let resourceEvents = 0;
        let errorEvents = 0;
        diva.addEventListener("resourcechange", () => resourceEvents += 1);
        diva.addEventListener("error", () => errorEvents += 1);
        await diva.setResource(second);
        const afterSuccess = {state : diva.getState(), pages : diva.getPages()};
        let failureName = "";
        try
        {
            await diva.setResource(failure);
        }
        catch (error)
        {
            failureName = (error as Error).name;
        }
        return {afterSuccess, afterFailure : diva.getState(), resourceEvents, errorEvents, failureName};
    }, {second : `${origin}/api/second/manifest`, failure : `${origin}/api/failure/manifest`});

    expect(result.afterSuccess.state).toMatchObject({resourceUrl : `${origin}/api/second/manifest`, pageCount : 2});
    expect(result.afterSuccess.pages).toHaveLength(2);
    expect(result.afterFailure.resourceUrl).toBe(`${origin}/api/second/manifest`);
    expect(result.afterFailure.pageCount).toBe(2);
    expect(result.resourceEvents).toBe(1);
    expect(result.errorEvents).toBe(1);
    expect(result.failureName).toBe("Error");
});

test("validates commands and cancels superseded resource loads", async ({page}) => {
    const result = await page.evaluate(async ({slow, second}) => {
        const diva = (window as any).diva;
        let regionError = "";
        try
        {
            await diva.zoomToRegion(0, {x : 0, y : 0, width : 0, height : 10});
        }
        catch (error)
        {
            regionError = (error as Error).name;
        }

        const superseded = diva.setResource(slow).catch((error: Error) => error.name);
        const replacement = diva.setResource(second);
        return {regionError, superseded : await superseded, replacement : await replacement.then(() => diva.getState())};
    }, {slow : `${origin}/api/slow/manifest`, second : `${origin}/api/second/manifest`});

    expect(result.regionError).toBe("RangeError");
    expect(result.superseded).toBe("AbortError");
    expect(result.replacement).toMatchObject({resourceUrl : `${origin}/api/second/manifest`, pageCount : 2, ready : true});
});

test("ignores a late initial resource after an immediate replacement", async ({page}, testInfo) => {
    const slowInitial = `${origin}/api/slow-initial/manifest`;
    let releaseInitial!: () => void;
    const initialReleased = new Promise<void>((resolve) => {
        releaseInitial = resolve;
    });
    let initialRequested = false;

    await page.route(slowInitial, async (route) => {
        initialRequested = true;
        await initialReleased;
        await route.fulfill({json : manifest("slow-initial", 1)});
    });

    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(slowInitial)}&osd=${osd}`);
    await page.evaluate((replacementUrl) => {
        const diva = (window as any).diva;
        const outcomes = {
            ready : "pending",
            replacement : "pending",
            readyEvents : [] as string[],
            resourceEvents : [] as string[]
        };
        (window as any).resourceRaceOutcomes = outcomes;
        diva.addEventListener("ready", (event: CustomEvent) => outcomes.readyEvents.push(event.detail.resourceUrl));
        diva.addEventListener("resourcechange", (event: CustomEvent) => outcomes.resourceEvents.push(event.detail.resourceUrl));
        diva.ready.then(() => outcomes.ready = "resolved", (error: Error) => outcomes.ready = error.name);
        diva.setResource(replacementUrl)
            .then(() => outcomes.replacement = "resolved", (error: Error) => outcomes.replacement = error.name);
    }, `${origin}/api/second/manifest`);

    await expect.poll(() => initialRequested).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).resourceRaceOutcomes)).toMatchObject({
        ready : "resolved",
        replacement : "resolved",
        readyEvents : [ `${origin}/api/second/manifest` ],
        resourceEvents : [ `${origin}/api/second/manifest` ]
    });

    releaseInitial();
    await page.waitForTimeout(250);

    const result = await page.evaluate(() => ({
                                           outcomes : (window as any).resourceRaceOutcomes,
                                           pages : (window as any).diva.getPages(),
                                           state : (window as any).diva.getState()
                                       }));
    expect(result.state).toMatchObject({
        resourceUrl : `${origin}/api/second/manifest`,
        pageCount : 2,
        ready : true
    });
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0].canvasId).toBe(`${origin}/api/second/canvas/1`);
    expect(result.outcomes.readyEvents).toEqual([ `${origin}/api/second/manifest` ]);
    expect(result.outcomes.resourceEvents).toEqual([ `${origin}/api/second/manifest` ]);
});

test("does not let an initial page finish after setResource has taken ownership", async ({page}, testInfo) => {
    const initialName = "parsed-initial";
    const replacementName = "delayed-replacement";
    let releaseInitialImage!: () => void;
    let releaseReplacement!: () => void;
    const initialImageReleased = new Promise<void>((resolve) => releaseInitialImage = resolve);
    const replacementReleased = new Promise<void>((resolve) => releaseReplacement = resolve);
    let initialImageRequested = false;

    await page.route(`${origin}/api/${initialName}/manifest`, (route) => route.fulfill({json : manifest(initialName, 1)}));
    await page.route(`${origin}/api/${initialName}/image/1/info.json`, async (route) => {
        initialImageRequested = true;
        await initialImageReleased;
        await route.fulfill({json : {
            "@context" : "http://iiif.io/api/image/3/context.json",
            id : `${origin}/api/${initialName}/image/1`,
            type : "ImageService3",
            protocol : "http://iiif.io/api/image",
            profile : "level0",
            width : 1000,
            height : 2000,
            tiles : [ {width : 256, scaleFactors : [ 1, 2, 4, 8 ]} ]
        }});
    });
    await page.route(`${origin}/api/${replacementName}/manifest`, async (route) => {
        await replacementReleased;
        await route.fulfill({json : manifest(replacementName, 1)});
    });

    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/${initialName}/manifest`)}&osd=${osd}`);
    await expect.poll(() => initialImageRequested).toBe(true);
    await page.evaluate((url) => {
        const diva = (window as any).diva;
        const outcomes = {ready : "pending", replacement : "pending", readyEvents : [] as string[], resourceEvents : [] as string[]};
        (window as any).parsedInitialOutcomes = outcomes;
        diva.addEventListener("ready", (event: CustomEvent) => outcomes.readyEvents.push(event.detail.resourceUrl));
        diva.addEventListener("resourcechange", (event: CustomEvent) => outcomes.resourceEvents.push(event.detail.resourceUrl));
        diva.ready.then(() => outcomes.ready = "resolved", (error: Error) => outcomes.ready = error.name);
        diva.setResource(url).then(() => outcomes.replacement = "resolved", (error: Error) => outcomes.replacement = error.name);
    }, `${origin}/api/${replacementName}/manifest`);

    releaseInitialImage();
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => (window as any).parsedInitialOutcomes)).toEqual({
        ready : "pending",
        replacement : "pending",
        readyEvents : [],
        resourceEvents : []
    });

    releaseReplacement();
    await expect.poll(() => page.evaluate(() => (window as any).parsedInitialOutcomes)).toMatchObject({
        ready : "resolved",
        replacement : "resolved",
        readyEvents : [ `${origin}/api/${replacementName}/manifest` ],
        resourceEvents : [ `${origin}/api/${replacementName}/manifest` ]
    });
});

test("settles ready when an immediate replacement fails", async ({page}, testInfo) => {
    const slowInitial = `${origin}/api/uncommitted-initial/manifest`;
    let releaseInitial!: () => void;
    const initialReleased = new Promise<void>((resolve) => releaseInitial = resolve);
    await page.route(slowInitial, async (route) => {
        await initialReleased;
        await route.fulfill({json : manifest("uncommitted-initial", 1)});
    });

    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(slowInitial)}&osd=${osd}`);
    const result = await page.evaluate(async (failureUrl) => {
        const diva = (window as any).diva;
        const replacement = diva.setResource(failureUrl).then(() => "resolved", (error: Error) => error.name);
        const ready = diva.ready.then(() => "resolved", (error: Error) => error.name);
        return {replacement : await replacement, ready : await ready, state : diva.getState(), pages : diva.getPages()};
    }, `${origin}/api/failure/manifest`);

    expect(result).toMatchObject({replacement : "Error", ready : "Error", state : {ready : false, pageCount : 0}});
    expect(result.pages).toEqual([]);
    releaseInitial();
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => (window as any).diva.getState().ready)).toBe(false);
});

test("waits for the required page when a prefetched neighbor fails", async ({page}, testInfo) => {
    const name = "prefetch-failure";
    let releaseFirstPage!: () => void;
    const firstPageReleased = new Promise<void>((resolve) => {
        releaseFirstPage = resolve;
    });

    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : manifest(name, 2)}));
    await page.route(`${origin}/api/${name}/image/1/info.json`, async (route) => {
        await firstPageReleased;
        await route.fulfill({json : {
            "@context" : "http://iiif.io/api/image/3/context.json",
            id : `${origin}/api/${name}/image/1`,
            type : "ImageService3",
            protocol : "http://iiif.io/api/image",
            profile : "level0",
            width : 1000,
            height : 2000,
            tiles : [ {width : 256, scaleFactors : [ 1, 2, 4, 8 ]} ]
        }});
    });
    await page.route(`${origin}/api/${name}/image/2/info.json`, (route) => route.fulfill({status : 500, body : "failed"}));

    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/${name}/manifest`)}&osd=${osd}`);
    await page.evaluate(() => {
        (window as any).requiredPageOutcome = "pending";
        (window as any).diva.ready.then(() => (window as any).requiredPageOutcome = "resolved", (error: Error) => (window as any).requiredPageOutcome = error.name);
    });

    await expect(page.locator(".diva-image-unavailable")).toHaveCount(1);
    expect(await page.evaluate(() => (window as any).requiredPageOutcome)).toBe("pending");
    expect(await page.evaluate(() => (window as any).diva.getState().ready)).toBe(false);

    releaseFirstPage();
    await expect.poll(() => page.evaluate(() => (window as any).requiredPageOutcome)).toBe("resolved");
    await expect.poll(() => page.evaluate(() => (window as any).diva.getState().ready)).toBe(true);
});

test("rejects initial readiness when the required page fails", async ({page}, testInfo) => {
    const name = "required-page-failure";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : manifest(name, 2)}));
    await page.route(`${origin}/api/${name}/image/1/info.json`, (route) => route.fulfill({status : 500, body : "failed"}));

    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(`${origin}/api/${name}/manifest`)}&osd=${osd}`);
    const result = await page.evaluate(async () => {
        const diva = (window as any).diva;
        let readyOutcome = "resolved";
        try
        {
            await diva.ready;
        }
        catch (error)
        {
            readyOutcome = (error as Error).name;
        }
        return {readyOutcome, state : diva.getState()};
    });

    expect(result.readyOutcome).toBe("Error");
    expect(result.state.ready).toBe(false);
    expect(result.state.pageCount).toBe(2);
    await expect(page.locator(".diva-image-unavailable")).toHaveCount(1);
});

test("rejects a replacement when its required page fails", async ({page}) => {
    const name = "replacement-page-failure";
    await page.route(`${origin}/api/${name}/manifest`, (route) => route.fulfill({json : manifest(name, 1)}));
    await page.route(`${origin}/api/${name}/image/1/info.json`, (route) => route.fulfill({status : 500, body : "failed"}));

    const result = await page.evaluate(async (url) => {
        const diva = (window as any).diva;
        const errors: string[] = [];
        let resourceEvents = 0;
        diva.addEventListener("error", (event: CustomEvent) => errors.push(event.detail.operation));
        diva.addEventListener("resourcechange", () => resourceEvents += 1);
        let replacementOutcome = "resolved";
        try
        {
            await diva.setResource(url);
        }
        catch (error)
        {
            replacementOutcome = (error as Error).name;
        }
        return {errors, replacementOutcome, resourceEvents, state : diva.getState(), pages : diva.getPages()};
    }, `${origin}/api/${name}/manifest`);

    expect(result.replacementOutcome).toBe("Error");
    expect(result.resourceEvents).toBe(1);
    expect(result.errors).toContain("loadPage");
    expect(result.state).toMatchObject({ready : false, resourceUrl : `${origin}/api/${name}/manifest`, pageCount : 1});
    expect(result.pages[0].canvasId).toBe(`${origin}/api/${name}/canvas/1`);
    await expect(page.locator(".diva-image-unavailable")).toHaveCount(1);
});

test("rejects commands after destruction", async ({page}) => {
    const result = await page.evaluate(async () => {
        const diva = (window as any).diva;
        diva.destroy();
        let errorName = "";
        try
        {
            await diva.next();
        }
        catch (error)
        {
            errorName = (error as Error).name;
        }
        return {errorName, state : diva.getState(), root : document.getElementById("diva-wrapper")?.innerHTML};
    });

    expect(result.errorName).toBe("InvalidStateError");
    expect(result.state).toMatchObject({destroyed : true, loading : false});
    expect(result.root).toBe("");
});
