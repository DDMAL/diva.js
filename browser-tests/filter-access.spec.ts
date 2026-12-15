import {expect, test} from "@playwright/test";
import {installOptimizationRoutes, optimizationManifest, optimizationOrigin} from "./helpers/optimization-fixtures";

test("restores the original control states after consecutive non-CORS pages", async ({page}, testInfo) => {
    await installOptimizationRoutes(page);
    const manifest = optimizationManifest("filter-access", 4);
    manifest.items[2].items[0].items[0].body = {
        id : `${optimizationOrigin}/optimization/filter-access/second-static.png`,
        type : "Image", width : 64, height : 128
    };
    const manifestUrl = `${optimizationOrigin}/optimization/filter-access/manifest`;
    await page.route(manifestUrl, (route) => route.fulfill({json : manifest}));
    const osd = (testInfo.project.metadata.osdVersion as string).startsWith("5") ? "5" : "6";
    await page.goto(`/testing/auth-harness.html?manifest=${encodeURIComponent(manifestUrl)}&osd=${osd}&bundle=production&staticImageCorsPolicy=none&initialPage=0`);
    await page.waitForFunction(() => Boolean((window as any).diva));
    await page.evaluate(async () => {
        const diva = (window as any).diva;
        await diva.ready;
        await diva.goToPage(0);
    });
    await page.getByRole("button", {name : "Page View", exact : true}).click();
    await expect.poll(() => page.evaluate(() => (window as any).diva.filterViewer?.world.getItemCount())).toBe(1);

    const save = page.getByRole("button", {name : "Save view", exact : true});
    const filter = page.getByRole("button", {name : "Import / Export Filter Settings", exact : true});
    const disabledFilter = page.getByRole("button", {name : "Colour Adjust", exact : true});
    const warning = page.locator(".diva-filter-access-warning");
    await expect(save).toBeEnabled();
    await expect(filter).toBeEnabled();
    // Simulate an independently disabled control before the CORS restriction applies.
    await disabledFilter.evaluate((button: HTMLButtonElement) => { button.disabled = true; });

    await page.evaluate(() => (window as any).diva.goToPage(2));
    await expect.poll(() => page.evaluate(() => (window as any).diva.currentFilterSourceKey)).toContain("/second-static.png");
    await expect(warning).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(filter).toBeDisabled();

    await page.getByRole("button", {name : "Next Page", exact : true}).click();
    await expect.poll(() => page.evaluate(() => (window as any).diva.currentFilterSourceKey)).toContain("/static.png");
    await expect(save).toBeDisabled();
    await expect(filter).toBeDisabled();

    await page.evaluate(() => (window as any).diva.goToPage(1));
    await expect(warning).toHaveCount(0);
    await expect(save).toBeEnabled();
    await expect(filter).toBeEnabled();
    await expect(disabledFilter).toBeDisabled();
});
