/* Rewrite prose punctuation in the Daily Kava catalog.
 *
 * Em dashes and en dashes become commas; hyphenated compounds become two words.
 * URL targets, HTML attributes and JSON keys are protected, because a hyphen in
 * a slug is addressing rather than punctuation.
 */
import fs from 'node:fs';
import vm from 'node:vm';

const PATH = 'daily-kava.js';
const raw = fs.readFileSync(PATH, 'utf8');
const start = raw.indexOf('[');
const end = raw.lastIndexOf(']') + 1;
const posts = vm.runInNewContext('(' + raw.slice(start, end) + ')');

const PROTECT = [
  /href="[^"]*"/g,
  /src="[^"]*"/g,
  /https?:\/\/[^\s"'<>)]+/g,
];

function clean(segment) {
  return segment
    .replace(/Wi-Fi|wi-fi/g, 'WiFi')
    .replace(/\s+[\u2014\u2013]\s+/g, ', ')
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])/g, ' ')
    .replace(/\s*,\s*,\s*/g, ', ');
}

function rewrite(text) {
  const guards = [];
  let guarded = text;
  for (const pattern of PROTECT) {
    guarded = guarded.replace(pattern, (match) => {
      guards.push(match);
      return `\u0000${guards.length - 1}\u0000`;
    });
  }
  guarded = clean(guarded);
  return guarded.replace(/\u0000(\d+)\u0000/g, (_, index) => guards[Number(index)]);
}

const PROSE = ['title', 'seoTitle', 'metaDescription', 'dek'];
let changed = 0;

for (const post of posts) {
  const before = JSON.stringify(post);
  for (const key of PROSE) {
    if (typeof post[key] === 'string') post[key] = rewrite(post[key]);
  }
  if (typeof post.body === 'string') post.body = rewrite(post.body);
  if (Array.isArray(post.faq)) {
    for (const item of post.faq) {
      if (typeof item.question === 'string') item.question = rewrite(item.question);
      if (typeof item.answer === 'string') item.answer = rewrite(item.answer);
    }
  }
  if (JSON.stringify(post) !== before) changed += 1;
}

const arrayStart = raw.indexOf('[');
const header = raw.slice(0, raw.indexOf('const dailyKavaPosts'));
let depth = 0;
let arrayEnd = arrayStart;
for (let i = arrayStart; i < raw.length; i += 1) {
  if (raw[i] === '[') depth += 1;
  else if (raw[i] === ']') {
    depth -= 1;
    if (depth === 0) { arrayEnd = i + 1; break; }
  }
}
const tail = raw.slice(arrayEnd);
const output = `${header}const dailyKavaPosts = ${JSON.stringify(posts, null, 2)}${tail}`;

fs.writeFileSync(PATH, output);
console.log(`rewrote ${changed} of ${posts.length} posts`);
