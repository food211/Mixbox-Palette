// node tests/engine-upgrade.cjs
// Real-browser check of the engine upgrade (KM straight-pigment canvas, push smudge,
// wet smudge, watercolor turn, storage format, engine switch, resize, PS import).
// Serves this checkout on a random local port; never contacts production.
// PLAYWRIGHT_MODULE: path to a playwright(-core) entry (default 'playwright');
// CHROMIUM_PATH: a Chromium / Edge executable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.json': 'application/json' };

const server = http.createServer((req, res) => {
    const file = decodeURIComponent(new URL(req.url, 'http://x').pathname).slice(1) || 'app.html';
    if (file === 'favicon.ico') { res.writeHead(204); return res.end(); }
    const full = path.join(root, file);
    if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end(); }
    let data = fs.readFileSync(full);
    // Analytics and the announcement fetch stay off in tests.
    if (file === 'js/announcer.js') data = Buffer.from('window.Announcer = {init(){}, checkUpdate(){}};');
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
});

async function loadPlaywright() {
    const spec = process.env.PLAYWRIGHT_MODULE;
    const mod = spec ? await import(pathToFileURL(path.resolve(spec)).href) : require('playwright');
    return mod.chromium || mod.default.chromium;
}

const ready = page => page.waitForFunction(() => typeof painter !== 'undefined' && painter &&
    painter.getHistoryLength() > 0 && document.querySelector('#paletteDropdown button'), null, { timeout: 30000 })
    .then(() => page.waitForTimeout(500));

async function canvasBox(page) { return page.locator('#mixCanvas').boundingBox(); }

// Drags the real pointer through canvas-pixel points with the given tool and brush.
async function stroke(page, points, { tool = 'brush', brush = 'circle', color = '#b01818', size = 24 } = {}) {
    await page.evaluate(({ tool, brush, color, size }) => {
        if (currentTool !== tool) document.getElementById(tool === 'smudge' ? 'smudgeBtn' : 'brushBtn').click();
        currentBrush = { type: brush, image: null };
        if (tool === 'brush') toolStates.brush.brushType = brush;
        painter.setWetPaperActive(getCurrentMode() === 'watercolor');
        foregroundColor = color; currentBrushColor = color;
        brushSize = size;
    }, { tool, brush, color, size });
    const box = await canvasBox(page);
    const { w, h } = await page.evaluate(() => ({ w: mixCanvas.width, h: mixCanvas.height }));
    const to = ([x, y]) => [box.x + x * box.width / w, box.y + y * box.height / h];
    await page.mouse.move(...to(points[0]));
    await page.mouse.down();
    for (let i = 1; i < points.length; i++) {
        const [ax, ay] = points[i - 1], [bx, by] = points[i];
        const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 6));
        for (let k = 1; k <= n; k++) {
            await page.mouse.move(...to([ax + (bx - ax) * k / n, ay + (by - ay) * k / n]));
            await page.waitForTimeout(8);
        }
    }
    await page.mouse.up();
    await page.waitForTimeout(400);
}

const display = (page, x, y) => page.evaluate(([x, y]) => painter.readPixelByte(x, y), [x, y]);
const raw = (page, x, y, w = 1, h = 1) => page.evaluate(([x, y, w, h]) => Array.from(painter.readPixelRegion(x, y, w, h)), [x, y, w, h]);
const isWhite = p => p.r > 250 && p.g > 250 && p.b > 250;
const near = (a, b, tol) => Math.abs(a.r - b.r) <= tol && Math.abs(a.g - b.g) <= tol && Math.abs(a.b - b.b) <= tol;

async function main() {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/app.html`;
    const chromium = await loadPlaywright();
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined,
        args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-proxy-server'] });
    const results = [];
    const check = (name, fn) => results.push([name, fn]);
    try {
        const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1100, height: 1000 } });
        // A returning user: no onboarding tour, KM engine.
        await context.addInitScript(() => {
            if (!localStorage.getItem('test_seeded')) {
                localStorage.setItem('test_seeded', '1');
                localStorage.setItem('mixbox_engine', 'km');
                localStorage.setItem('onboarding_v1', JSON.stringify({ done: true }));
            }
        });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push('pageerror: ' + e.message));
        page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
        page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss(); });
        await page.goto(url);
        await ready(page);

        // ── KM: straight pigment over paper ──
        assert.equal(await page.evaluate(() => currentEngine), 'km');
        assert.equal(await page.evaluate(() => painter.paperUnder), true);
        await stroke(page, [[80, 100], [320, 100]], { color: '#b01818' });
        const painted = await display(page, 200, 100);
        assert(!isWhite(painted) && painted.r > painted.g + 40, 'KM brush paints red: ' + JSON.stringify(painted));
        assert((await raw(page, 200, 100))[3] > 0, 'painted pixel has coverage');
        assert.equal((await raw(page, 200, 300))[3], 0, 'unpainted paper holds no pigment');
        assert(isWhite(await display(page, 200, 300)), 'paper shows white');
        check('KM brush lays straight pigment on paper', () => true);

        // ── export shows the picture as seen ──
        const exported = await page.evaluate(async () => {
            const img = new Image(); img.src = painter.toDataURL('image/png'); await img.decode();
            const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
            const g = c.getContext('2d'); g.drawImage(img, 0, 0);
            const d = g.getImageData(200, 100, 1, 1).data; const e = g.getImageData(200, 300, 1, 1).data;
            return { at: { r: d[0], g: d[1], b: d[2], a: d[3] }, paper: { r: e[0], g: e[1], b: e[2], a: e[3] } };
        });
        assert(near(exported.at, painted, 2) && exported.at.a === 255, 'export matches display ' + JSON.stringify(exported));
        assert(isWhite(exported.paper) && exported.paper.a === 255, 'export paper is opaque white');
        check('PNG export is the composited picture', () => true);

        // ── undo / redo restore exact pigment ──
        const before = await raw(page, 150, 90, 100, 20);
        await stroke(page, [[150, 60], [150, 140]], { color: '#1830b0' });
        const after = await raw(page, 150, 90, 100, 20);
        assert.notDeepEqual(after, before);
        await page.click('#undoBtn'); await page.waitForTimeout(300);
        assert.deepEqual(await raw(page, 150, 90, 100, 20), before, 'undo restores exact pigment');
        await page.click('#redoBtn'); await page.waitForTimeout(300);
        assert.deepEqual(await raw(page, 150, 90, 100, 20), after, 'redo restores exact pigment');
        check('undo/redo keep coverage exactly', () => true);

        // ── history backups compressed in the worker keep straight pigment exactly ──
        const roundTrip = await page.evaluate(async () => {
            const { width: w, height: h } = painter.canvas;
            const pixels = painter.readPixelRegion(0, 0, w, h);
            const blob = await painter._workerRequest({ type: 'compress', pixels: pixels.buffer.slice(0), w, h, straight: true });
            const back = await painter._workerRequest({ type: 'decompress', blob, w, h, straight: true });
            let diff = 0, partial = 0;
            for (let i = 0; i < pixels.length; i++) if (pixels[i] !== back[i]) diff++;
            for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0 && pixels[i] < 255) partial++;
            return { diff, partial };
        });
        assert(roundTrip.partial > 0, 'canvas has partial coverage to test');
        assert.equal(roundTrip.diff, 0, 'worker history codec is lossless for straight pigment');
        check('history backup codec is lossless', () => true);

        // ── push smudge carries paint off the stroke ──
        assert(isWhite(await display(page, 260, 134)));
        await stroke(page, [[260, 100], [260, 190]], { tool: 'smudge', brush: 'circle', size: 20 });
        const carried = await display(page, 260, 134);
        assert(!isWhite(carried), 'smudge carried paint below the stroke: ' + JSON.stringify(carried));
        assert(isWhite(await display(page, 260, 280)), 'the push dies out before running far');
        check('KM smudge pushes paint and fades out', () => true);

        // ── wet (watercolor tip) smudge: wets the paper, adds no colour ──
        await page.evaluate(() => { window.__flow = 0; const o = painter._applyWetBleed; painter._applyWetBleed = function () { if (this._wetSmudge) window.__flow++; return o.call(this); }; });
        await stroke(page, [[100, 100], [100, 170]], { tool: 'smudge', brush: 'watercolor', size: 22 });
        await page.waitForTimeout(800);
        assert(await page.evaluate(() => window.__flow) > 0, 'wet smudge runs the wet-flow pass');
        assert(isWhite(await display(page, 40, 250)), 'wet smudge lays no brush colour on bare paper');
        check('watercolor-tip smudge wets the paper', () => true);

        // ── watercolor: a turn within one stroke starts a fresh pass ──
        await page.evaluate(() => {
            window.__turns = 0;
            const o = painter._decayWetHeatmap;
            painter._decayWetHeatmap = function (...a) { if (new Error().stack.includes('_noteWashTurn')) window.__turns++; return o.apply(this, a); };
        });
        await stroke(page, [[60, 380], [330, 380]], { brush: 'watercolor', color: '#203060', size: 20 });
        const straight = await page.evaluate(() => window.__turns);
        await stroke(page, [[60, 430], [330, 430], [60, 430], [330, 430]], { brush: 'watercolor', color: '#203060', size: 20 });
        const scrubbed = await page.evaluate(() => window.__turns);
        assert.equal(straight, 0, 'one direction never counts as a turn');
        assert(scrubbed >= 2, 'each turn dries the wet map once: ' + scrubbed);
        check('watercolor turn detection', () => true);

        // ── saved as a lossless project; reload restores the exact pigment ──
        await page.evaluate(() => { _canvasDirty = true; return flushCanvasSave(); });
        const savedKinds = await page.evaluate(() => ({ project: !!localStorage.getItem('mixbox_layers_v1'), snapshot: !!localStorage.getItem('mixbox_canvas_v1') }));
        assert.deepEqual(savedKinds, { project: true, snapshot: false }, 'KM saves a project only');
        const region = await raw(page, 60, 80, 280, 120);
        await page.reload(); await ready(page);
        await page.waitForFunction(() => painter.readPixelRegion(200, 100, 1, 1)[3] > 0, null, { timeout: 10000 });
        assert.deepEqual(await raw(page, 60, 80, 280, 120), region, 'reload restores pigment losslessly');
        assert.equal(await page.evaluate(() => painter.getHistoryStep()), 0, 'restored picture is the history start');
        check('KM storage round trip is lossless', () => true);

        // ── PS import lands in the canvas and is undoable ──
        const histBefore = await page.evaluate(() => painter.getHistoryLength());
        await page.evaluate(() => {
            const w = 4, h = 4, px = new Uint8Array(w * h * 4);
            for (let i = 0; i < px.length; i += 4) { px[i] = 20; px[i + 1] = 160; px[i + 2] = 40; px[i + 3] = 255; }
            importTargetRegion = { sx: 400, sy: 300, sw: 40, sh: 40 };
            window.postMessage({ type: 'importPixelsResult', success: true, width: w, height: h, pixels: btoa(String.fromCharCode(...px)) }, '*');
        });
        await page.waitForTimeout(500);
        const imported = await display(page, 420, 320);
        assert(imported.g > 140 && imported.r < 60, 'imported pixels shown: ' + JSON.stringify(imported));
        assert.equal(await page.evaluate(() => painter.getHistoryLength()), histBefore + 1, 'import is one history step');
        assert.equal((await raw(page, 380, 320))[3], 0, 'paper around the import stays bare');
        check('PS import composites into the canvas', () => true);

        // ── resize keeps pigment, new margin is bare paper ──
        const beforeResize = await display(page, 200, 100);
        const size0 = await page.evaluate(() => ({ w: mixCanvas.width, h: mixCanvas.height }));
        await page.evaluate(() => _commitResize(_containerMaxWidth + 120));
        await page.waitForTimeout(400);
        const size1 = await page.evaluate(() => ({ w: mixCanvas.width, h: mixCanvas.height }));
        assert(size1.w > size0.w, 'canvas grew');
        const dx = Math.round((size1.w - size0.w) / 2), dy = Math.round((size1.h - size0.h) / 2);
        assert(near(await display(page, 200 + dx, 100 + dy), beforeResize, 3), 'pigment kept through resize');
        assert.equal((await raw(page, 2, 2))[3], 0, 'grown margin holds no pigment');
        check('resize keeps straight pigment', () => true);

        // ── switch to Mixbox: picture carried as seen, saved as a snapshot ──
        const seenKM = await display(page, 200 + dx, 100 + dy);
        await page.click('#engineBtn');
        await page.waitForFunction(() => currentEngine === 'mixbox' && !document.getElementById('engineBtn').disabled, null, { timeout: 20000 });
        assert.equal(await page.evaluate(() => painter.paperUnder), false);
        assert(near(await display(page, 200 + dx, 100 + dy), seenKM, 3), 'Mixbox shows the KM picture');
        assert.deepEqual(await page.evaluate(() => ({ project: !!localStorage.getItem('mixbox_layers_v1'), snapshot: !!localStorage.getItem('mixbox_canvas_v1') })),
            { project: false, snapshot: true }, 'switching saves in the new engine format at once');
        await stroke(page, [[80, 470], [320, 470]], { color: '#18a040' });
        assert(!isWhite(await display(page, 200, 470)), 'Mixbox brush paints');
        await stroke(page, [[480, 300], [740, 300]], { color: '#18a040' });
        assert(isWhite(await display(page, 520, 330)));
        await stroke(page, [[520, 300], [520, 390]], { tool: 'smudge', brush: 'circle', size: 20 });
        await stroke(page, [[200, 470], [200, 520]], { tool: 'smudge', brush: 'circle', size: 20 });
        assert(!isWhite(await display(page, 520, 330)), 'Mixbox smudge carried paint below the stroke');
        assert(isWhite(await display(page, 520, 480)), 'the Mixbox push dies out before running far');
        // A watercolor tip wets the paper and the paint already there runs out into it.
        assert(isWhite(await display(page, 660, 322)) && isWhite(await display(page, 660, 278)));
        await page.evaluate(() => { window.__flow = 0; const o = painter._applyWetBleed; painter._applyWetBleed = function () { if (this._wetSmudge) window.__flow++; return o.call(this); }; });
        await stroke(page, [[660, 270], [660, 330]], { tool: 'smudge', brush: 'watercolor', size: 22 });
        await page.waitForTimeout(800);
        assert(await page.evaluate(() => window.__flow) > 0, 'Mixbox wet smudge runs the wet-flow pass');
        assert(!isWhite(await display(page, 660, 322)) && !isWhite(await display(page, 660, 278)), 'Mixbox wet smudge spreads paint both ways');
        assert(isWhite(await display(page, 660, 450)), 'Mixbox wet smudge lays no brush colour on bare paper');
        await page.evaluate(() => { _canvasDirty = true; return flushCanvasSave(); });
        const mbSeen = await display(page, 200, 470);
        await page.reload(); await ready(page);
        await page.waitForFunction(() => !(painter.readPixelByte(200, 470).r > 250 && painter.readPixelByte(200, 470).g > 250), null, { timeout: 10000 });
        assert(near(await display(page, 200, 470), mbSeen, 4), 'Mixbox snapshot restore');
        check('Mixbox engine paints, smudges (push and wet), saves, restores', () => true);

        // ── back to KM: opaque picture becomes full-coverage pigment ──
        await page.click('#engineBtn');
        await page.waitForFunction(() => currentEngine === 'km' && !document.getElementById('engineBtn').disabled, null, { timeout: 20000 });
        assert(near(await display(page, 200, 470), mbSeen, 4), 'KM shows the Mixbox picture');
        assert.equal((await raw(page, 200, 470))[3], 255, 'carried picture is opaque pigment');
        check('switch back to KM', () => true);

        assert.deepEqual(errors, [], 'no page errors');
        check('no console errors', () => true);
        await context.close();
    } finally {
        await browser.close();
        server.close();
    }
    for (const [name] of results) console.log('ok -', name);
    console.log(`${results.length} checks passed`);
}

main().catch(error => { console.error(error); server.close(); process.exit(1); });
