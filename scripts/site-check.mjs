import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFile(path.join(root, file), 'utf8');

for (const file of ['app.js', 'daily-kava.js', 'site-config.js', 'analytics.js']) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
}

const [html, robots, sitemap, config, analytics, siteConfig, app, styles, dailyKava, workbookConfig, workbookBicep, socialProofCore, socialProofFunction, eventCalendar] = await Promise.all([
  read('index.html'), read('robots.txt'), read('dist/sitemap.xml'), read('staticwebapp.config.json'),
  read('analytics.js'), read('site-config.js'), read('app.js'), read('styles.css'), read('daily-kava.js'),
  read('infra/azure/conversion-workbook.json'), read('infra/azure/conversion-workbook.bicep'),
  read('api/src/social-proof-core.js'), read('api/src/functions/social-proof.js'), read('dist/events.ics')
]);
const logo = await readFile(path.join(root, 'images/tribal-logo-cutout.png'));
const communityPhoto = await readFile(path.join(root, 'images/tribal-community-game-night.webp'));
const barPhoto = await readFile(path.join(root, 'images/tribal-bar-game-night.webp'));
const racersPhoto = await readFile(path.join(root, 'images/tribal-mario-kart-racers.webp'));
const indexNowKey = await readFile(path.join(root, 'dist/34a68ae0477ea10ed9d8a543952e0cdb.txt'), 'utf8');
const preRenderedMenu = await readFile(path.join(root, 'dist/menu/index.html'), 'utf8');
const preRenderedHome = await read('dist/index.html');
const preRenderedVisit = await read('dist/visit/index.html');
const preRenderedLoteria = await readFile(path.join(root, 'dist/events/friday-loteria/index.html'), 'utf8');
const preRenderedLakeWorth = await readFile(path.join(root, 'dist/nearby/lake-worth/index.html'), 'utf8');
const preRenderedDaily = await readFile(path.join(root, 'dist/the-daily-kava/kava-bar-west-palm-beach-first-visit/index.html'), 'utf8');
const publishedImages = (await readdir(path.join(root, 'dist/images'))).sort();

function readRouteSchema(document, route) {
  const scripts = [...document.matchAll(/<script id="seo-json-ld" type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, `${route} must deliver exactly one route-specific schema script`);
  return JSON.parse(scripts[0][1]);
}

// Crawlers must get the current business and menu facts from the delivered HTML.
for (const [route, document] of [['/', preRenderedHome], ['/visit', preRenderedVisit]]) {
  const business = readRouteSchema(document, route);
  assert.ok(business['@type'].includes('LocalBusiness'));
  assert.equal(business['@id'], 'https://thetribalkavalounge.com/#lounge');
  assert.equal(business.name, 'Tribal Kava Lounge');
  assert.equal(business.telephone, '+1-561-355-0561');
  assert.equal(business.address.streetAddress, '770 S Military Trail, Unit A1');
  assert.equal(business.address.addressLocality, 'West Palm Beach');
  assert.equal(business.address.postalCode, '33415');
  assert.equal(business.hasMenu, 'https://thetribalkavalounge.com/menu');
  assert.deepEqual(
    Array.from(business.openingHoursSpecification.dayOfWeek),
    ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    route + ' must report the same seven-day schedule as the verified Google Business Profile'
  );
  assert.equal(business.openingHoursSpecification.opens, '08:00');
  assert.equal(business.openingHoursSpecification.closes, '02:00');

  assert.ok(!('aggregateRating' in business), 'a dated review snapshot must not become a static rating claim');
}
const menuSchema = readRouteSchema(preRenderedMenu, '/menu');
assert.equal(menuSchema['@type'], 'Menu');
assert.equal(menuSchema.mainEntityOfPage, 'https://thetribalkavalounge.com/menu');
assert.ok(menuSchema.hasMenuSection.some(section => section.name === 'Kava Shells'));
assert.ok(menuSchema.hasMenuSection.some(section => section.name === 'DoorDash Pickup Menu'), 'menu schema must preserve separate marketplace pricing');

// Freeze the clock at critical Eastern times to check real client-facing open status.
const businessStatusSource = app.slice(
  app.indexOf('function updateBusinessStatus()'),
  app.indexOf('let activeSocialProof', app.indexOf('function updateBusinessStatus()'))
);
assert.match(businessStatusSource, /const lateSpill = minutes < 120/);
for (const [utc, expected] of [
  ['2026-11-13T06:59:00Z', 'Open now · Closes at 2 AM'],
  ['2026-11-13T07:00:00Z', 'Closed · Opens at 8 AM'],
  ['2026-11-13T12:59:00Z', 'Closed · Opens at 8 AM'],
  ['2026-11-13T13:00:00Z', 'Open now · Closes at 2 AM'],
  ['2026-07-11T05:30:00Z', 'Open now · Closes at 2 AM'],
  ['2026-07-11T06:05:00Z', 'Closed · Opens at 8 AM'],
]) {
  const status = { textContent: '', classList: { toggle() {} } };
  const frozen = new Date(utc);
  const context = {
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [frozen.getTime()])); } },
    document: { getElementById: () => status },
    Intl,
  };
  runInNewContext(businessStatusSource + '\nupdateBusinessStatus();', context);
  assert.equal(status.textContent, expected, 'Eastern opening status wrong at ' + utc);
}

// Start with the delivered home schema and exercise the real client injector.
// Navigation must replace that node, keeping stale business or menu data out.
const seoHead = {
  children: [],
  appendChild(node) { this.children.push(node); }
};
function seoElement(tagName) {
  return {
    tagName, attributes: {}, text: '',
    setAttribute(name, value) { this.attributes[name] = value; },
    remove() { seoHead.children.splice(seoHead.children.indexOf(this), 1); }
  };
}
for (const id of ['seo-json-ld', 'seo-canonical', 'og-title', 'og-desc', 'og-url', 'og-type']) {
  const node = seoElement(id === 'seo-json-ld' ? 'script' : 'meta');
  node.id = id;
  if (id === 'seo-json-ld') node.text = JSON.stringify(readRouteSchema(preRenderedHome, '/'));
  seoHead.appendChild(node);
}
const seoDocument = {
  head: seoHead,
  getElementById: id => seoHead.children.find(node => node.id === id),
  querySelector: () => seoHead.children.find(node => node.attributes.name === 'description'),
  createElement: seoElement
};
const databaseStart = app.indexOf('const seoDatabase = {');
const databaseEnd = app.indexOf('\n};', databaseStart) + 3;
const injectorStart = app.indexOf('function injectSEO(route)');
const injectorEnd = app.indexOf('// AI Assistant Response Logic', injectorStart);
const navigateSEO = runInNewContext(
  `${app.slice(databaseStart, databaseEnd)}\n${app.slice(injectorStart, injectorEnd)}\n; injectSEO;`,
  { SITE_ORIGIN: 'https://thetribalkavalounge.com', document: seoDocument },
  { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } }
);
for (const [route, type] of [['menu', 'Menu'], ['visit', 'LocalBusiness'], ['home', 'LocalBusiness'], ['faq', 'FAQPage']]) {
  navigateSEO(route);
  const scripts = seoHead.children.filter(node => node.id === 'seo-json-ld');
  assert.equal(scripts.length, 1, `${route} navigation must replace the pre-rendered schema`);
  const schema = JSON.parse(scripts[0].text);
  assert.ok([schema['@type']].flat().includes(type), `${route} navigation must expose only the current schema`);
  assert.equal(seoDocument.getElementById('seo-canonical').attributes.href,
    `https://thetribalkavalounge.com/${route === 'home' ? '' : route}`);
}

const relocationRoute = '/tribal-kava-west-palm-beach';
const relocationTitle = 'Tribal Kava Lounge Is Open — Now at 770 S Military Trail';
const relocationDocument = await read(`dist${relocationRoute}/index.html`);
const relocationBody = relocationDocument.split(`<div id="view-${relocationRoute.slice(1)}"`)[1].split('<!-- ================= NEARBY AREAS')[0];
assert.ok(relocationDocument.includes(`<title>${relocationTitle}</title>`), 'relocation page must ship its factual title');
assert.ok(relocationDocument.includes(`<link rel="canonical" href="https://thetribalkavalounge.com${relocationRoute}"`), 'relocation canonical must exist without JS');
assert.ok(relocationBody.startsWith(' class="spa-view" style="display: block;">'), 'relocation content must be visible without JS');
assert.equal((relocationDocument.match(/class="spa-view" style="display: block;"/g) || []).length, 1, 'only the requested SPA view may be initially visible');
assert.ok(relocationBody.includes(`<h1>${relocationTitle}</h1>`));
assert.match(relocationBody, /relocated from 404 S Military Trail/);
assert.match(relocationBody, /770 S Military Trail, Unit A1, West Palm Beach, FL 33415/);
assert.match(relocationBody, /data-conversion="directions"/);
assert.match(relocationBody, /href="\/menu"[^>]*data-conversion="menu_view"/);
assert.match(relocationBody, /href="tel:\+15613550561"[^>]*data-conversion="phone_call"/);
assert.doesNotMatch(relocationBody, /href="[^"]*(?:404|lowkey)/i, 'directions must not send customers to the old location or competitor');
assert.equal((relocationBody.match(/Lowkey Kava/g) || []).length, 2, 'competitor reference must stay within one neutral question and answer');
const relocationSchema = JSON.parse(relocationDocument.match(/<script id="seo-json-ld" type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
const relocationBusiness = relocationSchema['@graph'].find(item => item['@id'] === 'https://thetribalkavalounge.com/#lounge');
assert.equal(relocationBusiness.address.streetAddress, '770 S Military Trail, Unit A1');
assert.equal(relocationBusiness.alternateName, 'Tribal Kava Bar');
assert.equal(relocationBusiness.telephone, '+1-561-355-0561');
const relocationFaq = relocationSchema['@graph'].find(item => item['@type'] === 'FAQPage');
assert.equal(relocationFaq.mainEntity.length, 3);
for (const item of relocationFaq.mainEntity) {
  assert.ok(relocationBody.includes(`<summary>${item.name}</summary>`), 'structured FAQ must match visible questions');
  assert.ok(relocationBody.includes(item.acceptedAnswer.text), 'structured FAQ must match visible answers');
}
const seoStart = app.indexOf('const seoDatabase = {');
const seoEnd = app.indexOf('\n};', seoStart) + 3;
const browserSeo = runInNewContext(`${app.slice(seoStart, seoEnd)}\n; seoDatabase;`, { SITE_ORIGIN: 'https://thetribalkavalounge.com' }, { timeout: 1000 });
assert.equal(JSON.stringify(browserSeo[relocationRoute.slice(1)].schema), JSON.stringify(relocationSchema), 'SPA and static relocation schema must agree');
for (const route of ['home', 'menu', 'visit', 'faq']) {
  const body = html.split(`<div id="view-${route}"`)[1].split('<div id="view-')[0];
  assert.ok(body.includes(`href="${relocationRoute}"`), `${route} must link to current-location information`);
}
assert.ok(html.split('<footer>')[1].includes(`href="${relocationRoute}"`), 'global footer must link to relocation page');
assert.equal((sitemap.match(/<loc>https:\/\/thetribalkavalounge\.com\/tribal-kava-west-palm-beach<\/loc>/g) || []).length, 1);
assert.equal((sitemap.match(/<loc>https:\/\/thetribalkavalounge\.com\/kava-bars-west-palm-beach<\/loc>/g) || []).length, 1);
const kavaBarRoute = '/kava-bars-west-palm-beach';
const kavaBarDocument = await read(`dist${kavaBarRoute}/index.html`);
assert.ok(kavaBarDocument.includes('<h1>Kava bars in West Palm Beach</h1>'), 'kava-bar landing H1 must ship before JavaScript');
assert.ok(kavaBarDocument.includes(`<link rel="canonical" href="https://thetribalkavalounge.com${kavaBarRoute}"`));
assert.match(kavaBarDocument, /770 S Military Trail, Unit A1/);
assert.doesNotMatch(kavaBarDocument.split(`<div id="view-kava-bars-west-palm-beach"`)[1].split('<!-- ================= NEARBY AREAS')[0], /href="[^"]*(?:404|lowkey)/i);
// The public root is a standalone owner-approved botanical design, not the
// pre-rendered SPA home. Other routes still serve their original SPA shell.
const botanicalHome = await read('dist/botanical-home.html');
const botanicalSiteSchema = readRouteSchema(botanicalHome, '/');
assert.ok(botanicalSiteSchema['@type'].includes('LocalBusiness'), 'botanical root preserves LocalBusiness JSON-LD');
assert.equal(botanicalSiteSchema.address.streetAddress, '770 S Military Trail, Unit A1');
assert.match(botanicalHome, /<meta name="robots" content="index,follow">/);
assert.match(botanicalHome, /<link rel="canonical" href="https:\/\/thetribalkavalounge\.com\/">/);
assert.match(botanicalHome, /type="application\/rss\+xml" title="The Daily Kava" href="\/feed\.xml"/, 'RSS feed must remain discoverable');
assert.match(botanicalHome, /<meta name="google-site-verification"/);
assert.match(botanicalHome, /<meta name="msvalidate\.01"/);
assert.match(botanicalHome, /<script src="\/analytics\.js" defer><\/script>/);
assert.match(botanicalHome, /<h1[^>]*>COME FOR/);
assert.equal((botanicalHome.match(/class="hero-slide[^"]*" data-hero-slide/g) || []).length, 3, 'homepage must rotate three real Tribal photos');
for (const image of ['tribal-bar-game-night.webp', 'tribal-community-game-night.webp', 'tribal-mario-kart-racers.webp']) {
 assert.match(botanicalHome, new RegExp(image), 'home carousel must include '+image);
}
assert.match(botanicalHome, /data-hero-prev/);
assert.match(botanicalHome, /data-hero-next/);
assert.match(botanicalHome, /data-hero-pause/);
assert.match(botanicalHome, /prefers-reduced-motion: reduce/);
assert.match(botanicalHome, /visibilitychange/);

assert.match(botanicalHome, /<h2 id="daily-heading"[^>]*>THE DAILY KAVA/);
assert.match(botanicalHome, /<a href="\/the-daily-kava">The Daily Kava<\/a>/);
assert.match(botanicalHome, /data-daily-home-cards/);
const existingMenu = await read('index.html');
for (const [sourceName, featuredName, price] of [
  ['Single Shell', 'Single Kava Shell', '$6'], ['Banana Pudding', 'Banana Pudding', '$10'],
  ['Mango Chili Lime', 'Mango Chili Lime', '$14'], ['Guava Lime', 'Guava Lime', '$13']
]) {
  assert.ok(existingMenu.includes(sourceName), 'existing site menu must include ' + sourceName);
  assert.ok(botanicalHome.includes(featuredName), 'featured drink must include ' + featuredName);
  assert.ok(botanicalHome.includes('<strong>' + price + '</strong>'), 'featured menu must include ' + price);
}
assert.match(botanicalHome, /id="menu-highlights-title"/);
assert.match(botanicalHome, /<b>Open daily<\/b><br>8 AM–2 AM/, 'home hero must show the corrected daily hours');
assert.match(botanicalHome, /Every day 8:00 AM–2:00 AM \(next morning\)/, 'visit section must show daily hours');
const updatedParkingPost = await read('dist/the-daily-kava/parking-hours-tribal-kava-west-palm-beach/index.html');
assert.match(updatedParkingPost, /8:00 AM.2:00 AM/, 'corrected published parking article must reflect GBP hours');
assert.doesNotMatch(updatedParkingPost, /Sun–Thu 8:00 AM|Fri–Sat 8:00 AM|Sun–Thu at midnight/);

assert.match(botanicalHome, /Kratom refresher[^<]*21\+ ID required/);
assert.match(botanicalHome, /In-lounge menu prices; pickup prices and availability may differ/);
assert.match(botanicalHome, /query_place_id=ChIJFe_zmzQp2YgRh1ooSVUot9Y/, 'Google listing must use existing Tribal place ID');

assert.doesNotMatch(botanicalHome, /street-profit|streetwear|block tour/i, 'Unrelated clothing brand must not be promoted on Tribal homepage');
assert.match(botanicalHome, /a\[href="\/the-daily-kava"\]:not\(\.nav-cta\)\{display:inline-flex/, 'Daily archive must remain visible from mobile header');
assert.equal((botanicalHome.match(/class="daily-featured-card"/g) || []).length, 3, 'homepage must feature three approved Daily Kava posts');
assert.doesNotMatch(botanicalHome, /DAILY_HOME_CARDS/, 'daily preview must be populated during build');
assert.match(botanicalHome, /href="\/the-daily-kava\/pool-tables-kava-lounge-hang"/, 'approved latest article should be discoverable');
assert.match(botanicalHome, /data-conversion="menu_view"/);
assert.match(botanicalHome, /data-conversion="directions"/);

assert.match(botanicalHome, /href="\/menu"/);
assert.match(botanicalHome, /href="\/new-here"/);
assert.match(botanicalHome, /<nav class="navlinks"[^>]*>[\s\S]*?href="\/events">Events<\/a>/, 'homepage navigation must link directly to Events');
assert.match(botanicalHome, /<div class="footer-links">[\s\S]*?href="\/events">Events<\/a>/, 'homepage footer must link directly to Events');
assert.match(botanicalHome, /href="\/visit"/);
assert.doesNotMatch(botanicalHome, /preview only|design exploration|noindex|\/events\/venue|\$250|haunted tribe/i);
const netlifyRouting = await read('netlify.toml');
// A non-existent URL must not be rewritten to the SPA homepage with HTTP 200.
assert.ok(!netlifyRouting.includes('from = "/*"'), 'Unknown URLs must not use an HTTP-200 SPA fallback');
const notFoundPage = await read('dist/404.html');
assert.match(notFoundPage, /name="robots" content="noindex,follow"/);
assert.match(notFoundPage, /Tribal Kava Lounge/);

assert.match(netlifyRouting, /from = "\/"\s+to = "\/botanical-home\.html"\s+status = 200\s+force = true/,
  'root path must serve botanical home with a forced rewrite');
assert.match(app, /if \(pathname === '\/'\) return;/,
  'legacy SPA navigation must not intercept root home links');

const homeDocument = await read('dist/index.html');
assert.match(homeDocument, /<h1>A kava bar in West Palm Beach<\/h1>/, 'homepage H1 must name the kava bar query');
const mainFaqDocument = await read('dist/faq/index.html');
const mainFaqSchema = JSON.parse(mainFaqDocument.match(/<script id="seo-json-ld" type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
assert.equal(mainFaqSchema.mainEntity[0].name, 'Did Tribal Kava close or relocate?');
assert.ok(mainFaqDocument.includes(mainFaqSchema.mainEntity[0].acceptedAnswer.text));

// Exercise real SPA route selection; hydration must not send the new page home.
for (const suffix of ['', '/']) {
  const views = { 'view-home': { style: {} }, [`view-${relocationRoute.slice(1)}`]: { style: {} } };
  let injectedRoute;
  let navigationEvent;
  runInNewContext(app.slice(app.indexOf('const VALID_ROUTES ='), app.indexOf('function renderEventDetail(slug)')) + '\nhandleRoute();', {
    window: { location: { pathname: relocationRoute + suffix, hash: '' }, scrollTo() {}, dispatchEvent(event) { navigationEvent = event; } },
    document: { getElementById: id => views[id], querySelectorAll: selector => selector === '.spa-view' ? Object.values(views) : [] },
    history: { replaceState() { assert.fail('relocation route must not redirect home'); } },
    injectSEO(route) { injectedRoute = route; },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } }
  }, { timeout: 1000 });
  assert.equal(views[`view-${relocationRoute.slice(1)}`].style.display, 'block');
  assert.equal(views['view-home'].style.display, 'none');
  assert.equal(injectedRoute, relocationRoute.slice(1));
  assert.equal(navigationEvent.detail.route, relocationRoute.slice(1));
}

assert.match(html, /https:\/\/thetribalkavalounge\.com\//, 'canonical domain must use www');
assert.match(html, /<meta name="google-site-verification" content="zXsp7qWCsUyKjaGf-yWfi92M_A_csa1mz6SO2WbTjP0">/, 'Google Search Console verification must remain in the public home page');
assert.match(html, /<meta name="msvalidate\.01" content="988E2FE2A28E101485C326DA89BB091C">/, 'Bing Webmaster verification must remain in the public home page');
assert.match(preRenderedMenu, /<link rel="canonical" href="https:\/\/thetribalkavalounge\.com\/menu"/, 'menu must ship its own canonical before JavaScript runs');
assert.match(preRenderedMenu, /<title>Menu \| Kava Shells, Kratom Tea &amp; Crafted Drinks in West Palm Beach<\/title>/, 'menu must ship route-specific title metadata');
assert.match(preRenderedLoteria, /<link rel="canonical" href="https:\/\/thetribalkavalounge\.com\/events\/friday-loteria"/, 'Lotería must ship its own canonical before JavaScript runs');
assert.match(preRenderedLakeWorth, /<link rel="canonical" href="https:\/\/thetribalkavalounge\.com\/nearby\/lake-worth"/, 'Lake Worth page must ship its own canonical before JavaScript runs');
assert.match(preRenderedDaily, /<link rel="canonical" href="https:\/\/thetribalkavalounge\.com\/the-daily-kava\/kava-bar-west-palm-beach-first-visit"/, 'Daily stories must ship their own canonicals before JavaScript runs');
assert.match(preRenderedDaily, /<div id="view-the-daily-kava-article" class="spa-view" style="display: block;">/, 'article content must be visible before JavaScript runs');
assert.match(preRenderedDaily, /<article id="daily-kava-article-root"[^>]*>[\s\S]*?<h1[^>]*>Looking for a Kava Bar in West Palm Beach\? Start Here\.<\/h1>/, 'article H1 must be in delivered HTML');
assert.match(preRenderedDaily, /<h2>What should a first-time guest expect\?<\/h2>/, 'article body must be in delivered HTML');
const preRenderedSchema = JSON.parse(preRenderedDaily.match(/<script id="seo-json-ld" type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
assert.equal(preRenderedSchema['@graph'][0]['@type'], 'BlogPosting');
assert.equal(preRenderedSchema['@graph'][1]['@type'], 'FAQPage');
assert.ok(preRenderedSchema['@graph'][1].mainEntity.every(item => preRenderedDaily.includes(item.name)), 'schema questions must match visible FAQ content');
const preRenderedIndex = await read('dist/the-daily-kava/index.html');
assert.match(preRenderedIndex, /<div id="daily-kava-grid"[^>]*>[\s\S]*?<a href="\/the-daily-kava\/kava-bar-west-palm-beach-first-visit">/, 'article discovery links must be in delivered HTML');
assert.match(preRenderedMenu, /<div id="view-menu" class="spa-view" style="display: block;">/, 'static menu must be visible without JavaScript');
assert.match(html, /daily-kava\.js/, 'public Daily Kava feed must be loaded');
assert.match(html, /analytics\.js/, 'conversion tracker must be loaded');
assert.match(html, /\/images\/tribal-logo-cutout\.png/, 'transparent Tribal logo must be used');
assert.doesNotMatch(html, /\/images\/tribal-logo\.jpg/, 'legacy logo photo must not be rendered');
assert.doesNotMatch(html, /\/images\/(?:lounge-interior|hero-placeholder)\.jpg/, 'inauthentic lounge placeholders must not be rendered');
assert.doesNotMatch(app, /\/images\/lounge-interior\.jpg/, 'inauthentic lounge image must not appear in schema');
assert.match(html, /\/images\/tribal-community-game-night\.webp/, 'authentic owned community photography must appear in the hero');
assert.match(html, /\/images\/tribal-bar-game-night\.webp/, 'authentic owned lounge photography must appear in the gallery');
assert.match(html, /\/images\/tribal-mario-kart-racers\.webp/, 'authentic owned event photography must appear in the gallery');
assert.ok(communityPhoto.length > 50000, 'owned community photo must be a real optimized image asset');
assert.ok(barPhoto.length > 50000, 'owned lounge photo must be a real optimized image asset');
assert.ok(racersPhoto.length > 50000, 'owned event photo must be a real optimized image asset');
assert.deepEqual(publishedImages, [
  'haunted-tribe-shirt.webp',
  'room-770-mark.svg',
  'room770-social-share.jpg',
  'tribal-bar-game-night.webp',
  'tribal-community-game-night.webp',
  'tribal-logo-cutout.png',
  'tribal-mario-kart-racers.webp',
  'tribal-private-events-green-gold-75.png',
  'tribal-private-events-room-edited.jpeg'
], 'production must publish only the verified Tribal media allowlist');
assert.match(html, /verified[\s\S]*@TribalKavaLounge post published August 18, 2026/, 'owned photography must retain visible source provenance');
assert.doesNotMatch(`${html}\n${app}\n${dailyKava}`, /Kava Clouds?|Kratom Refreshers?|Agua Frescas?|Viral Signatures?/, 'retired drink branding must not return');
assert.equal(logo[25], 6, 'Tribal logo PNG must contain an RGBA alpha channel');
assert.equal(indexNowKey.trim(), '34a68ae0477ea10ed9d8a543952e0cdb', 'IndexNow ownership key must ship at the site root');
assert.doesNotMatch(html, /js\.monitor\.azure\.com/, 'retired Azure analytics SDK must not load');
assert.match(siteConfig, /firstPartyTracking:\s*true/, 'first-party tracking must be configured');
assert.match(siteConfig, /applicationInsightsConnectionString:\s*''/, 'retired Azure telemetry must stay disconnected');
assert.match(analytics, /netlify\/functions\/tribal-track/, 'client must call the site-owned tracking endpoint');
assert.match(analytics, /azureInsights\.trackEvent/, 'conversion events must be sent to Application Insights');
assert.match(analytics, /azureInsights\.trackPageView/, 'page views must be sent to Application Insights');
assert.match(analytics, /isProductionHost/, 'local previews must be excluded from production telemetry');
assert.match(analytics, /document\.readyState === 'complete'/, 'deferred analytics must wait for the router before its initial page-view fallback');
assert.match(workbookBicep, /Microsoft\.Insights\/workbooks@2023-06-01/, 'conversion workbook must be deployable');
assert.equal(JSON.parse(workbookConfig).items.filter(item => item.type === 3).length, 5, 'conversion workbook must contain five query panels');
assert.match(workbookConfig, /Visits → menu → directions\/calls → DoorDash/, 'dashboard must expose the requested conversion path');
assert.match(workbookConfig, /DoorDash checkout starts/, 'dashboard must count outbound checkout starts explicitly');
assert.match(workbookConfig, /Google, Instagram, QR, and direct action sources/, 'dashboard must separate the requested traffic sources');
assert.match(workbookConfig, /campaign_medium\) != 'qa'/, 'dashboard must exclude controlled QA traffic');
assert.doesNotMatch(app, /stay quiet on mobile/, 'the Kava Guide prompt must not be disabled on mobile');
assert.match(styles, /width:\s*min\(210px, calc\(100vw - 6\.75rem\)\)/, 'mobile Kava Guide prompt must fit the viewport');
assert.match(html, /id="floating-chat-bubble"[^>]*hidden/, 'the Kava Guide launcher must not compete with the initial hero');
assert.match(app, /new IntersectionObserver[\s\S]*?entry\.intersectionRatio >= 0\.18[\s\S]*?revealFloatingChat\(\)/, 'the Kava Guide launcher must reveal after the hero');
assert.match(app, /isMobileViewport \? 25000 : 30000/, 'the Kava Guide must remain available on mobile after a patient delay');
assert.match(styles, /\.floating-chat-bubble\.is-ready[\s\S]*?pointer-events:\s*auto;/, 'the delayed Kava Guide launcher must become interactive when revealed');
assert.doesNotMatch(html, /Joined VIP list!/, 'VIP path must not fake a successful signup');
assert.match(html, /data-conversion="directions"/, 'directions conversion must exist');
assert.match(html, /query_place_id=ChIJFe_zmzQp2YgRh1ooSVUot9Y/, 'Google review links must target the verified Tribal Business Profile');
assert.match(siteConfig, /destination_place_id=ChIJFe_zmzQp2YgRh1ooSVUot9Y/, 'global directions must target the verified Tribal place ID');
assert.match(socialProofCore, /query_place_id=ChIJFe_zmzQp2YgRh1ooSVUot9Y/, 'social-proof fallback must target the verified Tribal Business Profile');
assert.doesNotMatch(`${html}\n${app}\n${socialProofCore}`, /maps\/search\/\?api=1(?:&amp;|&)query=Tribal\+Kava\+Lounge\+770/, 'fuzzy Google Business searches must not return');
assert.match(html, /data-conversion="event_signup_form_open"/, 'event signup form must be available');
assert.match(html, /writereview\?placeid=ChIJFe_zmzQp2YgRh1ooSVUot9Y/, 'review requests must target the verified Tribal Business Profile');
assert.match(html, /data-conversion="order_online"/, 'DoorDash order conversion must exist');
assert.match(html, /doordash\.com\/store\/tribal-kava-bar-w\.p\.b-west-palm-beach-41073365\/98494168\/\?pickup=true/, 'Active DoorDash storefront must be linked');
assert.doesNotMatch(html, /order\.online\/store\/637148/, 'Inactive legacy DoorDash storefront must not be linked');
assert.equal((html.match(/data-online-menu-item=/g) || []).length, 6, 'all six live DoorDash items must be published');
assert.match(html, /18 live flavor choices/, 'all live DoorDash flavors must be summarized');
assert.match(html, /Boost \+\$6\.45 · 5 ml \+\$11\.34 · 10 ml \+\$22\.15/, 'DoorDash tea boost prices must be visible');
assert.match(html, /DoorDash marketplace prices are shown here separately from the in-lounge prices above/, 'DoorDash and in-lounge pricing must stay clearly separated');
assert.equal((html.match(/class="drink-finder-step"/g) || []).length, 3, 'drink finder must ask exactly three questions');
assert.match(app, /tribalTrack\?\.\('drink_recommendation'/, 'drink recommendations must be tracked');
assert.match(app, /available_online: availableOnline/, 'drink recommendation telemetry must distinguish DoorDash from in-lounge items');
assert.match(html, /id="drink-finder-primary-action"/, 'drink finder must expose a result-specific primary action');
assert.match(app, /Single Shell · French Vanilla[\s\S]*?\$6\.24 on DoorDash/, 'drink finder must recommend a specific purchasable DoorDash build');
assert.doesNotMatch(html, /quiz-card|data-recommendation/, 'legacy one-click drink quiz must be removed');
assert.match(styles, /\.hero-ctas \.btn:nth-child\(n \+ 3\)\s*\{\s*display:\s*none;/, 'mobile hero must prioritize two conversion actions');
assert.match(styles, /\.hero-badge\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?white-space:\s*normal;/, 'mobile hero badge must wrap instead of widening the viewport');
assert.match(styles, /grid-template-columns:\s*minmax\(0, 0\.92fr\) minmax\(0, 1\.08fr\);/, 'mobile hero CTA columns must not overflow and must give Directions enough room');
assert.equal((html.match(/href="\/events\/(?:two-dollar-tuesday|friday-loteria|karaoke|mario-kart|poker-night|art-club|sip-and-paint)"/g) || []).length, 7, 'all seven verified events must have shareable routes');
assert.equal((app.match(/embedUrl:\s*'https:\/\/www\.instagram\.com\/p\//g) || []).length, 5, 'five event pages must embed their official scheduling proof');
assert.match(html, /instagram\.com\/p\/DZC5nDruES3\/embed\/captioned/, 'official Instagram proof must be embedded');
assert.match(html, /href="\/events\.ics"[^>]*data-conversion="calendar_download"/, 'verified weekly events must offer a calendar subscription');
assert.match(app, /'two-dollar-tuesday':[\s\S]*?'@type': 'WebPage'/, 'the Tuesday price promotion must not be marked up as an Event');
assert.match(app, /'friday-loteria':[\s\S]*?startDate: nextFridayLoteria\.iso/, 'Friday Lotería must expose the next concrete occurrence to search engines');
assert.match(app, /function nextWeeklyOccurrence\(/, 'recurring event dates must refresh automatically');
assert.match(eventCalendar, /RRULE:FREQ=WEEKLY;BYDAY=TU/, 'calendar must repeat the verified Tuesday special');
assert.match(eventCalendar, /RRULE:FREQ=WEEKLY;BYDAY=FR/, 'calendar must repeat verified Friday Lotería');
// Scope checks to Lotería so Tuesday's DTEND cannot mask a zero-duration event.
const calendarEvents = eventCalendar.replace(/\r\n[ \t]/g, '').split('BEGIN:VEVENT\r\n').slice(1)
  .map((event) => event.split('END:VEVENT')[0]);
const loteriaEvents = calendarEvents.filter((event) => event.includes('UID:friday-loteria@thetribalkavalounge.com\r\n'));
assert.equal(loteriaEvents.length, 1, 'the recurring Lotería UID must remain unique and stable');
const loteriaLines = loteriaEvents[0].split('\r\n');
assert.deepEqual(loteriaLines.filter((line) => /^(DTSTART|DTEND|DURATION)[;:]/.test(line)), [
  'DTSTART;TZID=America/New_York:20260904T210000',
  'DTEND;TZID=America/New_York:20260904T220000'
], 'owner-confirmed Friday Lotería must run 9–10 PM Eastern with exactly one end definition');
assert.deepEqual(loteriaLines.filter((line) => line.startsWith('RRULE:')), ['RRULE:FREQ=WEEKLY;BYDAY=FR'], 'Lotería must recur every Friday');
assert.match(eventCalendar, /TZID:America\/New_York\r\n/, 'Eastern timezone definition must remain in the feed');
assert.match(eventCalendar, /TZOFFSETTO:-0400[\s\S]*?RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU/, 'Eastern daylight-saving rule must remain');
assert.match(eventCalendar, /TZOFFSETTO:-0500[\s\S]*?RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU/, 'Eastern standard-time rule must remain');
assert.match(preRenderedLoteria, /href="\/events\.ics"[^>]*download="tribal-weekly-events\.ics"/, 'Lotería page must link to the validated calendar');
assert.equal(eventCalendar, (await read('events.ics')).replace(/\r?\n/g, '\r\n'), 'published calendar must preserve source event details');
assert.match(eventCalendar, /\r\n/, 'published iCalendar data must use RFC-compatible CRLF line endings');
assert.equal(JSON.parse(config).mimeTypes['.ics'], 'text/calendar', 'Azure must serve the calendar with the correct MIME type');
assert.match(html, /id="instagram-gallery"/, 'curated Instagram gallery mount must exist');
assert.match(app, /fetch\('\/api\/social-proof'/, 'frontend must refresh social proof through the same-origin API');
assert.match(app, /data-google-rating-summary/, 'Google rating summary must support live hydration');
assert.match(socialProofCore, /places\.googleapis\.com\/v1\/places/, 'social proof API must use Places API (New)');
assert.doesNotMatch(socialProofCore, /places:searchText/, 'the verified Tribal place ID must avoid an unnecessary Text Search request');
assert.match(socialProofCore, /GOOGLE_PLACE_ID = 'ChIJFe_zmzQp2YgRh1ooSVUot9Y'/, 'social proof must default to the verified Tribal place ID');
assert.match(socialProofCore, /X-Goog-FieldMask': 'rating,userRatingCount'/, 'Google social proof must request only fields used by the public contract');
assert.match(socialProofCore, /graph\.instagram\.com/, 'social proof API must use the official Instagram graph host');
assert.doesNotMatch(`${html}\n${app}`, /GOOGLE_PLACES_API_KEY|INSTAGRAM_ACCESS_TOKEN/, 'provider secret names must not appear in browser assets');
assert.match(socialProofFunction, /Cache-Control.*max-age=300, s-maxage=3600, stale-while-revalidate=86400/, 'social proof API must cache provider responses in browsers and shared caches');
assert.equal(JSON.parse(config).platform.apiRuntime, 'node:20', 'Azure managed API runtime must be pinned');
assert.match(html, /id="view-nearby"/, 'nearby-area search coverage page must exist');
assert.match(html, /id="view-nearby-detail"/, 'dedicated nearby-area route view must exist');
assert.equal((sitemap.match(/\/nearby\/(?:west-palm-beach|lake-worth|greenacres)/g) || []).length, 3, 'all three dedicated local-search pages must be indexed');
assert.equal((app.match(/seoKey: 'nearby-(?:west-palm-beach|lake-worth|greenacres)'/g) || []).length, 3, 'all three local-search pages must have distinct metadata');
assert.doesNotMatch(html, /Online ordering is also coming soon/, 'FAQ must not contradict the live DoorDash link');
assert.match(robots, /thetribalkavalounge\.com\/sitemap\.xml/, 'robots sitemap must be canonical');
assert.doesNotMatch(sitemap, /kratom-regulation|botanical-drink-trends|kava-bars-across-america/, 'unsafe legacy Daily URLs must not be indexed');
assert.match(sitemap, /\/the-daily-kava\/crafted-kava-drinks/, 'new crafted-kava article URL must be indexed');
assert.doesNotMatch(sitemap, /\/the-daily-kava\/what-is-a-kava-cloud/, 'retired Cloud article URL must not be indexed');
const dailyPosts = runInNewContext(`${dailyKava}\n; dailyKavaPosts;`, Object.create(null), {
  timeout: 1000,
  contextCodeGeneration: { strings: false, wasm: false }
});
assert.ok(Array.isArray(dailyPosts) && dailyPosts.length >= 13, 'the 13 launch stories must remain alongside new Daily stories');
const catalogSlugs = Array.from(dailyPosts, (post) => post.slug).sort();
assert.equal(new Set(catalogSlugs).size, catalogSlugs.length, 'Daily catalog slugs must be unique');
const indexedDailySlugs = [...sitemap.matchAll(/<loc>https:\/\/thetribalkavalounge\.com\/the-daily-kava\/([^<]+)<\/loc>/g)]
  .map((match) => match[1]).sort();
assert.deepEqual(indexedDailySlugs, catalogSlugs, 'every catalog story must have exactly one canonical sitemap URL');
assert.equal((sitemap.match(/<url>/g) || []).length, 27 + catalogSlugs.length, 'sitemap must include the 27 site routes and every catalog story');
for (const post of dailyPosts) {
  const rendered = await read(`dist/the-daily-kava/${post.slug}/index.html`);
  assert.ok(rendered.includes(`<link rel="canonical" href="https://thetribalkavalounge.com/the-daily-kava/${post.slug}"`), `${post.slug} must ship its canonical before JavaScript runs`);
}
assert.doesNotMatch(sitemap, /<loc>https:\/\/(?!thetribalkavalounge\.com)/, 'sitemap URLs must use the canonical host');
assert.ok(JSON.parse(config).navigationFallback, 'Azure SPA fallback must be configured');
const normalizedAzureRoutes = JSON.parse(config).routes.map(({ route }) => route.replace(/\/+$/, '') || '/');
assert.equal(new Set(normalizedAzureRoutes).size, normalizedAzureRoutes.length, 'Azure normalizes trailing slashes; redirect routes must remain unique');
assert.equal(
  JSON.parse(config).routes.find(({ route }) => route === '/the-daily-kava/what-is-a-kava-cloud')?.statusCode,
  301,
  'retired Cloud article must redirect permanently'
);


// Delivered HTML must contain the local content before the browser runs any JS.
for (const [route, view, title] of [
  ['events/friday-loteria', 'event-detail', 'Friday Lotería with Tony'],
  ['events/karaoke', 'event-detail', 'Karaoke Night at Tribal'],
  ['nearby/lake-worth', 'nearby-detail', 'Kava Lounge Near Lake Worth']
]) {
  const page = await read(`dist/${route}/index.html`);
  assert.ok(page.includes(`id="view-${view}" class="spa-view" style="display: block;"`));
  assert.ok(page.includes(`<h1>${title}</h1>`));
  const schema = JSON.parse(page.match(/<script id="seo-json-ld" type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.ok(JSON.stringify(schema).includes(route));
}
assert.match(preRenderedLoteria, /Every Friday · 9 PM/, 'initial event content must not freeze a next date between builds');
assert.match(preRenderedDaily, /Make it a Tribal night/, 'articles need a visible visit action');
assert.match(preRenderedDaily, /article_share_whatsapp/, 'reader sharing must ship before JavaScript');
const feed = await read('dist/feed.xml');
assert.equal((feed.match(/<item>/g) || []).length, runInNewContext(dailyKava + '; dailyKavaPosts.length;', Object.create(null), { timeout: 1000 }));
assert.ok(!feed.includes('undefined') && !feed.includes('Invalid Date'));

console.log('Site checks passed.');

// Owner-approved Haunted Tribe route and private staff boundary.
const hauntPage = await read('dist/haunted-tribe/index.html');
assert.match(hauntPage, /Haunted House Entry/);
assert.match(hauntPage, /7–10 PM/);
assert.match(hauntPage, /10:30 PM–1:30 AM/);
assert.doesNotMatch(hauntPage, /free shell|BOGO|drink perk|15%/i);
assert.match(hauntPage, /FIRST PLACE[\s\S]*?\$50[\s\S]*?CASH/);
assert.match(hauntPage, /SECOND PLACE[\s\S]*?\$25[\s\S]*?BAR TAB/);
assert.match(hauntPage, /Shirts will not be sold at the door/);
assert.match(hauntPage, /name="name"[^>]*required/);
assert.doesNotMatch(hauntPage, /Wear the Tribe|FRI 10.30 \+ SAT 10.31/);
assert.deepEqual(JSON.parse(config).routes.find(r => r.route === '/api/haunt/staff/*').allowedRoles, ['haunted-staff']);
assert.doesNotMatch(sitemap, /<loc>https:\/\/thetribalkavalounge\.com\/haunted-tribe<\/loc>/);
assert.doesNotMatch(sitemap, /haunted-tribe\/(tickets|staff)/);
for (const script of ['checkout', 'tickets', 'staff']) execFileSync(process.execPath, ['--check', path.join(root, `haunted-tribe/${script}.js`)]);

// Expired seasonal promotions must be absent from the active site shell.
assert.doesNotMatch(html, /haunt-teaser|haunt-nav|ENTER THE HAUNT|THE HAUNTED TRIBE/);

// Public routes must contain their own content, not hidden copies of every page.
for (const match of sitemap.matchAll(/<loc>https:\/\/thetribalkavalounge\.com([^<]*)<\/loc>/g)) {
  const route = match[1];
  const page = await read(route === '/' ? 'dist/index.html' : `dist${route}/index.html`);
  assert.equal((page.match(/<h1(?:\s[^>]*)?>/g) || []).length, 1, `${route}: one page heading before JS`);
  assert.equal((page.match(/class="spa-view"/g) || []).length, 1, `${route}: only the requested view`);
}
