import type OpenSeadragonType from "openseadragon";
import {
    annotationBodiesEqual,
    type AnnotationBody,
    annotationTooltipPreview,
    annotationTooltipText,
    isPlainTextBody,
} from "./annotation-bodies";
import { AnnotationIndex } from "./annotation-index";

import {
    iiifImageRegionUrl,
    nonCorsStaticTileSource,
    type ResolvedTileSource,
    staticImageTileSource,
    type TileSourceDescriptor,
} from "./image-utils";
import type { DivaRegion, DivaStaticImageCorsPolicy, ZoomToRegionOptions } from "./public-api";

declare const OpenSeadragon: typeof OpenSeadragonType;

type ViewerAnnotation = {
    id: string;
    text: string;
    html?: string;
    bodies?: AnnotationBody[];
    imageService: string | null;
    shape: { kind: "rect" | "svg"; x?: number; y?: number; width?: number; height?: number; value?: string };
};
type TileSourceResolver = (source: TileSourceDescriptor, signal: AbortSignal) => Promise<ResolvedTileSource>;

const ZOOM_IN_FACTOR = 1.6;
const ZOOM_OUT_FACTOR = 1 / ZOOM_IN_FACTOR;
const PAGE_LABEL_TOP_PADDING_PX = 28;
const PAGE_GAP_VIEWPORT_UNITS = 0.06;
const PAGE_PREVIEW_BUFFER_VIEWPORTS = 2.5;

let lazyImageObserver: IntersectionObserver | null = null;

class DivaLazyImage extends HTMLElement
{
    private image: HTMLImageElement | null = null;
    private unavailable: HTMLDivElement | null = null;

    static get observedAttributes(): string[]
    {
        return ["data-src", "data-fallback-src", "data-alt", "data-crossorigin"];
    }

    connectedCallback(): void
    {
        this.observe();
    }

    disconnectedCallback(): void
    {
        lazyImageObserver?.unobserve(this);
    }

    attributeChangedCallback(): void
    {
        this.reset();
        if (this.isConnected)
        {
            this.observe();
        }
    }

    load(): void
    {
        if (this.image)
        {
            return;
        }
        const url = this.dataset.src;
        if (!url)
        {
            return;
        }
        lazyImageObserver?.unobserve(this);
        const image = document.createElement("img");
        image.className = "diva-thumbs-image";
        image.alt = this.dataset.alt ?? "";
        const crossOrigin = this.dataset.crossorigin;
        const isAnonymous = crossOrigin === "anonymous";
        this.image = image;
        this.appendChild(image);
        this.loadImage(image, url, isAnonymous ? undefined : crossOrigin, isAnonymous, false);
    }

    private loadImage(
        image: HTMLImageElement,
        url: string,
        crossOrigin: string | undefined,
        canUseFallback: boolean,
        usedFallback: boolean,
    ): void
    {
        image.removeAttribute("crossorigin");
        if (crossOrigin)
        {
            image.crossOrigin = crossOrigin;
        }
        image.onerror = () => {
            const fallbackUrl = this.dataset.fallbackSrc;
            if (canUseFallback && !usedFallback && fallbackUrl && fallbackUrl !== url)
            {
                this.loadImage(image, fallbackUrl, undefined, true, true);
                return;
            }

            this.showUnavailable();
        };
        image.removeAttribute("src");
        image.src = url;
    }

    private reset(): void
    {
        this.image?.remove();
        this.image = null;
        this.unavailable?.remove();
        this.unavailable = null;
    }

    private showUnavailable(): void
    {
        this.image?.remove();
        this.image = null;
        const unavailable = document.createElement("div");
        unavailable.className = "diva-thumbs-image diva-thumbs-image--unavailable";
        unavailable.setAttribute("aria-label", "Thumbnail unavailable");
        this.unavailable = unavailable;
        this.appendChild(unavailable);
    }

    private observe(): void
    {
        if (!("IntersectionObserver" in window))
        {
            this.load();
            return;
        }
        if (!lazyImageObserver)
        {
            lazyImageObserver = new IntersectionObserver((entries) => {
                entries.forEach((entry) => {
                    if (entry.isIntersecting)
                    {
                        (entry.target as DivaLazyImage).load();
                    }
                });
            }, { rootMargin: "300px 0px" });
        }
        lazyImageObserver.observe(this);
    }
}

class OsdViewer extends HTMLElement
{
    private container: HTMLDivElement | null = null;
    private viewer: OpenSeadragonType.Viewer | null = null;
    private loadToken = 0;
    private tileSources: TileSourceDescriptor[] = [];
    private pageLabels: string[] = [];
    private pageAspects: number[] = [];
    private pageOffsets: number[] = [];
    private pageHeights: number[] = [];
    private pageRowHeights: number[] = [];
    private pageXOffsets: number[] = [];
    private layoutMode: "single" | "spread" | "spread-shift" = "single";
    private viewingDirection: "ltr" | "rtl" = "ltr";
    private hasFitFirstPage = false;
    private loadedIndexes: Set<number> = new Set();
    private loadingIndexes: Set<number> = new Set();
    private unavailableIndexes: Map<number, string> = new Map();
    private loadControllers: Map<number, AbortController> = new Map();
    private staticImageCorsPolicy: DivaStaticImageCorsPolicy = "required";
    private tileSourceResolver: TileSourceResolver = async (source) =>
        source.isStatic ? staticImageTileSource(source.url, false, this.staticImageCorsPolicy === "none") : source.url;
    private loadedItems: Map<number, any> = new Map();
    private pageWaiters: Map<number, Array<{ resolve: (item: any) => void; reject: (error: Error) => void }>> =
        new Map();
    private pageOverlayElements: Map<number, HTMLDivElement> = new Map();
    private previewLayer: HTMLDivElement | null = null;
    private pagePreviews: Map<number, HTMLImageElement> = new Map();
    private previewAnnotationIndexes: Set<number> = new Set();
    private annotationData: Map<string, ViewerAnnotation[]> = new Map();
    private readonly annotationIndex = new AnnotationIndex<ViewerAnnotation>();
    private readonly pageIndexesByCanvas = new Map<string, number[]>();
    private annotationOverlayElements: Map<number, HTMLDivElement> = new Map();
    private annotationsVisible = true;
    private annotationSelectionEnabled = true;
    private selectedAnnotationId: string | null = null;
    private annotationPanel: HTMLElement | null = null;
    private panelAnnotation: ViewerAnnotation | null = null;
    private annotationPanelIgnoreCloseUntil = 0;
    private targetIndex: number | null = null;
    private initialPageIndex = 0;
    private resourceId = "initial";
    private scrollPlaneItem: any = null;
    private isViewportInitialized = false;
    private lastReportedIndex: number | null = null;
    private lastReportedZoom: number | null = null;
    private loadingTimer: number | null = null;
    private isLoading = false;
    private isClamping = false;
    private suppressPageChange = true;
    private suppressZoomChange = true;
    private readonly handleWheelBound: (event: WheelEvent) => void;
    private readonly handleDoubleClickBound: (event: MouseEvent) => void;
    private readonly handleViewportChangeBound: () => void;
    private readonly handleAnimationFinishBound: () => void;
    private scrollbarTrack: HTMLDivElement | null = null;
    private scrollbarThumb: HTMLDivElement | null = null;
    private isScrollbarDragging = false;
    private scrollbarMouseMove: ((e: MouseEvent) => void) | null = null;
    private scrollbarMouseUp: (() => void) | null = null;

    constructor()
    {
        super();
        this.handleWheelBound = this.handleWheel.bind(this);
        this.handleDoubleClickBound = this.handleDoubleClick.bind(this);
        this.handleViewportChangeBound = this.handleViewportChange.bind(this);
        this.handleAnimationFinishBound = this.handleAnimationFinish.bind(this);
    }

    connectedCallback(): void
    {
        this.rebuildCanvasPageIndexes();
        this.annotationIndex.clear();
        this.annotationData.forEach((annotations, canvasId) =>
            this.annotationIndex.set(canvasId, annotations, (annotation) => annotation.id)
        );
        this.style.display = "block";
        this.style.position = "relative";
        if (!this.container)
        {
            this.container = document.createElement("div");
            this.container.className = "osd-container";
            this.container.style.width = "100%";
            this.container.style.height = "100%";
            this.container.addEventListener("wheel", this.handleWheelBound, { passive: false, capture: true });
            this.container.addEventListener("dblclick", this.handleDoubleClickBound);
            this.container.addEventListener("click", (event) => {
                // OpenSeadragon may dispatch a click from its event catcher after
                // the annotation's pointer handler has opened the panel.
                if (performance.now() < this.annotationPanelIgnoreCloseUntil)
                {
                    return;
                }
                if (event.target instanceof Element && event.target.closest(".diva-annotation-overlay"))
                {
                    return;
                }
                this.closeAnnotationPanel();
            });
            this.container.addEventListener("keydown", (event) => {
                if (event.key === "Escape")
                {
                    this.closeAnnotationPanel();
                }
            });
            this.appendChild(this.container);
        }
        if (!this.scrollbarTrack)
        {
            this.createScrollbar();
        }
        const hadViewer = Boolean(this.viewer);
        this.syncViewer();
        if (!hadViewer && this.viewer && this.tileSources.length > 0)
        {
            this.resetTileSources(this.tileSources.slice(), this.initialPageIndex);
        }
    }

    disconnectedCallback(): void
    {
        this.clearPagePreviews();
        this.previewLayer?.remove();
        this.previewLayer = null;
        this.annotationIndex.clear();
        this.pageIndexesByCanvas.clear();
        this.cancelLoads();
        if (this.loadingTimer !== null)
        {
            window.clearTimeout(this.loadingTimer);
            this.loadingTimer = null;
        }
        if (this.container)
        {
            this.container.removeEventListener("wheel", this.handleWheelBound);
            this.container.removeEventListener("dblclick", this.handleDoubleClickBound);
        }
        if (this.scrollbarMouseMove)
        {
            document.removeEventListener("mousemove", this.scrollbarMouseMove);
            this.scrollbarMouseMove = null;
        }
        if (this.scrollbarMouseUp)
        {
            document.removeEventListener("mouseup", this.scrollbarMouseUp);
            this.scrollbarMouseUp = null;
        }
        if (this.viewer)
        {
            this.clearPageOverlays();
            this.clearAnnotationOverlays();
            this.viewer.destroy();
            this.viewer = null;
        }
        this.scrollbarTrack?.remove();
        this.scrollbarTrack = null;
        this.scrollbarThumb = null;
    }

    private syncViewer(): void
    {
        const hasOsd = Boolean((window as any).OpenSeadragon);
        if (!hasOsd || !this.container)
        {
            return;
        }

        if (!this.viewer)
        {
            const options = {
                element: this.container,
                animationTime: 0.8,
                showNavigationControl: false,
                preserveViewport: true,
                maxImageCacheCount: 512,
                tileRetryMax: 2,
                tileRetryDelay: 500,
                visibilityRatio: 0,
                constrainDuringPan: false,
                minZoomLevel: 0.1,
                minZoomImageRatio: 0.1,
                maxZoomPixelRatio: 2,
                defaultZoomLevel: 0,
                sequenceMode: false,
                zoomPerScroll: 1,
                ...(this.staticImageCorsPolicy === "required" ? {} : { drawer: ["canvas", "html"] }),
                crossOriginPolicy: "Anonymous",
                loadTilesWithAjax: true,
                ajaxWithCredentials: false,
                gestureSettingsTrackpad: {
                    pinchToZoom: true,
                    scrollToZoom: false,
                    flickEnabled: true,
                    dragToPan: true,
                },
                gestureSettingsMouse: {
                    scrollToZoom: false,
                    clickToZoom: false,
                    dblClickToZoom: false,
                    dragToPan: true,
                },
                gestureSettingsTouch: { pinchToZoom: false, dragToPan: true },
            } as any;
            this.viewer = OpenSeadragon(options);
            const viewer = this.viewer;
            viewer.addHandler("pan", this.handleViewportChangeBound);
            viewer.addHandler("zoom", this.handleViewportChangeBound);
            viewer.addHandler("canvas-click", (event: any) => this.handleAnnotationCanvasClick(event));
            viewer.addHandler("pan", () => this.updateScrollbar());
            viewer.addHandler("zoom", () => this.updateScrollbar());
            viewer.addHandler("animation-finish", this.handleAnimationFinishBound);
            const layer = document.createElement("div");
            layer.className = "diva-page-previews";
            layer.setAttribute("aria-hidden", "true");
            layer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none";
            // Under the drawer, not an OSD overlay: real tiles progressively
            // cover the thumbnail without obscuring pixels or pointer events.
            viewer.canvas.prepend(layer);
            this.previewLayer = layer;
            viewer.addHandler("update-viewport", () => this.updatePagePreviews());
        }
    }

    public setLayoutMode(mode: string): void
    {
        const nextMode = mode === "spread" || mode === "spread-shift" ? mode : "single";
        this.applyLayoutChange({ mode: nextMode });
    }

    public setViewingDirection(direction: string): void
    {
        const nextDirection = direction === "rtl" ? "rtl" : "ltr";
        this.applyLayoutChange({ direction: nextDirection });
    }

    public setLayoutConfig(mode: string, direction: string): void
    {
        const nextMode = mode === "spread" || mode === "spread-shift" ? mode : "single";
        const nextDirection = direction === "rtl" ? "rtl" : "ltr";
        this.applyLayoutChange({ mode: nextMode, direction: nextDirection });
    }

    public setTileSources(tileSources: TileSourceDescriptor[], initialPageIndex = 0, resourceId = "internal"): void
    {
        if (!Array.isArray(tileSources))
        {
            return;
        }

        this.annotationData.clear();
        this.annotationIndex.clear();
        this.tileSources = tileSources.slice();
        this.rebuildCanvasPageIndexes();
        this.resourceId = resourceId;
        this.initialPageIndex =
            Number.isInteger(initialPageIndex) && initialPageIndex >= 0 && initialPageIndex < tileSources.length
                ? initialPageIndex
                : 0;
        this.syncViewer();
        if (!this.viewer)
        {
            this.buildOffsets();
            return;
        }
        this.resetTileSources(this.tileSources.slice(), this.initialPageIndex);
    }

    public setAnnotations(canvasId: string, annotations: ViewerAnnotation[]): void
    {
        if (!canvasId || !Array.isArray(annotations))
        {
            return;
        }
        const previous = this.annotationData.get(canvasId);
        if (
            previous?.length === annotations.length && annotations.every((annotation, index) => {
                const old = previous[index];
                return old.id === annotation.id && old.text === annotation.text && old.html === annotation.html
                    && annotationBodiesEqual(old.bodies, annotation.bodies)
                    && old.imageService === annotation.imageService && old.shape.kind === annotation.shape.kind
                    && old.shape.x === annotation.shape.x && old.shape.y === annotation.shape.y
                    && old.shape.width === annotation.shape.width && old.shape.height === annotation.shape.height
                    && old.shape.value === annotation.shape.value;
            })
        )
        {
            return;
        }
        if (this.panelAnnotation && previous?.includes(this.panelAnnotation))
        {
            this.closeAnnotationPanel();
        }
        this.annotationData.set(canvasId, annotations);
        this.annotationIndex.set(canvasId, annotations, (annotation) => annotation.id);
        this.pageIndexesByCanvas.get(canvasId)?.forEach((index) => this.addOrUpdateAnnotationOverlay(index));
    }

    public setAnnotationsVisible(visible: boolean): void
    {
        this.annotationsVisible = visible;
        this.annotationOverlayElements.forEach((element) => {
            // OpenSeadragon owns the overlay wrapper's layout and can rewrite
            // inline display styles while redrawing. A class is stable across
            // those redraws, and hides both rectangle and SVG descendants.
            element.classList.toggle("is-hidden", !visible);
        });
        if (!visible)
        {
            this.closeAnnotationPanel();
            this.annotationOverlayElements.forEach((element) => {
                element.querySelectorAll<HTMLElement>(".diva-annotation-tooltip").forEach((tooltip) => {
                    tooltip.hidden = true;
                });
            });
        }
    }

    public getAnnotationSelectionEnabled(): boolean
    {
        return this.annotationSelectionEnabled;
    }

    public setAnnotationSelectionEnabled(enabled: boolean): void
    {
        this.annotationSelectionEnabled = enabled;
        if (!enabled)
        {
            this.annotationOverlayElements.forEach((element) => {
                element.querySelectorAll<HTMLElement>(".diva-annotation-tooltip").forEach((tooltip) => {
                    tooltip.hidden = true;
                });
            });
        }
    }

    public selectAnnotation(annotationId: string): void
    {
        this.selectedAnnotationId = annotationId;
        this.annotationOverlayElements.forEach((element) => {
            element.querySelectorAll<SVGGElement>("g[data-annotation-id]").forEach((group) => {
                group.classList.toggle("is-selected", group.dataset.annotationId === annotationId);
            });
        });
        const found = this.findAnnotation(annotationId);
        if (found)
        {
            const group = Array.from(this.annotationOverlayElements.values())
                .map((element) =>
                    element.querySelector<SVGGElement>(`g[data-annotation-id="${CSS.escape(annotationId)}"]`)
                )
                .find((candidate): candidate is SVGGElement => candidate !== null);
            this.openAnnotationPanel(found.annotation, group);
        }
    }

    public getImageRegionForAnnotation(annotationId: string): string | null
    {
        const found = this.findAnnotation(annotationId);
        if (found)
        {
            const index = this.pageIndexesByCanvas.get(found.canvasId)?.[0];
            const group = index !== undefined
                ? this.annotationOverlayElements.get(index)?.querySelector<SVGGElement>(
                    `g[data-annotation-id="${CSS.escape(annotationId)}"]`,
                ) ?? undefined
                : undefined;
            return this.annotationExtractUrl(found.annotation, group);
        }
        return null;
    }

    private findAnnotation(annotationId: string): { canvasId: string; annotation: ViewerAnnotation } | undefined
    {
        let found: { canvasId: string; annotation: ViewerAnnotation } | undefined;
        let rank = Infinity;
        this.annotationIndex.entries(annotationId)?.forEach((annotation, canvasId) => {
            const candidateRank = this.annotationIndex.rank(canvasId);
            if (candidateRank < rank)
            {
                rank = candidateRank;
                found = { canvasId, annotation };
            }
        });
        return found;
    }

    private rebuildCanvasPageIndexes(): void
    {
        this.pageIndexesByCanvas.clear();
        this.tileSources.forEach((source, index) => {
            const canvasId = (source as TileSourceDescriptor & { canvasId?: string }).canvasId;
            if (typeof canvasId !== "string")
            {
                return;
            }
            let indexes = this.pageIndexesByCanvas.get(canvasId);
            if (!indexes)
            {
                indexes = [];
                this.pageIndexesByCanvas.set(canvasId, indexes);
            }
            indexes.push(index);
        });
    }

    public setTileSourceResolver(resolver: TileSourceResolver): void
    {
        this.tileSourceResolver = resolver;
    }

    public setStaticImageCorsPolicy(policy: DivaStaticImageCorsPolicy): void
    {
        const nextPolicy = policy === "fallback" || policy === "none" ? policy : "required";
        if (nextPolicy === this.staticImageCorsPolicy)
        {
            return;
        }
        this.staticImageCorsPolicy = nextPolicy;
        if (!this.viewer)
        {
            return;
        }

        // WebGL cannot upload images loaded without CORS. The custom element is
        // connected before Diva applies its options, so recreate it with the
        // Canvas/HTML drawer path when a non-CORS policy is selected.
        this.clearPageOverlays();
        this.clearAnnotationOverlays();
        this.closeAnnotationPanel();
        this.viewer.destroy();
        this.viewer = null;
        this.scrollPlaneItem = null;
        this.syncViewer();
        if (this.viewer && this.tileSources.length > 0)
        {
            this.resetTileSources(this.tileSources.slice(), this.lastReportedIndex ?? this.initialPageIndex);
        }
    }

    public invalidateTileSources(sourceIds: string[]): void
    {
        const affected = new Set(sourceIds);
        if (affected.size === 0 || !this.tileSources.some((source) => affected.has(source.sourceId)))
        {
            return;
        }
        this.resetTileSources(this.tileSources.slice(), this.lastReportedIndex ?? this.initialPageIndex);
    }

    public setPageLabels(labels: string[]): void
    {
        if (!Array.isArray(labels))
        {
            return;
        }

        this.pageLabels = labels;
        this.pageOverlayElements.forEach((_element, index) => {
            this.addOrUpdatePageOverlay(index);
        });
    }

    private resetTileSources(tileSources: TileSourceDescriptor[], initialPageIndex = 0): void
    {
        if (!this.viewer)
        {
            return;
        }
        // OSD 6 keeps more internal loader/cache state; close() clears world +
        // queues safely.
        if (typeof this.viewer.close === "function")
        {
            this.viewer.close();
        }
        else
        {
            this.viewer.world.removeAll();
        }
        this.cancelLoads();
        this.tileSources = tileSources;
        this.rebuildCanvasPageIndexes();
        this.initialPageIndex =
            Number.isInteger(initialPageIndex) && initialPageIndex >= 0 && initialPageIndex < tileSources.length
                ? initialPageIndex
                : 0;
        this.hasFitFirstPage = false;
        this.isViewportInitialized = false;
        this.loadedIndexes.clear();
        this.loadingIndexes.clear();
        this.unavailableIndexes.clear();
        this.loadedItems.clear();
        this.clearPagePreviews();
        this.clearPageOverlays();
        this.clearAnnotationOverlays();
        this.targetIndex = tileSources.length > 0 ? this.initialPageIndex : null;
        this.lastReportedIndex = this.targetIndex;
        this.clearScrollPlane();
        this.buildOffsets();
        this.ensureScrollPlane();
        if (this.targetIndex !== null)
        {
            this.positionInitialViewport(this.targetIndex);
        }
        this.resetLoadingState();
        this.suppressPageChange = true;
        this.suppressZoomChange = true;

        this.maybeLoadMore();
    }

    private handleViewportChange(): void
    {
        if (this.isClamping)
        {
            return;
        }
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }
        this.maybeLoadMore(viewport);
        this.maybeEmitPageChange(viewport);
        this.clampTop(viewport);
        this.clampBottom(viewport);
    }

    private handleAnimationFinish(): void
    {
        this.updateScrollbar();
        this.maybeEmitZoomChange();
    }

    private maybeLoadMore(viewport?: OpenSeadragonType.Viewport): void
    {
        if (this.tileSources.length === 0)
        {
            return;
        }

        if (!this.isViewportInitialized)
        {
            if (this.targetIndex !== null)
            {
                this.ensurePageLoaded(this.targetIndex);
                const targetTop = this.pageOffsets[this.targetIndex] || 0;
                const targetHeight = this.pageRowHeights[this.targetIndex] || this.pageHeights[this.targetIndex] || 1;
                const range = this.indicesForRange(
                    Math.max(0, targetTop - (targetHeight * 1.5)),
                    targetTop + (targetHeight * 2.5),
                );
                if (range)
                {
                    for (let index = range[0]; index <= range[1]; index += 1)
                    {
                        this.ensurePageLoaded(index);
                    }
                }
            }
            return;
        }

        const vp = viewport ?? this.viewer?.viewport;
        if (!vp)
        {
            return;
        }

        const bounds = vp.getBounds(true);
        const buffer = bounds.height * 1.5;
        const viewTop = Math.max(0, bounds.y - buffer);
        const viewBottom = bounds.y + bounds.height + buffer;

        const range = this.indicesForRange(viewTop, viewBottom);
        if (!range)
        {
            return;
        }

        const start = range[0];
        const end = range[1];
        let index = start;
        while (index <= end)
        {
            this.ensurePageLoaded(index);
            index += 1;
        }

        if (this.targetIndex !== null)
        {
            this.ensurePageLoaded(this.targetIndex);
        }
    }

    public setPagePreviewPolicies(policies: Array<{ sourceId: string; crossOrigin: string | null }>): void
    {
        const changed = new Map(policies.map(policy => [policy.sourceId, policy.crossOrigin]));
        this.tileSources.forEach((source, index) => {
            if (source.preview && changed.has(source.sourceId))
            {
                source.preview = { ...source.preview, crossOrigin: changed.get(source.sourceId)! };
                this.removePagePreview(index);
            }
        });
        this.updatePagePreviews();
    }

    private removePagePreview(index: number): void
    {
        const image = this.pagePreviews.get(index);
        if (image)
        {
            image.onload = null;
            image.onerror = null;
            image.removeAttribute("src");
            image.remove();
            this.pagePreviews.delete(index);
        }
    }

    private clearPagePreviews(): void
    {
        this.pagePreviews.forEach((_image, index) => this.removePagePreview(index));
        this.previewAnnotationIndexes.clear();
    }

    private updatePagePreviews(): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport || !this.previewLayer || !this.isViewportInitialized)
        {
            return;
        }
        const bounds = viewport.getBounds(true);
        const buffer = bounds.height * PAGE_PREVIEW_BUFFER_VIEWPORTS;
        const range = this.indicesForRange(Math.max(0, bounds.y - buffer), bounds.y + bounds.height + buffer);
        this.pagePreviews.forEach((_image, index) => {
            if (!range || index < range[0] || index > range[1])
            {
                this.removePagePreview(index);
            }
        });
        if (!range)
        {
            return;
        }
        const annotationIndexes: number[] = [];
        for (let index = range[0]; index <= range[1]; index += 1)
        {
            const source = this.tileSources[index];
            const preview = source?.preview;
            if (
                !preview?.url || !preview.crossOrigin || this.unavailableIndexes.has(index)
                || (source.isStatic && preview.url === source.url)
            )
            {
                this.removePagePreview(index);
                continue;
            }
            let image = this.pagePreviews.get(index);
            if (!this.previewAnnotationIndexes.has(index))
            {
                this.previewAnnotationIndexes.add(index);
                annotationIndexes.push(index);
            }
            const item = this.loadedItems.get(index);
            // A page already rendered at the current viewport needs no new
            // thumbnail request. Retain nearby images for subsequent zooms.
            if (!image && item?.getFullyLoaded())
            {
                continue;
            }
            if (!image)
            {
                image = document.createElement("img");
                image.className = "diva-page-preview";
                image.dataset.pageIndex = String(index);
                image.alt = "";
                image.draggable = false;
                image.style.cssText = "position:absolute;object-fit:contain;pointer-events:none";
                // Match the sidebar: anonymous thumbnails use normal <img>
                // loading; credentialed previews must not downgrade on error.
                if (preview.crossOrigin === "use-credentials")
                {
                    image.crossOrigin = "use-credentials";
                }
                const current = image;
                let fallback = false;
                image.onerror = () => {
                    if (this.pagePreviews.get(index) !== current)
                    {
                        return;
                    }
                    if (
                        !fallback && preview.crossOrigin === "anonymous" && preview.fallbackUrl
                        && preview.fallbackUrl !== preview.url
                        && !(source.isStatic && preview.fallbackUrl === source.url)
                    )
                    {
                        fallback = true;
                        current.src = preview.fallbackUrl;
                    }
                    else
                    {
                        current.dataset.failed = "true";
                        current.hidden = true;
                    }
                };
                this.pagePreviews.set(index, image);
                this.previewLayer.appendChild(image);
                image.src = preview.url;
            }
            const position = viewport.pixelFromPoint(
                new OpenSeadragon.Point(this.pageXOffsets[index] || 0, this.pageOffsets[index] || 0),
                true,
            );
            const size = viewport.deltaPixelsFromPoints(new OpenSeadragon.Point(1, this.pageHeights[index] || 1), true);
            image.style.left = `${position.x}px`;
            image.style.top = `${position.y}px`;
            image.style.width = `${size.x}px`;
            image.style.height = `${size.y}px`;
            // After drawing completes, hide the underlay so genuinely
            // transparent image regions do not reveal the thumbnail.
            image.hidden = image.dataset.failed === "true" || Boolean(item?.getFullyLoaded() && !item.needsDraw());
        }
        if (annotationIndexes.length > 0)
        {
            this.emitCustomEvent("diva-preview-annotations-requested", {
                indexes: annotationIndexes,
                resourceId: this.resourceId,
            });
        }
    }

    private ensurePageLoaded(index: number): void
    {
        if (index < 0 || index >= this.tileSources.length || index >= this.pageOffsets.length)
        {
            return;
        }

        if (this.loadedIndexes.has(index) || this.loadingIndexes.has(index) || this.unavailableIndexes.has(index))
        {
            return;
        }

        void this.loadTile(index);
    }

    private async loadTile(
        index: number,
        nonCorsFallback = false,
        resolvedTileSource?: ResolvedTileSource,
    ): Promise<void>
    {
        if (!this.viewer)
        {
            return;
        }

        const token = this.loadToken;
        const descriptor = this.tileSources[index];
        const controller = new AbortController();
        this.loadControllers.set(index, controller);

        this.loadingIndexes.add(index);
        this.unavailableIndexes.delete(index);
        this.removeUnavailableOverlay(index);
        this.updateLoadingState();
        let tileSource: ResolvedTileSource;
        try
        {
            tileSource = resolvedTileSource ?? await this.tileSourceResolver(descriptor, controller.signal);
        }
        catch (error)
        {
            if (token === this.loadToken && !controller.signal.aborted)
            {
                this.markUnavailable(index, error instanceof Error ? error.message : "This image is unavailable.");
            }
            this.finishLoad(index, controller);
            return;
        }
        if (token !== this.loadToken || controller.signal.aborted || !this.viewer)
        {
            this.finishLoad(index, controller);
            return;
        }
        if (nonCorsFallback)
        {
            tileSource = nonCorsStaticTileSource(tileSource);
        }

        const yOffset = this.pageOffsets[index] || 0;
        const xOffset = this.pageXOffsets[index] || 0;

        this.viewer.addTiledImage({
            tileSource,
            ...this.tileRequestOptions(tileSource),
            x: xOffset,
            y: yOffset,
            width: 1,
            success: (event: any) => {
                if (token !== this.loadToken)
                {
                    return;
                }
                const item = event.item;
                const currentXOffset = this.pageXOffsets[index] || 0;
                const currentYOffset = this.pageOffsets[index] || 0;
                const currentHeight = this.pageHeights[index] || 1;
                item.setPosition(new OpenSeadragon.Point(currentXOffset, currentYOffset), true);
                item.setWidth(1, true);
                item.setHeight(currentHeight, true);
                this.loadedIndexes.add(index);
                this.loadedItems.set(index, item);
                item.addHandler("fully-loaded-change", () => {
                    // OSD can change this flag on its final update without
                    // drawing another frame. Recheck after the current draw.
                    requestAnimationFrame(() => {
                        if (token === this.loadToken && this.loadedItems.get(index) === item)
                        {
                            this.updatePagePreviews();
                        }
                    });
                });
                this.resolvePageWaiters(index, item);
                this.addOrUpdatePageOverlay(index);
                this.addOrUpdateAnnotationOverlay(index);
                this.loadingIndexes.delete(index);
                this.loadControllers.delete(index);
                this.updateLoadingState();
                if (!this.hasFitFirstPage && index === this.initialPageIndex)
                {
                    this.hasFitFirstPage = true;
                    const viewer = this.viewer;
                    if (!viewer || !viewer.viewport)
                    {
                        return;
                    }
                    const isSingleCanvas = this.isSingleCanvasLayout();
                    const bounds = isSingleCanvas
                        ? item.getBounds()
                        : (this.isSpreadMode() ? this.getRowBounds(index) : item.getBounds());
                    viewer.viewport.fitBounds(bounds, true);
                    if (!isSingleCanvas)
                    {
                        viewer.viewport.zoomBy(0.95, viewer.viewport.getCenter(true), true);
                    }
                    this.alignTopAfterFit(index);
                    viewer.viewport.applyConstraints();
                    this.isViewportInitialized = true;
                    this.lockHorizontalPan();
                    this.recenterAfterFit();
                    this.flushInitialPageChange();
                    this.flushInitialZoomChange();
                }
                this.emitCustomEvent("diva-page-loaded", { index, resourceId: this.resourceId });
                // A failed ImageTileSource can leave OSD 6's initial WebGL frame
                // blank even after its non-CORS replacement has loaded. Request a
                // new frame so the fallback becomes visible without interaction.
                if (nonCorsFallback)
                {
                    requestAnimationFrame(() => this.viewer?.forceRedraw());
                }
                if (this.targetIndex === index)
                {
                    this.targetIndex = null;
                }
                this.maybeLoadMore();
            },
            error: (event: any) => {
                if (token !== this.loadToken)
                {
                    return;
                }
                if (this.shouldRetryWithoutCors(descriptor, tileSource, nonCorsFallback))
                {
                    this.finishLoad(index, controller);
                    this.emitCustomEvent("diva-static-image-cors-fallback", { sourceId: descriptor.sourceId });
                    void this.loadTile(index, true, tileSource);
                    return;
                }
                this.markUnavailable(index, event?.message || "This image could not be loaded.");
                this.finishLoad(index, controller);
                this.maybeLoadMore();
            },
        } as any);
    }

    private tileRequestOptions(
        tileSource: ResolvedTileSource,
    ): { ajaxWithCredentials?: boolean; crossOriginPolicy?: string | boolean; loadTilesWithAjax?: boolean }
    {
        if (!tileSource || typeof tileSource !== "object")
        {
            return {};
        }

        const source = tileSource as Record<string, unknown>;
        const options: {
            ajaxWithCredentials?: boolean;
            crossOriginPolicy?: string | boolean;
            loadTilesWithAjax?: boolean;
        } = {};
        if (typeof source.ajaxWithCredentials === "boolean")
        {
            options.ajaxWithCredentials = source.ajaxWithCredentials;
        }
        if (typeof source.crossOriginPolicy === "string" || typeof source.crossOriginPolicy === "boolean")
        {
            options.crossOriginPolicy = source.crossOriginPolicy;
        }
        if (typeof source.loadTilesWithAjax === "boolean")
        {
            options.loadTilesWithAjax = source.loadTilesWithAjax;
        }
        return options;
    }

    private shouldRetryWithoutCors(
        descriptor: TileSourceDescriptor,
        tileSource: ResolvedTileSource,
        alreadyRetried: boolean,
    ): boolean
    {
        if (this.staticImageCorsPolicy !== "fallback" || !descriptor.isStatic || alreadyRetried)
        {
            return false;
        }

        // Static sources authenticated through IIIF use OSD's credentialed
        // policy and must never be retried as an unauthenticated request.
        return !(typeof tileSource === "object" && tileSource !== null
            && typeof tileSource.crossOriginPolicy === "string"
            && tileSource.crossOriginPolicy.toLowerCase() === "use-credentials");
    }

    private finishLoad(index: number, controller: AbortController): void
    {
        if (this.loadControllers.get(index) !== controller)
        {
            return;
        }
        this.loadControllers.delete(index);
        this.loadingIndexes.delete(index);
        this.updateLoadingState();
    }

    private cancelLoads(): void
    {
        this.loadToken += 1;
        this.loadControllers.forEach((controller) => controller.abort());
        this.loadControllers.clear();
        this.loadingIndexes.clear();
        this.rejectPageWaiters(new DOMException("The image load was cancelled.", "AbortError"));
        this.resetLoadingState();
    }

    private markUnavailable(index: number, message: string): void
    {
        this.unavailableIndexes.set(index, message);
        this.rejectPageWaiters(new Error(message), index);
        this.emitCustomEvent("diva-page-load-error", { index, message, resourceId: this.resourceId });
        this.addUnavailableOverlay(index, message);
    }

    private waitForPage(index: number): Promise<any>
    {
        const loaded = this.loadedItems.get(index);
        if (loaded)
        {
            return Promise.resolve(loaded);
        }
        const unavailable = this.unavailableIndexes.get(index);
        if (unavailable)
        {
            return Promise.reject(new Error(unavailable));
        }
        return new Promise((resolve, reject) => {
            const waiters = this.pageWaiters.get(index) ?? [];
            waiters.push({ resolve, reject });
            this.pageWaiters.set(index, waiters);
            this.ensurePageLoaded(index);
        });
    }

    private resolvePageWaiters(index: number, item: any): void
    {
        const waiters = this.pageWaiters.get(index) ?? [];
        this.pageWaiters.delete(index);
        waiters.forEach((waiter) => waiter.resolve(item));
    }

    private rejectPageWaiters(error: Error, index?: number): void
    {
        const indexes = index === undefined ? Array.from(this.pageWaiters.keys()) : [index];
        indexes.forEach((waiterIndex) => {
            const waiters = this.pageWaiters.get(waiterIndex) ?? [];
            this.pageWaiters.delete(waiterIndex);
            waiters.forEach((waiter) => waiter.reject(error));
        });
    }

    private addUnavailableOverlay(index: number, message: string): void
    {
        if (!this.viewer)
        {
            return;
        }
        this.removeUnavailableOverlay(index);
        const element = document.createElement("div");
        element.className = "diva-image-unavailable";
        element.dataset.index = String(index);
        const text = document.createElement("p");
        text.textContent = message;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry image";
        retry.addEventListener("click", () => {
            this.unavailableIndexes.delete(index);
            this.removeUnavailableOverlay(index);
            this.ensurePageLoaded(index);
        });
        element.append(text, retry);
        this.viewer.addOverlay({
            element,
            location: new OpenSeadragon.Rect(
                this.pageXOffsets[index] || 0,
                this.pageOffsets[index] || 0,
                1,
                this.pageHeights[index] || 1,
            ),
        });
    }

    private removeUnavailableOverlay(index: number): void
    {
        const element = this.querySelector(`.diva-image-unavailable[data-index="${index}"]`);
        if (element)
        {
            this.removeOverlay(element as HTMLElement);
        }
        element?.remove();
    }

    public setPageAspects(aspects: number[]): void
    {
        if (!Array.isArray(aspects))
        {
            return;
        }

        this.pageAspects = aspects.filter((value) => value > 0);
        this.buildOffsets();
        this.updateLoadedItemPositions();
        this.ensureScrollPlane();
        if (!this.isViewportInitialized && this.targetIndex !== null)
        {
            this.positionInitialViewport(this.targetIndex);
        }
        this.maybeLoadMore();
    }

    private buildOffsets(): void
    {
        const count = this.tileSources.length > 0 ? this.tileSources.length : this.pageAspects.length;
        this.pageOffsets = new Array(count);
        this.pageHeights = new Array(count);
        this.pageRowHeights = new Array(count);
        this.pageXOffsets = new Array(count);

        if (this.isSpreadMode())
        {
            this.buildSpreadOffsets(count);
        }
        else
        {
            this.buildSingleOffsets(count);
        }
    }

    private buildSingleOffsets(count: number): void
    {
        const gap = PAGE_GAP_VIEWPORT_UNITS;
        let current = 0;
        let fallback = this.pageAspects[0] || 1;

        for (let index = 0; index < count; index += 1)
        {
            const height = this.pageAspects[index] || fallback;
            fallback = height;
            this.pageOffsets[index] = current;
            this.pageHeights[index] = height;
            this.pageRowHeights[index] = height;
            this.pageXOffsets[index] = 0;
            current += height + gap;
        }
    }

    private buildSpreadOffsets(count: number): void
    {
        const gap = PAGE_GAP_VIEWPORT_UNITS;
        const isRtl = this.viewingDirection === "rtl";
        let current = 0;
        let index = 0;
        let fallback = this.pageAspects[0] || 1;

        if (this.layoutMode === "spread-shift" && count > 0)
        {
            const height = this.pageAspects[0] || fallback;
            fallback = height;
            this.pageOffsets[0] = current;
            this.pageHeights[0] = height;
            this.pageRowHeights[0] = height;
            this.pageXOffsets[0] = isRtl ? 0 : 1;
            current += height + gap;
            index = 1;
        }

        while (index < count)
        {
            const leftHeight = this.pageAspects[index] || fallback;
            const rightIndex = index + 1;
            const rightHeight = rightIndex < count ? this.pageAspects[rightIndex] || leftHeight : leftHeight;
            fallback = rightHeight;

            const rowHeight = Math.max(leftHeight, rightHeight);

            this.pageOffsets[index] = current;
            this.pageHeights[index] = leftHeight;
            this.pageRowHeights[index] = rowHeight;
            this.pageXOffsets[index] = isRtl ? 1 : 0;

            if (rightIndex < count)
            {
                this.pageOffsets[rightIndex] = current;
                this.pageHeights[rightIndex] = rightHeight;
                this.pageRowHeights[rightIndex] = rowHeight;
                this.pageXOffsets[rightIndex] = isRtl ? 0 : 1;
            }

            current += rowHeight + gap;
            index += 2;
        }
    }

    private updateLoadedItemPositions(): void
    {
        if (!this.viewer)
        {
            return;
        }

        this.loadedItems.forEach((item, index) => {
            const yOffset = this.pageOffsets[index];
            const height = this.pageHeights[index];
            const xOffset = this.pageXOffsets[index];
            item.setPosition(new OpenSeadragon.Point(xOffset, yOffset), true);
            item.setWidth(1, true);
            item.setHeight(height, true);
            this.addOrUpdatePageOverlay(index);
            this.positionAnnotationOverlay(index);
        });
    }

    private addOrUpdatePageOverlay(index: number): void
    {
        if (!this.viewer)
        {
            return;
        }

        let element = this.pageOverlayElements.get(index);
        const isNew = !element;
        const isRightAligned = index % 2 === 0;
        if (!element)
        {
            element = document.createElement("div");
            element.className = "diva-page-overlay-label";
            element.style.pointerEvents = "none";
            element.style.color = "#ffffff";
            element.style.background = "transparent";
            element.style.padding = "0";
            element.style.borderRadius = "0";
            element.style.fontSize = "12px";
            element.style.fontWeight = "600";
            element.style.lineHeight = "1.2";
            element.style.whiteSpace = "nowrap";
            element.style.paddingBottom = "6px";
            element.style.paddingLeft = isRightAligned ? "0" : "12px";
            element.style.paddingRight = isRightAligned ? "12px" : "0";
            this.pageOverlayElements.set(index, element);
        }
        element.textContent = this.pageLabels[index] || `Page ${index + 1}`;

        const xOffset = (this.pageXOffsets[index] || 0) + (isRightAligned ? 1 : 0);
        const yOffset = this.pageOffsets[index] || 0;
        const location = new OpenSeadragon.Point(xOffset, yOffset);
        const placement = isRightAligned ? OpenSeadragon.Placement.BOTTOM_RIGHT : OpenSeadragon.Placement.BOTTOM_LEFT;
        if (isNew)
        {
            this.viewer.addOverlay({ element, location, placement });
        }
        else
        {
            this.viewer.updateOverlay(element, location, placement);
        }
    }

    private clearPageOverlays(): void
    {
        this.clearOverlays(this.pageOverlayElements);
    }

    private addOrUpdateAnnotationOverlay(index: number): void
    {
        if (!this.viewer || !this.loadedItems.has(index))
        {
            return;
        }
        const canvasId = (this.tileSources[index] as any)?.canvasId;
        const annotations = typeof canvasId === "string" ? this.annotationData.get(canvasId) : undefined;
        let element = this.annotationOverlayElements.get(index);
        const isNew = !element;
        if (!annotations || annotations.length === 0)
        {
            if (element)
            {
                this.removeOverlay(element);
                element.remove();
                this.annotationOverlayElements.delete(index);
            }
            return;
        }
        if (!element)
        {
            element = document.createElement("div");
            element.className = "diva-annotation-overlay";
            this.annotationOverlayElements.set(index, element);
        }
        element.classList.toggle("is-hidden", !this.annotationsVisible);
        this.buildAnnotationOverlayContent(element, annotations);
        this.positionAnnotationOverlay(index, isNew);
    }

    private buildAnnotationOverlayContent(element: HTMLElement, annotations: ViewerAnnotation[]): void
    {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("preserveAspectRatio", "none");
        svg.setAttribute("width", "100%");
        svg.setAttribute("height", "100%");
        const tooltip = document.createElement("div");
        tooltip.className = "diva-annotation-tooltip";
        tooltip.setAttribute("role", "tooltip");
        tooltip.dir = "auto";
        annotations.forEach((annotation) => {
            const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
            group.setAttribute("data-annotation-id", annotation.id);
            group.setAttribute("tabindex", "0");
            group.classList.toggle("is-selected", annotation.id === this.selectedAnnotationId);
            if (annotation.text)
            {
                group.setAttribute("aria-label", annotation.text);
                let text: string | undefined;
                let preview: string | undefined;
                const showTooltip = (event?: MouseEvent): void => {
                    const bounds = element.getBoundingClientRect();
                    if (!this.annotationsVisible || !this.annotationSelectionEnabled)
                    {
                        tooltip.hidden = true;
                        return;
                    }
                    // Resolve once, on first interaction, rather than parsing
                    // every annotation body during overlay/layout construction.
                    text ??= annotationTooltipText(
                        annotation.bodies ?? [{ value: annotation.html || annotation.text }],
                        html => this.sanitizeAnnotationHtml(html),
                    );
                    preview ??= annotationTooltipPreview(text);
                    group.setAttribute("aria-label", text || "Annotation");
                    if (!preview)
                    {
                        tooltip.hidden = true;
                        return;
                    }
                    const x = event ? event.clientX - bounds.left : bounds.width / 2;
                    const y = event ? event.clientY - bounds.top : bounds.height / 2;
                    const viewport = this.getBoundingClientRect();
                    tooltip.textContent = preview;
                    tooltip.style.maxWidth = `min(36rem, ${Math.max(0, viewport.width - 16)}px)`;
                    tooltip.style.left = `${x}px`;
                    tooltip.style.top = `${y}px`;
                    tooltip.hidden = false;
                    // A multi-line preview above a pointer near the top edge
                    // must not disappear outside the visible viewer.
                    const previewBounds = tooltip.getBoundingClientRect();
                    const dx = Math.max(
                        viewport.left + 8 - previewBounds.left,
                        Math.min(0, viewport.right - 8 - previewBounds.right),
                    );
                    const dy = Math.max(
                        viewport.top + 8 - previewBounds.top,
                        Math.min(0, viewport.bottom - 8 - previewBounds.bottom),
                    );
                    if (dx !== 0)
                    {
                        tooltip.style.left = `${x + dx}px`;
                    }
                    if (dy !== 0)
                    {
                        tooltip.style.top = `${y + dy}px`;
                    }
                };
                group.addEventListener("mouseenter", showTooltip);
                group.addEventListener("mousemove", showTooltip);
                group.addEventListener("mouseleave", () => {
                    tooltip.hidden = true;
                });
                group.addEventListener("focus", () => showTooltip());
                group.addEventListener("blur", () => {
                    tooltip.hidden = true;
                });
            }
            group.addEventListener("click", (event) => {
                if (!this.annotationSelectionEnabled)
                {
                    return;
                }
                event.stopPropagation();
                this.openAnnotationPanel(annotation, group);
            });
            group.addEventListener("pointerup", (event) => {
                if (!this.annotationSelectionEnabled)
                {
                    return;
                }
                event.stopPropagation();
                this.openAnnotationPanel(annotation, group);
            });
            group.addEventListener("keydown", (event: KeyboardEvent) => {
                if (!this.annotationSelectionEnabled)
                {
                    return;
                }
                if (event.key === "Enter" || event.key === " ")
                {
                    event.preventDefault();
                    this.openAnnotationPanel(annotation, group);
                }
            });
            if (annotation.shape.kind === "rect")
            {
                const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
                rect.setAttribute("x", String(annotation.shape.x));
                rect.setAttribute("y", String(annotation.shape.y));
                rect.setAttribute("width", String(annotation.shape.width));
                rect.setAttribute("height", String(annotation.shape.height));
                rect.setAttribute("class", "diva-annotation-rect");
                group.appendChild(rect);
            }
            else if (annotation.shape.kind === "svg" && annotation.shape.value)
            {
                this.appendSanitizedSvg(group, annotation.shape.value);
            }
            svg.appendChild(group);
        });
        tooltip.hidden = true;
        element.replaceChildren(svg, tooltip);
    }

    private positionAnnotationOverlay(index: number, add = false): void
    {
        const element = this.annotationOverlayElements.get(index);
        if (!this.viewer || !element)
        {
            return;
        }
        // Image dimensions can become available after initial layout. Updating
        // the coordinate system does not require rebuilding selector content.
        element.querySelector("svg")?.setAttribute(
            "viewBox",
            `0 0 ${this.pageWidth(index)} ${this.pageHeightPixels(index)}`,
        );
        const tooltip = element.querySelector<HTMLElement>(".diva-annotation-tooltip");
        if (tooltip)
        {
            tooltip.hidden = true;
        }
        const location = new OpenSeadragon.Rect(
            this.pageXOffsets[index] || 0,
            this.pageOffsets[index] || 0,
            1,
            this.pageHeights[index] || 1,
        );
        if (add)
        {
            this.viewer.addOverlay({ element, location });
        }
        else
        {
            this.viewer.updateOverlay(element, location);
        }
    }

    private pageWidth(index: number): number
    {
        const item = this.loadedItems.get(index);
        return item?.source?.dimensions?.x || 1;
    }

    private pageHeightPixels(index: number): number
    {
        const item = this.loadedItems.get(index);
        return item?.source?.dimensions?.y || 1;
    }

    private appendSanitizedSvg(target: SVGElement, markup: string): void
    {
        const parsed = new DOMParser().parseFromString(markup, "image/svg+xml");
        const source = parsed.documentElement;
        const allowed = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "polygon", "polyline", "line"]);
        const attributes = new Set([
            "d",
            "points",
            "x",
            "y",
            "x1",
            "x2",
            "y1",
            "y2",
            "cx",
            "cy",
            "rx",
            "ry",
            "r",
            "width",
            "height",
            "fill",
            "fill-opacity",
            "fill-rule",
            "stroke",
            "stroke-width",
            "stroke-opacity",
            "stroke-linecap",
            "stroke-linejoin",
            "stroke-dasharray",
            "transform",
            "viewBox",
        ]);
        const copy = (node: Element, parent: Element): void => {
            const name = node.localName.toLowerCase();
            if (!allowed.has(name))
            {
                return;
            }
            const child = document.createElementNS("http://www.w3.org/2000/svg", name);
            if (name !== "svg" && name !== "g")
            {
                child.classList.add("diva-annotation-svg-shape");
            }
            Array.from(node.attributes).forEach((attribute) => {
                if (attributes.has(attribute.name))
                {
                    child.setAttribute(attribute.name, attribute.value);
                }
            });
            parent.appendChild(child);
            Array.from(node.children).forEach((next) => copy(next, child));
        };
        if (source.localName.toLowerCase() === "svg")
        {
            Array.from(source.children).forEach((child) => copy(child, target));
        }
    }

    private clearAnnotationOverlays(): void
    {
        this.closeAnnotationPanel();
        this.clearOverlays(this.annotationOverlayElements);
    }

    private removeOverlay(element: HTMLElement): void
    {
        try
        {
            this.viewer?.removeOverlay(element);
        }
        catch (_error)
        {
            /* already removed */
        }
    }

    private clearOverlays<T extends HTMLElement>(overlays: Map<number, T>): void
    {
        overlays.forEach((element) => {
            this.removeOverlay(element);
            element.remove();
        });
        overlays.clear();
    }

    private handleAnnotationCanvasClick(event: { position?: { x: number; y: number }; quick?: boolean }): void
    {
        if (
            !this.annotationSelectionEnabled || !this.annotationsVisible || !event.quick || !event.position
            || !this.container
        )
        {
            return;
        }
        const viewerBounds = this.container.getBoundingClientRect();
        const clientX = viewerBounds.left + event.position.x;
        const clientY = viewerBounds.top + event.position.y;

        // OpenSeadragon's event-catcher is above HTML overlays, so SVG element
        // click listeners are not reliable. Its canvas-click event is the
        // authoritative interaction point; hit-test the rendered annotation
        // groups at that point instead.
        for (const [index, element] of Array.from(this.annotationOverlayElements.entries()).reverse())
        {
            const canvasId = (this.tileSources[index] as any)?.canvasId;
            const annotations = typeof canvasId === "string" ? this.annotationData.get(canvasId) : undefined;
            if (!annotations)
            {
                continue;
            }
            const groups = Array.from(element.querySelectorAll<SVGGElement>("g[data-annotation-id]")).reverse();
            for (const group of groups)
            {
                const bounds = group.getBoundingClientRect();
                if (clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom)
                {
                    continue;
                }
                const annotation = annotations.find((candidate) => candidate.id === group.dataset.annotationId);
                if (annotation)
                {
                    this.openAnnotationPanel(annotation, group);
                    return;
                }
            }
        }
    }

    private openAnnotationPanel(annotation: ViewerAnnotation, annotationGroup?: SVGGElement): void
    {
        if (!this.container)
        {
            return;
        }
        this.panelAnnotation = annotation;
        this.selectedAnnotationId = annotation.id;
        this.annotationOverlayElements.forEach((element) => {
            element.querySelectorAll<SVGGElement>("g[data-annotation-id]").forEach((group) => {
                group.classList.toggle("is-selected", group.dataset.annotationId === annotation.id);
            });
        });
        this.emitCustomEvent("diva-annotation-select", { annotationId: annotation.id });
        if (!this.annotationPanel)
        {
            const panel = document.createElement("aside");
            panel.className = "diva-annotation-panel";
            panel.setAttribute("aria-label", "Annotation details");
            panel.addEventListener("click", (event) => event.stopPropagation());
            this.appendChild(panel);
            this.annotationPanel = panel;
        }
        this.annotationPanelIgnoreCloseUntil = performance.now() + 500;
        const close = document.createElement("button");
        close.type = "button";
        close.className = "diva-annotation-panel-close";
        close.setAttribute("aria-label", "Close annotation details");
        close.title = "Close";
        const closeIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        closeIcon.setAttribute("viewBox", "0 0 512 512");
        closeIcon.setAttribute("aria-hidden", "true");
        const closePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        closePath.setAttribute(
            "d",
            "M64 80c-8.8 0-16 7.2-16 16V416c0 8.8 7.2 16 16 16H448c8.8 0 16-7.2 16-16V96c0-8.8-7.2-16-16-16H64zM0 96C0 60.7 28.7 32 64 32H448c35.3 0 64 28.7 64 64V416c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64V96zm175 79c9.4-9.4 24.6-9.4 33.9 0l47 47 47-47c9.4-9.4 24.6-9.4 33.9 0s9.4 24.6 0 33.9l-47 47 47 47c9.4 9.4 9.4 24.6 0 33.9s-24.6 9.4-33.9 0l-47-47-47 47c-9.4 9.4-24.6 9.4-33.9 0s-9.4-24.6 0-33.9l47-47-47-47c-9.4-9.4-9.4-24.6 0-33.9z",
        );
        closeIcon.appendChild(closePath);
        close.appendChild(closeIcon);
        close.addEventListener("click", (event) => {
            event.stopPropagation();
            this.closeAnnotationPanel();
        });
        const content = document.createElement("div");
        content.className = "diva-annotation-panel-content";
        const extractUrl = this.annotationExtractUrl(annotation, annotationGroup);
        let imageLink: HTMLAnchorElement | null = null;
        if (extractUrl)
        {
            const previewControls = document.createElement("div");
            previewControls.className = "diva-annotation-panel-preview-controls";
            Object.assign(previewControls.style, {
                display: "flex",
                justifyContent: "flex-end",
                gap: "4px",
                margin: "0 0 4px",
            });
            const previewFrame = document.createElement("div");
            Object.assign(previewFrame.style, {
                position: "relative",
                maxWidth: "100%",
                margin: "0 auto 10px",
                border: "1px solid rgba(255, 255, 255, 0.2)",
            });
            const preview = document.createElement("img");
            Object.assign(preview.style, {
                position: "absolute",
                top: "50%",
                left: "50%",
                maxWidth: "none",
                transition: "transform 120ms ease-out",
            });
            preview.src = extractUrl;
            preview.alt = annotation.text ? `Image extract: ${annotation.text}` : "Annotation image extract";
            // A service can be temporarily unavailable or reject a browser image
            // request. In either case retain the annotation panel without an error.
            preview.addEventListener("error", () => {
                previewControls.remove();
                previewFrame.remove();
            });
            let rotation = 0;
            const updatePreviewLayout = (): void => {
                if (preview.naturalWidth <= 0 || preview.naturalHeight <= 0)
                {
                    return;
                }
                const largestSide = Math.min(content.clientWidth || 320, 320);
                const aspect = preview.naturalWidth / preview.naturalHeight;
                const baseWidth = aspect >= 1 ? largestSide : largestSide * aspect;
                const baseHeight = aspect >= 1 ? largestSide / aspect : largestSide;
                const isQuarterTurn = Math.abs(Math.round(rotation / 90)) % 2 === 1;
                previewFrame.style.width = `${isQuarterTurn ? baseHeight : baseWidth}px`;
                previewFrame.style.height = `${isQuarterTurn ? baseWidth : baseHeight}px`;
                preview.style.width = `${baseWidth}px`;
                preview.style.height = `${baseHeight}px`;
                preview.style.transform = `translate(-50%, -50%) rotate(${rotation}deg)`;
            };
            const rotate = (degrees: number): void => {
                // Keep the signed angle rather than normalizing it into
                // 0–359: 270deg would animate clockwise from 0deg.
                rotation += degrees;
                updatePreviewLayout();
            };
            preview.addEventListener("load", updatePreviewLayout);
            const rotateCounterClockwise = document.createElement("button");
            rotateCounterClockwise.type = "button";
            rotateCounterClockwise.className = "diva-annotation-panel-rotate";
            rotateCounterClockwise.textContent = "↺";
            rotateCounterClockwise.setAttribute("aria-label", "Rotate image counter-clockwise 90 degrees");
            rotateCounterClockwise.addEventListener("click", () => rotate(-90));
            previewControls.appendChild(rotateCounterClockwise);
            previewFrame.appendChild(preview);
            imageLink = document.createElement("a");
            imageLink.className = "diva-annotation-panel-image-link";
            imageLink.href = extractUrl;
            imageLink.target = "_blank";
            imageLink.rel = "noopener noreferrer";
            imageLink.textContent = extractUrl;
            imageLink.setAttribute("aria-label", "Open the IIIF Image API extract");
            content.append(previewControls, previewFrame);
            window.requestAnimationFrame(updatePreviewLayout);
        }
        // Parse each body in isolation: malformed markup in one fragment must
        // not consume later bodies. Explicit plain text is never parsed as HTML.
        for (const body of annotation.bodies ?? [{ value: annotation.html || annotation.text }])
        {
            const section = document.createElement("div");
            section.className = "diva-annotation-body";
            section.dir = "auto";
            if (body.language)
            {
                section.lang = body.language;
            }
            if (isPlainTextBody(body))
            {
                section.style.whiteSpace = "pre-wrap";
                section.textContent = body.value;
            }
            else
            {
                section.appendChild(this.sanitizeAnnotationHtml(body.value));
            }
            content.appendChild(section);
        }
        if (imageLink)
        {
            content.appendChild(imageLink);
        }
        const panel = this.annotationPanel;
        panel.replaceChildren(close, content);
        panel.hidden = false;
        close.focus();
    }

    private annotationExtractUrl(annotation: ViewerAnnotation, annotationGroup?: SVGGElement): string | null
    {
        if (!annotation.imageService)
        {
            return null;
        }
        let region: { x: number; y: number; width: number; height: number } | null = null;
        if (annotation.shape.kind === "rect")
        {
            const { x, y, width, height } = annotation.shape;
            if (
                [x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))
                && width! > 0 && height! > 0
            )
            {
                region = { x: x!, y: y!, width: width!, height: height! };
            }
        }
        else if (annotation.shape.kind === "svg" && annotationGroup)
        {
            const overlay = annotationGroup.closest(".diva-annotation-overlay");
            const svg = overlay?.querySelector("svg");
            if (svg)
            {
                const shapeBounds = annotationGroup.getBoundingClientRect();
                const svgBounds = svg.getBoundingClientRect();
                const viewBox = svg.viewBox.baseVal;
                if (
                    shapeBounds.width > 0 && shapeBounds.height > 0 && svgBounds.width > 0 && svgBounds.height > 0
                    && viewBox.width > 0 && viewBox.height > 0
                )
                {
                    region = {
                        x: viewBox.x + ((shapeBounds.left - svgBounds.left) / svgBounds.width) * viewBox.width,
                        y: viewBox.y + ((shapeBounds.top - svgBounds.top) / svgBounds.height) * viewBox.height,
                        width: (shapeBounds.width / svgBounds.width) * viewBox.width,
                        height: (shapeBounds.height / svgBounds.height) * viewBox.height,
                    };
                }
            }
        }
        else if (annotation.shape.kind === "svg" && annotation.shape.value)
        {
            region = this.svgBoundingRegion(annotation.shape.value);
        }
        if (!region && annotation.shape.kind === "svg" && annotation.shape.value)
        {
            region = this.svgBoundingRegion(annotation.shape.value);
        }
        if (!region)
        {
            return null;
        }
        return iiifImageRegionUrl(annotation.imageService, region);
    }

    private svgBoundingRegion(markup: string): { x: number; y: number; width: number; height: number } | null
    {
        if (!document.body)
        {
            return null;
        }
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
        svg.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;left:-10000px;top:-10000px;";
        svg.appendChild(group);
        this.appendSanitizedSvg(group, markup);
        document.body.appendChild(svg);
        try
        {
            const bounds = group.getBBox();
            return bounds.width > 0 && bounds.height > 0
                ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
                : null;
        }
        catch (_error)
        {
            return null;
        }
        finally
        {
            svg.remove();
        }
    }

    private closeAnnotationPanel(): void
    {
        this.panelAnnotation = null;
        if (this.annotationPanel)
        {
            this.annotationPanel.hidden = true;
            this.annotationPanel.replaceChildren();
        }
    }

    private sanitizeAnnotationHtml(markup: string): DocumentFragment
    {
        const template = document.createElement("template");
        template.innerHTML = markup;
        const allowedTags = new Set([
            "div",
            "p",
            "br",
            "em",
            "i",
            "strong",
            "b",
            "a",
            "ul",
            "ol",
            "li",
            "dl",
            "dt",
            "dd",
            "span",
            "img",
        ]);
        const safeUrl = (value: string): boolean => {
            const normalized = value.trim().toLowerCase();
            return /^(https?:|mailto:|tel:|\/|\.\/|\.\.\/|#|\?)/.test(normalized) || !normalized.includes(":");
        };
        const copy = (node: Node, parent: Node): void => {
            if (node.nodeType === Node.TEXT_NODE)
            {
                parent.appendChild(document.createTextNode(node.textContent || ""));
                return;
            }
            if (!(node instanceof Element))
            {
                return;
            }
            const tag = node.localName.toLowerCase();
            if (!allowedTags.has(tag))
            {
                Array.from(node.childNodes).forEach((child) => copy(child, parent));
                return;
            }
            const element = document.createElement(tag);
            const direction = node.getAttribute("dir")?.toLowerCase();
            if (direction === "ltr" || direction === "rtl" || direction === "auto")
            {
                element.setAttribute("dir", direction);
            }
            const language = node.getAttribute("lang");
            if (language)
            {
                element.setAttribute("lang", language);
            }
            if (tag === "a")
            {
                const href = node.getAttribute("href");
                if (href && safeUrl(href))
                {
                    element.setAttribute("href", href);
                }
                element.setAttribute("target", "_blank");
                element.setAttribute("rel", "noopener noreferrer");
            }
            if (tag === "img")
            {
                const src = node.getAttribute("src");
                if (src && safeUrl(src))
                {
                    element.setAttribute("src", src);
                }
                const alt = node.getAttribute("alt");
                if (alt)
                {
                    element.setAttribute("alt", alt);
                }
            }
            parent.appendChild(element);
            Array.from(node.childNodes).forEach((child) => copy(child, element));
        };
        const result = document.createDocumentFragment();
        Array.from(template.content.childNodes).forEach((node) => copy(node, result));
        return result;
    }

    private ensureScrollPlane(): void
    {
        if (!this.viewer || this.pageOffsets.length === 0)
        {
            return;
        }

        const totalHeight = this.getTotalHeight();
        const layoutWidth = this.isSpreadMode() ? 2 : 1;
        if (this.scrollPlaneItem)
        {
            this.scrollPlaneItem.setPosition(new OpenSeadragon.Point(0, 0), true);
            this.scrollPlaneItem.setWidth(layoutWidth, true);
            this.scrollPlaneItem.setHeight(totalHeight, true);
            return;
        }

        const svg =
            `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="100%" height="100%" fill="transparent"/></svg>`;
        const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
        this.viewer.addTiledImage({
            tileSource: { type: "image", url },
            x: 0,
            y: 0,
            width: layoutWidth,
            success: (event: any) => {
                const item = event.item;
                item.setOpacity(0);
                item.setPosition(new OpenSeadragon.Point(0, 0), true);
                item.setWidth(layoutWidth, true);
                item.setHeight(totalHeight, true);
                this.scrollPlaneItem = item;
            },
        });
    }

    private clearScrollPlane(): void
    {
        if (!this.viewer || !this.scrollPlaneItem)
        {
            return;
        }

        this.viewer.world.removeItem(this.scrollPlaneItem);
        this.scrollPlaneItem = null;
    }

    private indicesForRange(start: number, end: number): [number, number] | null
    {
        if (this.pageOffsets.length === 0)
        {
            return null;
        }

        const startIndex = this.findIndexForOffset(start);
        const endIndex = this.getRowEndIndex(this.findIndexForOffset(end));
        return [startIndex, endIndex];
    }

    private findIndexForOffset(offset: number): number
    {
        let low = 0;
        let high = this.pageOffsets.length - 1;

        while (low <= high)
        {
            const mid = Math.floor((low + high) / 2);
            const midOffset = this.pageOffsets[mid];
            const midHeight = this.pageRowHeights[mid] || this.pageHeights[mid] || 1;
            if (offset < midOffset)
            {
                high = mid - 1;
            }
            else if (offset > midOffset + midHeight)
            {
                low = mid + 1;
            }
            else
            {
                return this.getRowStartIndex(mid);
            }
        }

        if (low >= this.pageOffsets.length)
        {
            return this.pageOffsets.length - 1;
        }

        const clamped = Math.max(0, low);
        return this.getRowStartIndex(clamped);
    }

    public scrollToOffset(offset: number): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const bounds = viewport.getBounds(true);
        const width = this.isSpreadMode() ? 2 : 1;
        const rect = new OpenSeadragon.Rect(0, offset, width, bounds.height);

        viewport.fitBounds(rect, true);
    }

    private positionInitialViewport(index: number): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }
        const targetTop = this.pageOffsets[index] || 0;
        const targetHeight = this.pageRowHeights[index] || this.pageHeights[index] || 1;
        const top = Math.max(0, targetTop - (targetHeight * 1.5));
        const bottom = targetTop + (targetHeight * 2.5);
        const width = this.isSpreadMode() ? 2 : 1;
        viewport.fitBounds(new OpenSeadragon.Rect(0, top, width, bottom - top), true);
    }

    public scrollToIndex(index: number): void
    {
        if (index < 0 || index >= this.tileSources.length || index >= this.pageOffsets.length)
        {
            return;
        }

        const offset = this.pageOffsets[index];
        this.scrollToOffset(offset);
        this.targetIndex = index;
        this.ensurePageLoaded(index);
        this.lastReportedIndex = index;
        this.emitCustomEvent("diva-page-change", { index });
    }

    public getVisiblePageIndexes(): number[]
    {
        if (this.pageOffsets.length === 0)
        {
            return [];
        }
        const index = this.lastReportedIndex ?? 0;
        const start = this.getRowStartIndex(index);
        const end = this.getRowEndIndex(start);
        return Array.from({ length: end - start + 1 }, (_value, offset) => start + offset);
    }

    public isPageLoaded(index: number, sourceId: string, resourceId: string): boolean
    {
        return this.resourceId === resourceId && this.tileSources[index]?.sourceId === sourceId
            && this.loadedIndexes.has(index);
    }

    public next(): void
    {
        const visible = this.getVisiblePageIndexes();
        if (visible.length === 0)
        {
            return;
        }
        const nextIndex = this.getRowEndIndex(visible[0]) + 1;
        if (nextIndex < this.tileSources.length)
        {
            this.scrollToIndex(nextIndex);
        }
    }

    public previous(): void
    {
        const visible = this.getVisiblePageIndexes();
        if (visible.length === 0 || visible[0] === 0)
        {
            return;
        }
        this.scrollToIndex(this.getRowStartIndex(visible[0] - 1));
    }

    public async fitToPage(index: number): Promise<void>
    {
        this.scrollToIndex(index);
        const item = await this.waitForPage(index);
        this.viewer?.viewport.fitBounds(item.getBounds(), false);
        this.viewer?.viewport.applyConstraints();
    }

    public async zoomToRegion(index: number, region: DivaRegion, options: ZoomToRegionOptions = {}): Promise<void>
    {
        this.scrollToIndex(index);
        const item = await this.waitForPage(index);
        const padding = options.padding ?? 0.05;
        const padded = {
            x: region.x - (region.width * padding),
            y: region.y - (region.height * padding),
            width: region.width * (1 + (padding * 2)),
            height: region.height * (1 + (padding * 2)),
        };
        const bounds = item.imageToViewportRectangle(padded.x, padded.y, padded.width, padded.height);
        // OSD's immediate fit emits pan before zoom. Clamping that intermediate
        // pan uses the old scale and can move the requested region offscreen.
        const wasClamping = this.isClamping;
        if (options.immediately === true)
        {
            this.isClamping = true;
        }
        try
        {
            this.viewer?.viewport.fitBounds(bounds, options.immediately === true);
        }
        finally
        {
            this.isClamping = wasClamping;
        }
        this.handleViewportChange();
        this.viewer?.viewport.applyConstraints();
    }

    public setZoomLevel(zoom: number): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const center = viewport.getCenter(true);
        viewport.zoomTo(zoom, center, false);
        viewport.applyConstraints();
    }

    public zoomBy(factor: number): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const center = viewport.getCenter(true);
        viewport.zoomBy(factor, center, false);
        viewport.applyConstraints();
    }

    private handleDoubleClick(event: MouseEvent): void
    {
        event.preventDefault();

        const viewer = this.viewer;
        if (!viewer?.viewport)
        {
            return;
        }

        const viewport = viewer.viewport;
        // matches the factor set in the elm config.
        const zoomBy = event.shiftKey ? ZOOM_OUT_FACTOR : ZOOM_IN_FACTOR;
        const bounds = viewer.container.getBoundingClientRect();
        const webPoint = new OpenSeadragon.Point(event.clientX - bounds.left, event.clientY - bounds.top);
        const viewportPoint = viewport.pointFromPixel(webPoint, true);
        const nextZoom = viewport.getZoom() * zoomBy;

        viewport.zoomTo(nextZoom, viewportPoint, false);
        viewport.applyConstraints();
    }

    private handleWheel(event: WheelEvent): void
    {
        if (!this.container)
        {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const rect = this.container.getBoundingClientRect();
        const deltaY = event.deltaY || 0;
        const speed = 0.75;
        const panY = rect.height > 0 ? (deltaY / rect.height) * speed : 0;

        const center = viewport.getCenter(true);
        const nextCenter = new OpenSeadragon.Point(center.x, center.y + panY);

        viewport.panTo(nextCenter, true);
        this.clampTop();
        this.clampBottom();
        this.maybeEmitPageChange();
    }

    private lockHorizontalPan(): void
    {
        if (!this.isViewportInitialized)
        {
            return;
        }

        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const center = viewport.getCenter(true);
        viewport.panTo(new OpenSeadragon.Point(this.getCenterX(), center.y), true);
        viewport.applyConstraints();
    }

    private recenterAfterFit(): void
    {
        if (!this.viewer)
        {
            return;
        }

        const handler = () => {
            if (this.viewer)
            {
                this.viewer.removeHandler("animation-finish", handler);
            }
            this.recenterBoundsX();
        };

        if (typeof this.viewer.addOnceHandler == "function")
        {
            this.viewer.addOnceHandler("animation-finish", handler);
        }
        else
        {
            this.viewer.addHandler("animation-finish", handler);
        }
    }

    private recenterBoundsX(): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const center = viewport.getCenter(true);
        const targetX = this.getCenterX();
        if (Math.abs(center.x - targetX) < 0.0005)
        {
            return;
        }

        viewport.panTo(new OpenSeadragon.Point(targetX, center.y), true);
        viewport.applyConstraints();
    }

    private clampTop(viewport?: OpenSeadragonType.Viewport): void
    {
        const vp = viewport ?? this.viewer?.viewport;
        if (!vp)
        {
            return;
        }

        const bounds = vp.getBounds(true);
        const topPadding = this.getTopPaddingViewport(bounds.height);
        const minTop = -topPadding;
        if (bounds.y >= minTop)
        {
            return;
        }

        const clampedCenterY = (bounds.height / 2) + minTop;
        this.isClamping = true;
        vp.panTo(new OpenSeadragon.Point(vp.getCenter(false).x, clampedCenterY), true);
        vp.applyConstraints();
        this.isClamping = false;
    }

    private clampBottom(viewport?: OpenSeadragonType.Viewport): void
    {
        const vp = viewport ?? this.viewer?.viewport;
        if (!vp)
        {
            return;
        }

        if (this.pageOffsets.length === 0)
        {
            return;
        }

        const totalHeight = this.getTotalHeight();

        const bounds = vp.getBounds(true);
        const containerHeight = this.container?.getBoundingClientRect().height || 1;
        const paddingViewport = (20 / containerHeight) * bounds.height;
        const maxBottom = totalHeight + paddingViewport;

        const bottomEdge = bounds.y + bounds.height;

        if (bottomEdge <= maxBottom)
        {
            return;
        }

        const clampedCenterY = maxBottom - bounds.height / 2;
        this.isClamping = true;
        vp.panTo(new OpenSeadragon.Point(vp.getCenter(false).x, clampedCenterY), true);
        vp.applyConstraints();
        this.isClamping = false;
    }

    private maybeEmitPageChange(viewport?: OpenSeadragonType.Viewport): void
    {
        if (this.suppressPageChange || this.isScrollbarDragging)
        {
            return;
        }
        if (this.pageOffsets.length === 0)
        {
            return;
        }

        const vp = viewport ?? this.viewer?.viewport;
        if (!vp)
        {
            return;
        }

        const center = vp.getCenter(true);
        const index = this.findIndexForOffset(center.y);
        if (this.lastReportedIndex === index)
        {
            return;
        }

        this.lastReportedIndex = index;
        this.emitCustomEvent("diva-page-change", { index });
    }

    private emitPageChangeInstant(): void
    {
        if (this.pageOffsets.length === 0)
        {
            return;
        }

        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const center = viewport.getCenter(true);
        const index = this.findIndexForOffset(center.y);
        this.lastReportedIndex = index;
        this.emitCustomEvent("diva-page-change", { index, instant: true });
    }

    private flushInitialPageChange(): void
    {
        if (this.pageOffsets.length === 0)
        {
            this.suppressPageChange = false;
            return;
        }

        if (!this.viewer || !this.viewer.viewport)
        {
            return;
        }

        const center = this.viewer.viewport.getCenter(true);
        const index = this.findIndexForOffset(center.y);
        this.lastReportedIndex = index;
        this.suppressPageChange = false;
        this.emitCustomEvent("diva-page-change", { index });
    }

    private maybeEmitZoomChange(viewport?: OpenSeadragonType.Viewport): void
    {
        if (this.suppressZoomChange)
        {
            return;
        }
        const vp = viewport ?? this.viewer?.viewport;
        if (!vp)
        {
            return;
        }

        const zoom = vp.getZoom(true);
        if (this.lastReportedZoom !== null && Math.abs(this.lastReportedZoom - zoom) < 0.0001)
        {
            return;
        }

        this.lastReportedZoom = zoom;
        this.emitCustomEvent("diva-zoom-change", { zoom });
    }

    private flushInitialZoomChange(): void
    {
        const viewport = this.viewer?.viewport;
        if (!viewport)
        {
            return;
        }

        const zoom = viewport.getZoom(true);
        this.lastReportedZoom = zoom;
        this.suppressZoomChange = false;
        this.emitCustomEvent("diva-zoom-change", { zoom });
    }

    private alignTopAfterFit(index: number): void
    {
        if (!this.viewer)
        {
            return;
        }

        const viewport = this.viewer.viewport;
        if (!viewport)
        {
            return;
        }

        const bounds = viewport.getBounds(true);
        const topPadding = this.getTopPaddingViewport(bounds.height);
        const targetTop = (this.pageOffsets[index] || 0) - topPadding;
        if (Math.abs(bounds.y - targetTop) < 0.0005)
        {
            return;
        }

        const center = viewport.getCenter(true);
        viewport.panTo(new OpenSeadragon.Point(center.x, (bounds.height / 2) + targetTop), true);
        viewport.applyConstraints();
    }

    private getTopPaddingViewport(viewportHeight: number): number
    {
        const containerHeight = this.container?.getBoundingClientRect().height || 1;
        return (PAGE_LABEL_TOP_PADDING_PX / containerHeight) * viewportHeight;
    }

    private resetLoadingState(): void
    {
        if (this.loadingTimer !== null)
        {
            window.clearTimeout(this.loadingTimer);
            this.loadingTimer = null;
        }
        this.isLoading = false;
        this.emitCustomEvent("diva-loading-change", { loading: false });
    }

    private updateLoadingState(): void
    {
        const shouldLoad = this.loadingIndexes.size > 0;

        if (shouldLoad)
        {
            if (this.isLoading || this.loadingTimer !== null)
            {
                return;
            }
            this.loadingTimer = window.setTimeout(() => {
                this.loadingTimer = null;
                if (this.loadingIndexes.size > 0 && !this.isLoading)
                {
                    this.isLoading = true;
                    this.emitCustomEvent("diva-loading-change", { loading: true });
                }
            }, 300);
            return;
        }

        if (this.loadingTimer !== null)
        {
            window.clearTimeout(this.loadingTimer);
            this.loadingTimer = null;
        }

        if (this.isLoading)
        {
            this.isLoading = false;
            this.emitCustomEvent("diva-loading-change", { loading: false });
        }
    }

    private applyLayoutChange(next: { mode?: "single" | "spread" | "spread-shift"; direction?: "ltr" | "rtl" }): void
    {
        const nextMode = next.mode ?? this.layoutMode;
        const nextDirection = next.direction ?? this.viewingDirection;
        if (this.layoutMode === nextMode && this.viewingDirection === nextDirection)
        {
            return;
        }

        let anchorIndex: number | null = null;
        const viewport = this.viewer?.viewport;
        if (viewport && this.pageOffsets.length > 0)
        {
            const bounds = viewport.getBounds(true);
            const anchorOffset = bounds.y + (bounds.height * 0.5);
            anchorIndex = this.findIndexForOffset(anchorOffset);
        }
        else if (this.lastReportedIndex !== null)
        {
            anchorIndex = this.lastReportedIndex;
        }

        this.layoutMode = nextMode;
        this.viewingDirection = nextDirection;
        this.buildOffsets();
        this.updateLoadedItemPositions();
        this.ensureScrollPlane();

        if (anchorIndex !== null)
        {
            const clampedAnchor = Math.max(0, Math.min(anchorIndex, this.pageOffsets.length - 1));
            this.scrollToIndex(clampedAnchor);
        }
        else
        {
            this.lockHorizontalPan();
            this.recenterAfterFit();
        }

        this.maybeLoadMore();
    }

    private emitCustomEvent(name: string, detail: Record<string, any>): void
    {
        this.dispatchEvent(new CustomEvent(name, { detail }));
    }

    private getCenterX(): number
    {
        return this.isSpreadMode() ? 1 : 0.5;
    }

    private isSingleCanvasLayout(): boolean
    {
        return this.tileSources.length === 1 && this.pageOffsets.length === 1;
    }

    private getTotalHeight(): number
    {
        const lastIndex = this.pageOffsets.length - 1;
        return this.pageOffsets[lastIndex] + (this.pageRowHeights[lastIndex] || 1);
    }

    private getRowBounds(index: number): OpenSeadragonType.Rect
    {
        const yOffset = this.pageOffsets[index] || 0;
        const rowHeight = this.pageRowHeights[index] || this.pageHeights[index] || 1;
        const width = this.isSpreadMode() ? 2 : 1;
        return new OpenSeadragon.Rect(0, yOffset, width, rowHeight);
    }

    private isSpreadMode(): boolean
    {
        return this.layoutMode !== "single";
    }

    private getRowStartIndex(index: number): number
    {
        if (!this.isSpreadMode())
        {
            return index;
        }

        if (this.layoutMode === "spread-shift")
        {
            if (index === 0)
            {
                return 0;
            }
            return index % 2 === 1 ? index : index - 1;
        }

        return index - (index % 2);
    }

    private getRowEndIndex(startIndex: number): number
    {
        const maxIndex = this.pageOffsets.length - 1;
        if (!this.isSpreadMode())
        {
            return startIndex;
        }

        if (this.layoutMode === "spread-shift" && startIndex === 0)
        {
            return 0;
        }

        return Math.min(startIndex + 1, maxIndex);
    }

    private createScrollbar(): void
    {
        if (!this.container)
        {
            return;
        }

        this.scrollbarTrack = document.createElement("div");
        this.scrollbarTrack.className = "diva-scrollbar-track";

        this.scrollbarThumb = document.createElement("div");
        this.scrollbarThumb.className = "diva-scrollbar-thumb";

        this.scrollbarTrack.appendChild(this.scrollbarThumb);
        this.container.appendChild(this.scrollbarTrack);

        this.setupScrollbarDrag();
        this.setupScrollbarTrackClick();
    }

    private updateScrollbar(): void
    {
        if (!this.viewer || !this.scrollbarThumb || !this.scrollbarTrack)
        {
            return;
        }

        if (this.pageOffsets.length === 0)
        {
            return;
        }

        const bounds = this.viewer.viewport.getBounds(true);
        const trackHeight = this.scrollbarTrack.clientHeight;

        const totalHeight = this.getTotalHeight();
        const viewportHeight = bounds.height;
        const scrollTop = bounds.y;

        const thumbHeight = Math.max(30, (viewportHeight / totalHeight) * trackHeight);

        const maxScroll = totalHeight - viewportHeight;
        const scrollProgress = maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0;
        const thumbTop = scrollProgress * (trackHeight - thumbHeight);

        this.scrollbarThumb.style.height = `${thumbHeight}px`;
        this.scrollbarThumb.style.top = `${Math.max(0, thumbTop)}px`;
    }

    private setupScrollbarDrag(): void
    {
        if (!this.scrollbarThumb || !this.scrollbarTrack)
        {
            return;
        }

        let isDragging = false;
        let startY = 0;
        let startThumbTop = 0;

        const onMouseDown = (e: MouseEvent): void => {
            isDragging = true;
            this.isScrollbarDragging = true;
            startY = e.clientY;
            startThumbTop = this.scrollbarThumb?.offsetTop || 0;
            e.preventDefault();
            e.stopPropagation();
        };

        const onMouseMove = (e: MouseEvent): void => {
            if (!isDragging || !this.scrollbarTrack || !this.scrollbarThumb || !this.viewer)
            {
                return;
            }

            const deltaY = e.clientY - startY;
            const newThumbTop = startThumbTop + deltaY;
            const trackHeight = this.scrollbarTrack.clientHeight;
            const thumbHeight = this.scrollbarThumb.clientHeight;

            const clampedThumbTop = Math.max(0, Math.min(newThumbTop, trackHeight - thumbHeight));
            const scrollProgress = (trackHeight - thumbHeight) > 0 ? clampedThumbTop / (trackHeight - thumbHeight) : 0;

            const totalHeight = this.getTotalHeight();
            const viewportHeight = this.viewer.viewport.getBounds(true).height;
            const maxScroll = totalHeight - viewportHeight;
            const newScrollY = scrollProgress * maxScroll;

            const center = this.viewer.viewport.getCenter(true);
            this.viewer.viewport.panTo(new OpenSeadragon.Point(center.x, newScrollY + (viewportHeight / 2)), true);
        };

        const onMouseUp = (): void => {
            if (isDragging)
            {
                isDragging = false;
                this.isScrollbarDragging = false;
                this.emitPageChangeInstant();
            }
        };

        this.scrollbarMouseMove = onMouseMove;
        this.scrollbarMouseUp = onMouseUp;
        this.scrollbarThumb.addEventListener("mousedown", onMouseDown);
        document.addEventListener("mousemove", onMouseMove);
        document.addEventListener("mouseup", onMouseUp);
    }

    private setupScrollbarTrackClick(): void
    {
        if (!this.scrollbarTrack)
        {
            return;
        }

        this.scrollbarTrack.addEventListener("click", (e: MouseEvent) => {
            if (e.target === this.scrollbarThumb || !this.viewer)
            {
                return;
            }

            const rect = this.scrollbarTrack?.getBoundingClientRect();
            if (!rect)
            {
                return;
            }

            const clickY = e.clientY - rect.top;
            const trackHeight = rect.height;

            const scrollProgress = Math.max(0, Math.min(1, clickY / trackHeight));

            const totalHeight = this.getTotalHeight();
            const viewportHeight = this.viewer.viewport.getBounds(true).height;
            const maxScroll = totalHeight - viewportHeight;
            const newScrollY = scrollProgress * maxScroll;

            const center = this.viewer.viewport.getCenter(true);
            this.viewer.viewport.panTo(new OpenSeadragon.Point(center.x, newScrollY + (viewportHeight / 2)), true);
        });
    }
}

customElements.define("diva-lazy-image", DivaLazyImage);
customElements.define("osd-viewer", OsdViewer);
