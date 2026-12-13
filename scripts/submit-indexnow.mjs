import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = '34a68ae0477ea10ed9d8a543952e0cdb';
const sitemap = await readFile(path.join(root, 'dist', 'sitemap.xml'), 'utf8');
// Derive the host from the sitemap itself; hardcoding www silently produced
// zero URLs once the canonical origin moved to the apex domain.
const origin = sitemap.match(/<loc>(https:\/\/[^/<]+)\//)?.[1];
if (!origin) throw new Error('Unable to read the canonical origin from dist/sitemap.xml.');
const host = new URL(origin).host;
const keyLocation = `${origin}/${key}.txt`;
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
  .map((match) => match[1])
  .filter((url) => url.startsWith(origin));

if (!urlList.length) {
  throw new Error('No canonical Tribal URLs were found in dist/sitemap.xml.');
}

const keyResponse = await fetch(keyLocation, { redirect: 'follow' });
if (!keyResponse.ok || (await keyResponse.text()).trim() !== key) {
  throw new Error(`IndexNow key is not live at ${keyLocation}. Deploy the site before submitting.`);
}

const response = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ host, key, keyLocation, urlList })
});

if (!response.ok) {
  throw new Error(`IndexNow rejected the submission with HTTP ${response.status}.`);
}

console.log(`IndexNow accepted ${urlList.length} Tribal URLs (HTTP ${response.status}).`);
